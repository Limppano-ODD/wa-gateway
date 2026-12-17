// segredos.test.ts — o que a tela de admin pode mostrar de olhos abertos e o
// que só sai por pedido registrado. Errar para o lado permissivo põe token de
// bot em captura de tela e em ombro alheio; errar para o restritivo tira da
// tela a conferência que o operador precisa fazer contra o cofre.

import { test } from "node:test";
import assert from "node:assert/strict";
import { ehSegredo, mascarar, detalharCampos, motivoNaoEditavel } from "./segredos";

test("wsToken é segredo em qualquer canal, inclusive desconhecido", () => {
  assert.equal(ehSegredo("teams", "wsToken"), true);
  assert.equal(ehSegredo("whatsapp", "wsToken"), true);
  assert.equal(ehSegredo("canal-que-nao-existe", "wsToken"), true);
});

test("conhece os campos sensíveis de cada canal", () => {
  assert.equal(ehSegredo("teams", "appPassword"), true);
  assert.equal(ehSegredo("teams", "appId"), false);
  assert.equal(ehSegredo("whatsapp", "metaToken"), true);
  assert.equal(ehSegredo("whatsapp", "verifyToken"), true);
  assert.equal(ehSegredo("whatsapp", "phoneNumberId"), false);
});

test("em canal novo, trata como segredo o que parece segredo", () => {
  assert.equal(ehSegredo("futuro", "apiKey"), true);
  assert.equal(ehSegredo("futuro", "clientSecret"), true);
  assert.equal(ehSegredo("futuro", "endpoint"), false);
});

test("máscara mostra os 4 últimos, que bastam para conferir sem revelar", () => {
  assert.equal(mascarar("abcdefghij1234"), "••••••••1234");
});

test("valor curto é escondido por inteiro", () => {
  // Com 8 caracteres, mostrar 4 entregaria metade do segredo.
  assert.equal(mascarar("12345678"), "••••••••");
  assert.equal(mascarar("abc"), "••••••••");
});

test("vazio não vira máscara falsa", () => {
  assert.equal(mascarar(""), "");
  assert.equal(mascarar(undefined), "");
  assert.equal(mascarar(null), "");
});

test("detalhar NUNCA devolve o valor real de um segredo", () => {
  const campos = detalharCampos(
    "teams",
    { appId: "abc-123", appPassword: "segredoLongoDemais9876", tenantId: "t-1" },
    "wsTokenSuperLongo4321"
  );
  const por = (n: string) => campos.find((c) => c.campo === n)!;

  assert.ok(!por("wsToken").valor.includes("SuperLongo"));
  assert.ok(!por("appPassword").valor.includes("segredoLongo"));
  assert.equal(por("wsToken").valor, "••••••••4321");
  assert.equal(por("appPassword").valor, "••••••••9876");
});

test("o que não é segredo vem inteiro", () => {
  const campos = detalharCampos("teams", { appId: "abc-123", tenantId: "t-1" }, "tok");
  assert.equal(campos.find((c) => c.campo === "appId")!.valor, "abc-123");
  assert.equal(campos.find((c) => c.campo === "tenantId")!.valor, "t-1");
});

test("informa o tamanho real, para diagnosticar valor colado pela metade", () => {
  const campos = detalharCampos("teams", { appPassword: "segredoLongoDemais9876" }, "tok");
  assert.equal(campos.find((c) => c.campo === "appPassword")!.tamanho, 22);
});

test("wsToken vem primeiro e o resto em ordem estável", () => {
  const campos = detalharCampos(
    "teams",
    { tenantId: "t", appPassword: "p", appId: "a" },
    "w"
  );
  assert.deepEqual(campos.map((c) => c.campo), ["wsToken", "appId", "appPassword", "tenantId"]);
});

test("inquilino de env não é editável, e o motivo diz onde mexer", () => {
  const m = motivoNaoEditavel("env");
  assert.ok(m && m.includes("BRIDGE_TENANTS"));
});

test("inquilino de runtime é editável", () => {
  assert.equal(motivoNaoEditavel("runtime"), null);
});

test("campo que identifica o bot é marcado como fixo, com motivo", () => {
  // Trocar appId de um tenant existente derruba a ponte viva do bot que está
  // ali — registrarTenant recusa, então a tela não pode oferecer o botão.
  const ident = { teams: "appId", whatsapp: "phoneNumberId" };
  const campos = detalharCampos("teams", { appId: "a", appPassword: "p" }, "w", ident);
  const appId = campos.find((c) => c.campo === "appId")!;
  assert.ok(appId.fixo && appId.fixo.includes("não pode ser trocado"));
  assert.equal(campos.find((c) => c.campo === "appPassword")!.fixo, null);
});

test("sem mapa de identidade, nada vira fixo por acidente", () => {
  const campos = detalharCampos("teams", { appId: "a" }, "w");
  assert.equal(campos.find((c) => c.campo === "appId")!.fixo, null);
});

test("identidade do whatsapp é phoneNumberId, não appId", () => {
  const ident = { teams: "appId", whatsapp: "phoneNumberId" };
  const campos = detalharCampos("whatsapp", { phoneNumberId: "55", metaToken: "t" }, "w", ident);
  assert.ok(campos.find((c) => c.campo === "phoneNumberId")!.fixo);
  assert.equal(campos.find((c) => c.campo === "metaToken")!.fixo, null);
});
