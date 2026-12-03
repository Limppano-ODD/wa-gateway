// teams.ts — adapter do canal Microsoft Teams (Bot Framework).
//
// Diferente do WhatsApp: o Teams manda "Activities" e assina cada request com
// um JWT do Bot Connector (emissor https://api.botframework.com). Validamos o
// JWT na entrada; no envio, pegamos um token AAD do App do bot e postamos no
// serviceUrl da conversa.
//
// config do tenant (channel: "teams"):
//   { appId, appPassword, tenantId }   (tenantId = tenant AAD do bot single-tenant)
//
// receive: valida JWT (aud == appId), extrai texto + serviceUrl + conversation.
// send: token AAD (client_credentials) → POST {serviceUrl}/v3/conversations/{id}/activities

import { randomUUID } from "node:crypto";
import axios from "axios";
import { createRemoteJWKSet, jwtVerify } from "jose";
import type { TenantDef } from "../config";
import type { ChannelAdapter, IngestResult, SendResult } from "./types";

// JWKS do Bot Connector (chaves públicas pra validar o JWT que o Teams manda).
// OpenID metadata: https://login.botframework.com/v1/.well-known/openidconfiguration
// → jwks_uri = /v1/.well-known/keys (o /v1/keys dá 404 e derruba a validação).
const BOTFRAMEWORK_JWKS = createRemoteJWKSet(
  new URL("https://login.botframework.com/v1/.well-known/keys"),
);

// Envio de arquivo NATIVO no Teams = "file consent card" (2 passos): o bot manda
// um card pedindo permissão; ao aceitar, o Teams devolve um invoke com uma
// uploadUrl (OneDrive pré-autenticada do usuário — seguro, não é link público) e
// o bot dá PUT dos bytes. Guardamos os bytes entre os passos, por um id no card.
// Obs: renderiza no Teams desktop/web; o mobile não suporta esse card (limitação MS).
type PendingFile = {
  bytes: Buffer;
  name: string;
  serviceUrl: string;
  conversationId: string;
};
const pendingFiles = new Map<string, PendingFile>();

