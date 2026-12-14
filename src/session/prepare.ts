import * as whatsapp from "wa-multi-session";
import { isConnected } from "../status/probes";
import { decidirStart, type StartDecision } from "./start-guard";

/**
 * Parte suja da decisão de `start-guard.ts`: consulta o socket e, quando sobrou
 * uma sessão não autenticada, descarta antes de pedir um QR novo.
 *
 * Sem o descarte, `startSession` reaproveita o socket pendurado e o callback
 * `onQRUpdated` nunca dispara — a promessa do controller fica aberta até o
 * timeout e o usuário não recebe QR nenhum.
 */
export async function prepararParaQR(
  sessionName: string,
): Promise<StartDecision> {
  const decisao = decidirStart({
    existe: !!whatsapp.getSession(sessionName),
    conectada: isConnected(sessionName),
  });

  if (decisao === "descartar-e-iniciar") {
    await whatsapp.deleteSession(sessionName);
  }

  return decisao;
}
