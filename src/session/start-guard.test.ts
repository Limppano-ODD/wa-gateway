// start-guard.test.ts — em 14/12/2026 a sessão crm-vendas passou 13 dias fora
// do ar e, quando foram reconectar, o dashboard respondeu "Session already
// connected" e não mostrou QR: o código checava se o OBJETO de sessão existia,
// não se ela estava autenticada. Estes testes travam as três situações.
//
// Não importa `wa-multi-session`: a decisão é pura, o socket entra por valor.

import { test } from "node:test";
import assert from "node:assert/strict";
import { decidirStart } from "./start-guard";

test("sessão autenticada não ganha QR", () => {
  assert.equal(decidirStart({ existe: true, conectada: true }), "ja-conectada");
});

test("sessão que existe mas não autenticou é descartada para gerar QR novo", () => {
  assert.equal(
    decidirStart({ existe: true, conectada: false }),
    "descartar-e-iniciar",
  );
});

test("sem sessão alguma, início limpo", () => {
  assert.equal(decidirStart({ existe: false, conectada: false }), "iniciar");
});