export const teamsAdapter: ChannelAdapter = {
  name: "teams",

  // Teams não faz handshake GET (não tem verify). O portal valida uma vez via POST.
  verify: undefined,

  async receive(
    rawBody: string,
    headers: Record<string, string>,
    tenant: TenantDef,
  ): Promise<IngestResult | null> {
    // 1) valida o JWT do Bot Connector (Authorization: Bearer ...)
    const auth = headers["authorization"] || headers["Authorization"] || "";
    const token = auth.replace(/^Bearer\s+/i, "").trim();
    if (!token) {
      throw new Error("Teams: sem Authorization Bearer");
    }
    try {
      await jwtVerify(token, BOTFRAMEWORK_JWKS, {
        // aud tem que ser o App ID do nosso bot (senão é pra outro bot)
        audience: tenant.config.appId,
        issuer: [
          "https://api.botframework.com",
        ],
      });
    } catch (e) {
      throw new Error(`Teams: JWT inválido — ${(e as Error).message}`);
    }

    // 2) parseia a Activity
    let activity: any;
    try {
      activity = JSON.parse(rawBody);
    } catch {
      return null;
    }

    // invoke de consentimento de arquivo: o usuário aceitou/recusou o card. Não vai
    // pra ponte — resolvemos aqui (upload dos bytes na uploadUrl do OneDrive). O
    // Teams EXIGE um InvokeResponse ({status:200}) na resposta HTTP, senão mostra
    // "não há suporte para esta ação de cartão".
    if (activity?.type === "invoke" && activity?.name === "fileConsent/invoke") {
      try {
        await handleFileConsent(activity, tenant);
        return { response: { status: 200, json: { status: 200 } } };
      } catch (e: any) {
        console.error("[teams] file consent:", e?.message || e);
        return { response: { status: 200, json: { status: 502 } } };
      }
    }

    // só interessa mensagem de texto
    if (activity?.type !== "message") {
      // Dizer O QUE foi descartado, não só descartar.
      //
      // Em 22/09/2026 um bot novo passou uma manhã "sem receber mensagem". O
      // gateway registrava `POST /ingress/x → 200` e nada mais: nem no log, nem
      // na fila. Sem saber se o que chegou era conversationUpdate, invoke ou
      // mensagem que falhou no parse, não dava pra separar "a Microsoft não
      // está entregando" de "está entregando e a gente está jogando fora" — e a
      // investigação virou tentativa e erro por horas.
      //
      // Uma linha por atividade descartada resolve isso. O volume é baixo
      // (instalação, entrar/sair de conversa, indicador de digitando); nenhuma
      // delas chega com frequência de mensagem de chat.
      console.log(
        `[teams] atividade ignorada (bot ${tenant.config.appId}): type=${activity?.type ?? "(sem type)"}` +
          (activity?.name ? ` name=${activity.name}` : "") +
          (activity?.channelData?.eventType ? ` eventType=${activity.channelData.eventType}` : ""),
      );
      return null;
    }

    // Imagem colada no chat: só o bot consegue baixar (ver baixarImagensColadas),
    // e só DEPOIS de respondermos ao webhook — por isso vai em `preparar`, que a
    // rota roda após o 200. Falha não pode perder a mensagem: ela segue sem os
    // bytes e o agente explica que não abriu a imagem.
    const temImagemColada = (activity?.attachments || []).some(precisaDoTokenDoBot);

    return {
      preparar: temImagemColada
        ? async (push: any) => {
            try {
              const comBytes = await baixarImagensColadas(push.raw, tenant);
              return { ...push, raw: comBytes };
            } catch (e: any) {
              console.error("[teams] imagem colada:", detalheErro(e));
              return push;
            }
          }
        : undefined,
      push: {
        source: "teams",
        text: activity.text,
        from: activity.from,               // { id, name, aadObjectId }
        conversation: activity.conversation, // { id }
        serviceUrl: activity.serviceUrl,   // pra responder
        recipient: activity.recipient,
        activityId: activity.id,
        raw: activity,
      },
    };
  },

  // Envio (agente → Teams). Dois modos:
  //   texto:   { serviceUrl, conversationId, text }
  //   arquivo: { serviceUrl, conversationId, file: { name, contentBase64, description? } }
  // Em vez de serviceUrl + conversationId, dá pra mandar `userAadObjectId`: a
  // ponte abre (ou recupera) o chat 1:1 do bot com a pessoa e envia lá. Ver
  // abrirConversaComPessoa.
  // Arquivo dispara o "file consent card"; o upload real acontece no invoke de aceite.
  async send(payload: Record<string, any>, tenant: TenantDef): Promise<SendResult> {
    let { serviceUrl, conversationId } = payload;
    const { text, file } = payload;

    // Envio por PESSOA: o agente sabe quem avisar, não o endereço da conversa.
    if (payload.userAadObjectId && !conversationId) {
      try {
        ({ serviceUrl, conversationId } = await abrirConversaComPessoa(tenant, String(payload.userAadObjectId)));
      } catch (error: any) {
        return { ok: false, error: `não consegui abrir a conversa com a pessoa: ${detalheErro(error)}` };
      }
    }

    // Indicador "digitando…": ephemeral, o Teams esconde sozinho depois de
    // alguns segundos sem atividade nova — por isso o agente manda de novo se
    // o processamento demorar (mesmo timer do aviso em texto). Sem resposta
    // pra esperar: falha aqui não pode travar nada, só não mostra o indicador.
    if (payload.typing) {
      if (!serviceUrl || !conversationId) {
        return { ok: false, error: "serviceUrl e conversationId obrigatórios" };
      }
      try {
        const accessToken = await getBotToken(tenant);
        const uri = activitiesUri(serviceUrl, conversationId);
        await axios.post(
          uri,
          { type: "typing" },
          { headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" }, timeout: 5_000 },
        );
        return { ok: true };
      } catch (error: any) {
        const detail = error?.response?.data?.error?.message || error?.message || "erro desconhecido";
        return { ok: false, error: detail };
      }
    }

    if (file && file.contentBase64) {
      if (!serviceUrl || !conversationId || !file.name) {
        return { ok: false, error: "serviceUrl, conversationId e file.name obrigatórios" };
      }
      // Arquivo nativo: manda o file consent card. O upload real acontece quando o
      // usuário aceita (invoke → handleFileConsent). Guarda os bytes até lá.
      try {
        const bytes = Buffer.from(file.contentBase64, "base64");
        const id = randomUUID();
        pendingFiles.set(id, { bytes, name: file.name, serviceUrl, conversationId });
        setTimeout(() => pendingFiles.delete(id), 10 * 60 * 1000).unref?.();

        const accessToken = await getBotToken(tenant);
        const uri = activitiesUri(serviceUrl, conversationId);
        const resp = await axios.post(
          uri,
          {
            type: "message",
            attachments: [{
              contentType: "application/vnd.microsoft.teams.card.file.consent",
              name: file.name,
              content: {
                description: file.description || `Arquivo: ${file.name}`,
                sizeInBytes: bytes.length,
                acceptContext: { id },
                declineContext: { id },
              },
            }],
          },
          { headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" } },
        );
        return { ok: true, id: resp.data?.id ?? null };
      } catch (error: any) {
        const detail = error?.response?.data?.error?.message || error?.message || "erro desconhecido";
        return { ok: false, error: detail };
      }
    }

    if (!serviceUrl || !conversationId || !text) {
      return { ok: false, error: "serviceUrl, conversationId e text (ou file) obrigatórios" };
    }
    try {
      const accessToken = await getBotToken(tenant);
      const uri = activitiesUri(serviceUrl, conversationId);

      // Resposta longa vira VÁRIAS mensagens. O Teams recusa activity acima do
      // limite dele, e uma lista ("me liste os vendedores do RJ") passa fácil.
      // Antes ia num POST só: estourava, a entrega falhava, e a pessoa ficava
      // sem NENHUMA resposta — o agente já tinha respondido do lado de cá.
      const partes = partirTexto(String(text ?? ""));
      let ultimoId: string | null = null;
      for (const parte of partes) {
        const resp = await postarComRetry(uri, accessToken, parte);
        ultimoId = resp?.data?.id ?? ultimoId;
      }
      return { ok: true, id: ultimoId };
    } catch (error: any) {
      const detail = error?.response?.data?.error?.message || error?.message || "erro desconhecido";
      return { ok: false, error: detail };
    }
  },
};

// Teto por mensagem. O limite duro do Teams é maior, mas margem folgada evita
// ficar na fronteira por causa de emoji/acento (o limite é em bytes, não chars).
const LIMITE_MSG = 3500;

// partirTexto quebra em pedaços preferindo cortar em parágrafo, depois em linha,
// e só então no meio do texto. Cortar em qualquer posição partiria tabela e
// lista no meio, que é justamente o formato de resposta longa que o agente usa.
export function partirTexto(texto: string, limite = LIMITE_MSG): string[] {
  if (texto.length <= limite) return [texto || "(sem resposta)"];
  const partes: string[] = [];
  let resto = texto;
  while (resto.length > limite) {
    const janela = resto.slice(0, limite);
    let corte = janela.lastIndexOf("\n\n");
    if (corte < limite * 0.5) corte = janela.lastIndexOf("\n");
    if (corte < limite * 0.5) corte = janela.lastIndexOf(" ");
    if (corte <= 0) corte = limite;
    partes.push(resto.slice(0, corte).trimEnd());
    resto = resto.slice(corte).trimStart();
  }
  if (resto) partes.push(resto);
  return partes;
}

// postarComRetry tenta de novo em falha de REDE (ECONNRESET, timeout, 5xx).
//
// Foi o que aconteceu em 05/08: o agente respondeu, o POST pro Bot Framework
// morreu com ECONNRESET, e a pessoa não recebeu nada — sem retry e sem aviso, um
// soluço de rede vira silêncio. Erro de 4xx NÃO é retentado: se a requisição
// está errada, repetir não conserta.
async function postarComRetry(uri: string, accessToken: string, text: string, tentativas = 3) {
  let ultimoErro: any;
  for (let i = 1; i <= tentativas; i++) {
    try {
      return await axios.post(
        uri,
        { type: "message", text },
        {
          headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
          timeout: 20_000,
        },
      );
    } catch (e: any) {
      ultimoErro = e;
      const status = e?.response?.status;
      const ehRede = !status || status >= 500 || status === 429;
      if (!ehRede || i === tentativas) throw e;
      console.warn(`[teams] envio falhou (${e?.code || status}) — tentativa ${i}/${tentativas}`);
      await new Promise((r) => setTimeout(r, 400 * i)); // recuo progressivo
    }
  }
  throw ultimoErro;
}

// ---------------------------------------------------------------------------
// Conversa 1:1 aberta pelo BOT (mensagem proativa).
//
// Pedido de 12/11/2026 (agent-platform#166): o agente avisar sozinho, em horário
// marcado ou quando algo acontece, sem esperar a pessoa escrever. Testado à mão
// no mesmo dia, com o bot do gente-digital: o POST abaixo devolveu 201 com o id
// do chat e a mensagem chegou.
//
// O Teams devolve SEMPRE o mesmo chat 1:1 para o mesmo par bot+pessoa, então
// chamar de novo não cria conversa duplicada. O cache só poupa a ida ao Teams.
//
// Pré-requisito do lado do Teams: o app do bot instalado para a pessoa. Sem ele
// o Teams recusa (403/404) e o erro volta ao agente, sem tentar de novo.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Imagem colada na conversa
//
// Arquivo enviado pelo clipe chega com `downloadUrl` já autorizado. Imagem
// COLADA (ou print) chega diferente: contentType "image/*" e `contentUrl` no
// próprio Bot Connector, que só entrega com o token do bot. O agente baixava sem
// token, levava 401 e a imagem sumia (trade-digital, 19/11/2026).
//
// Quem tem o token é esta ponte, então é aqui que se baixa: os bytes seguem
// para o agente em `contentBase64`, e a senha do bot não precisa entrar no
// container do agente.
// ---------------------------------------------------------------------------

export const LIMITE_IMAGEM_COLADA = 15 * 1024 * 1024;

// O token do bot só vai para host do Bot Connector/Teams. O endereço vem numa
// atividade assinada pela Microsoft, mas a trava fica mesmo assim: token vazado
// para outro host vale para mandar mensagem como o bot.
export function urlDoBotConnector(u: string): boolean {
  try {
    const url = new URL(u);
    const h = url.hostname.toLowerCase();
    return url.protocol === "https:" &&
      (h.endsWith(".trafficmanager.net") || h.endsWith(".botframework.com") || h.endsWith(".teams.microsoft.com"));
  } catch {
    return false;
  }
}

export function precisaDoTokenDoBot(anexo: any): boolean {
  return String(anexo?.contentType || "").startsWith("image/") &&
    typeof anexo?.contentUrl === "string" && urlDoBotConnector(anexo.contentUrl);
}

async function baixarImagensColadas(activity: any, tenant: TenantDef): Promise<any> {
  const anexos: any[] = Array.isArray(activity?.attachments) ? activity.attachments : [];
  if (!anexos.some(precisaDoTokenDoBot)) return activity;

  const accessToken = await getBotToken(tenant);
  const baixados = await Promise.all(anexos.map(async (a) => {
    if (!precisaDoTokenDoBot(a)) return a;
    try {
      // Bytes como vieram de views/original: sem conversão nem redução, para o
      // agente ler letra miúda de rótulo na resolução em que a pessoa colou.
      const dados = await comTentativas(() =>
        axios.get(a.contentUrl, {
          headers: { Authorization: `Bearer ${accessToken}` },
          responseType: "arraybuffer",
          timeout: TIMEOUT_IMAGEM_COLADA_MS,
          maxContentLength: LIMITE_IMAGEM_COLADA,
        }).then((r) => r.data),
      );
      return { ...a, contentBase64: Buffer.from(dados).toString("base64") };
    } catch (e: any) {
      console.error(`[teams] imagem colada não baixou: ${detalheErro(e)}`);
      return { ...a, erroDownload: detalheErro(e) };
    }
  }));
  return { ...activity, attachments: baixados };
}

export const TIMEOUT_IMAGEM_COLADA_MS = 30_000;
// Espera antes de cada nova tentativa. A imagem recém-colada às vezes ainda não
// está pronta no primeiro pedido; depois de alguns segundos ela abre.
export const ESPERAS_IMAGEM_COLADA_MS = [2_000, 5_000];

// comTentativas repete `fn` enquanto falhar, esperando o tempo da vez entre
// uma tentativa e outra. Arquivo grande demais não adianta repetir.
export async function comTentativas<T>(
  fn: () => Promise<T>,
  esperas: number[] = ESPERAS_IMAGEM_COLADA_MS,
  dormir: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e: any) {
      const grandeDemais = /maxContentLength/i.test(String(e?.message || ""));
      if (grandeDemais || i >= esperas.length) throw e;
      console.warn(`[teams] imagem colada: tentativa ${i + 1} falhou (${detalheErro(e)}), tentando de novo`);
      await dormir(esperas[i] ?? 0);
    }
  }
}

