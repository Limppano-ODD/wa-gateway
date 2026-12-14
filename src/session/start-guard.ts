/**
 * Decide o que fazer quando alguém pede para conectar uma sessão.
 *
 * Existe porque os três pontos que geram QR (`POST /session/start`,
 * `GET /session/start` e `POST /dashboard/start-session`) checavam apenas
 * `whatsapp.getSession(nome)` — ou seja, se o OBJETO existe. Objeto existe
 * durante o pareamento e continua existindo com a sessão morta, então o
 * dashboard respondia "Session already connected" e escondia o QR justamente
 * de quem precisava dele para reconectar.
 *
 * É o mesmo engano que `src/status/probes.ts` já documenta no `isConnected`:
 * socket presente não é socket autenticado.
 *
 * A lógica mora aqui, pura, para ser testável sem subir baileys.
 */
export type StartDecision =
  /** Já autenticada — não há QR para mostrar. */
  | "ja-conectada"
  /** Objeto de sessão sobrou mas não está autenticado: descartar e refazer. */
  | "descartar-e-iniciar"
  /** Nada no ar — início limpo. */
  | "iniciar";

export function decidirStart(estado: {
  existe: boolean;
  conectada: boolean;
}): StartDecision {
  if (estado.conectada) return "ja-conectada";
  if (estado.existe) return "descartar-e-iniciar";
  return "iniciar";
}
