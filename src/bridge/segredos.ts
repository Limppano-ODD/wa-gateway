/**
 * O que é segredo em cada canal, e como mostrar sem vazar.
 *
 * Pura de propósito, como roles.ts: decide o que a tela de admin pode exibir
 * de olhos abertos e o que só sai por pedido explícito. Regra que trata
 * segredo e só dá para testar subindo o mundo inteiro não é testada de verdade.
 */

/** Campos sensíveis por canal, além do wsToken que todo tenant tem. */
export const CAMPOS_SECRETOS: Record<string, string[]> = {
  teams: ["appPassword"],
  whatsapp: ["metaToken", "verifyToken"],
};

/** Fallback para canal desconhecido: trata como segredo o que parece segredo. */
const PADRAO_SUSPEITO = /(token|secret|password|senha|key|apikey)/i;

export function ehSegredo(canal: string, campo: string): boolean {
  if (campo === "wsToken") return true;
  const lista = CAMPOS_SECRETOS[canal];
  if (lista) return lista.includes(campo);
  return PADRAO_SUSPEITO.test(campo);
}

/**
 * Máscara que ainda serve para conferência: mostra os 4 últimos caracteres.
 *
 * Os 4 finais bastam para alguém confirmar "é esse mesmo que está no cofre"
 * sem que a tela revele o segredo. Valor curto demais não mostra nada — com
 * 6 caracteres, expor 4 entregaria quase tudo.
 */
export function mascarar(valor: unknown): string {
  const s = typeof valor === "string" ? valor : String(valor ?? "");
  if (!s) return "";
  if (s.length <= 8) return "•".repeat(8);
  return "•".repeat(8) + s.slice(-4);
}

/**
 * Campo que identifica o bot (appId no teams, phoneNumberId no whatsapp) não
 * pode ser trocado: registrarTenant recusa, porque mudar a identidade de um
 * tenant existente derrubaria a ponte viva do bot que estava ali. A tela
 * precisa saber disso para não oferecer um botão que sempre falha.
 */
export function motivoCampoFixo(canal: string, campo: string, identidade: Record<string, string>): string | null {
  if (identidade[canal] === campo) {
    return `${campo} identifica o bot neste canal e não pode ser trocado — ` +
           `mudar derrubaria a ponte do bot atual. Para outro bot, crie outro inquilino.`;
  }
  return null;
}

export type CampoVisivel = {
  campo: string;
  valor: string;
  segredo: boolean;
  /** Preenchido quando o campo não pode ser alterado, com o motivo. */
  fixo?: string | null;
  /** Tamanho do valor real. Ajuda a diagnosticar "colei errado e faltou metade". */
  tamanho: number;
};

/**
 * Converte a definição do tenant no que a tela pode receber: segredo vem
 * mascarado, o resto vem inteiro. O valor real NUNCA sai por aqui — para
 * isso existe a rota de revelar, que é registrada em log.
 */
export function detalharCampos(
  canal: string,
  config: Record<string, unknown>,
  wsToken: string,
  identidade: Record<string, string> = {}
): CampoVisivel[] {
  const campos: CampoVisivel[] = [];

  const push = (campo: string, bruto: unknown) => {
    const s = typeof bruto === "string" ? bruto : JSON.stringify(bruto ?? "");
    const segredo = ehSegredo(canal, campo);
    campos.push({
      campo,
      valor: segredo ? mascarar(s) : s,
      segredo,
      tamanho: s.length,
      fixo: motivoCampoFixo(canal, campo, identidade),
    });
  };

  push("wsToken", wsToken);
  for (const chave of Object.keys(config).sort()) push(chave, config[chave]);
  return campos;
}

/**
 * Tenant vindo do env não pode ser alterado em runtime: ele é reconstruído do
 * BRIDGE_TENANTS a cada boot, então salvar aqui daria "ok" e sumiria no
 * próximo deploy. Vale dizer isso na cara, não deixar o usuário descobrir.
 */
export function motivoNaoEditavel(origem: string): string | null {
  if (origem === "env") {
    return "Este inquilino vem da variável BRIDGE_TENANTS e é reconstruído a cada deploy. " +
           "Alterar aqui não duraria: mude o valor no ambiente de produção.";
  }
  return null;
}