// serviceUrl global do Teams. Conversa nova não tem serviceUrl ainda (ele vem na
// 1ª atividade), e o Bot Framework aceita a criação por este endereço.
export const SERVICE_URL_TEAMS = "https://smba.trafficmanager.net/teams/";

const conversasPorPessoa = new Map<string, string>(); // `${appId}|${aad}` -> conversationId

const AAD_OBJECT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function aadObjectIdValido(aad: string): boolean {
  return AAD_OBJECT_ID.test(aad);
}

// corpoCriarConversa monta o pedido de chat 1:1. Separado pra o teste conferir
// o formato sem chamar o Teams.
export function corpoCriarConversa(appId: string, tenantId: string | undefined, aad: string) {
  return {
    bot: { id: `28:${appId}` },
    members: [{ id: aad }],
    channelData: { tenant: { id: tenantId } },
    tenantId,
    isGroup: false,
  };
}

async function abrirConversaComPessoa(
  tenant: TenantDef,
  aad: string,
): Promise<{ serviceUrl: string; conversationId: string }> {
  if (!aadObjectIdValido(aad)) throw new Error(`userAadObjectId inválido: ${aad}`);
  const { appId, tenantId } = tenant.config;
  const chave = `${appId}|${aad.toLowerCase()}`;
  const conhecida = conversasPorPessoa.get(chave);
  if (conhecida) return { serviceUrl: SERVICE_URL_TEAMS, conversationId: conhecida };

  const accessToken = await getBotToken(tenant);
  const resp = await axios.post(
    `${SERVICE_URL_TEAMS}v3/conversations`,
    corpoCriarConversa(appId, tenantId, aad),
    { headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" }, timeout: 20_000 },
  );
  const id = resp.data?.id;
  if (!id) throw new Error("o Teams não devolveu o id da conversa");
  conversasPorPessoa.set(chave, id);
  return { serviceUrl: SERVICE_URL_TEAMS, conversationId: id };
}

function detalheErro(error: any): string {
  return error?.response?.data?.error?.message || error?.message || "erro desconhecido";
}

// activitiesUri monta a URL pra postar uma activity numa conversa.
function activitiesUri(serviceUrl: string, conversationId: string): string {
  return `${String(serviceUrl).replace(/\/$/, "")}/v3/conversations/${encodeURIComponent(conversationId)}/activities`;
}

// handleFileConsent trata o invoke de aceite/recusa do card de arquivo. No aceite,
// dá PUT dos bytes na uploadUrl (OneDrive do usuário, já autenticada) e manda um
// "file.info" card, que faz o arquivo aparecer no chat pra download.
async function handleFileConsent(activity: any, tenant: TenantDef): Promise<void> {
  const v = activity?.value || {};
  const id = v?.context?.id;
  const pending = id ? pendingFiles.get(id) : undefined;

  if (v?.action !== "accept" || !pending) {
    if (id) pendingFiles.delete(id); // recusou ou expirou — limpa
    return;
  }
  pendingFiles.delete(id);

  const up = v.uploadInfo || {};
  if (!up.uploadUrl) throw new Error("invoke sem uploadInfo.uploadUrl");

  // Upload dos bytes pro OneDrive do usuário (URL já autenticada; sem Bearer).
  await axios.put(up.uploadUrl, pending.bytes, {
    headers: {
      "Content-Length": String(pending.bytes.length),
      "Content-Range": `bytes 0-${pending.bytes.length - 1}/${pending.bytes.length}`,
    },
    maxBodyLength: Infinity,
    maxContentLength: Infinity,
  });

  // file.info card → o arquivo aparece no chat.
  const accessToken = await getBotToken(tenant);
  await axios.post(
    activitiesUri(pending.serviceUrl, pending.conversationId),
    {
      type: "message",
      attachments: [{
        contentType: "application/vnd.microsoft.teams.card.file.info",
        contentUrl: up.contentUrl,
        name: up.name || pending.name,
        content: { uniqueId: up.uniqueId, fileType: up.fileType },
      }],
    },
    { headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" } },
  );
}

// Token AAD do App do bot (client_credentials). Single-tenant usa o tenantId;
// multi-tenant usaria "botframework.com". Cache simples em memória por appId.
const tokenCache = new Map<string, { token: string; exp: number }>();

async function getBotToken(tenant: TenantDef): Promise<string> {
  const { appId, appPassword, tenantId } = tenant.config;
  const cached = tokenCache.get(appId);
  const now = Math.floor(Date.now() / 1000);
  if (cached && cached.exp > now + 60) return cached.token;

  const tokenUrl = tenantId
    ? `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`
    : `https://login.microsoftonline.com/botframework.com/oauth2/v2.0/token`;

  const body = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: appId,
    client_secret: appPassword,
    scope: "https://api.botframework.com/.default",
  });

  const resp = await axios.post(tokenUrl, body.toString(), {
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
  });
  const token = resp.data?.access_token;
  const expiresIn = Number(resp.data?.expires_in || 3600);
  tokenCache.set(appId, { token, exp: now + expiresIn });
  return token;
}
