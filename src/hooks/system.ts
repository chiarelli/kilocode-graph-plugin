/**
 * Hook `experimental.chat.system.transform` (E8-S2) — instrução de uso do
 * memtier.
 *
 * Hook **irmão** do `messages.transform` (não substituto): o bloco injetado
 * carrega os ids (`[id=…]`, `[ep=…]`); o system prompt carrega o PROTOCOLO de
 * como expandir por eles com as tools MCP (RFC-001 §6). Sem duplicação: o
 * bloco não repete a legenda (custaria tokens em todo turno).
 *
 * Decisões aplicadas (spec §"Decisões de design fixadas"):
 *   - 6: a lista de tools é DERIVADA da config — `mcp.enabled` para memória,
 *     `+ code_index.enabled` para código (pull ≠ push; `inject.code_enabled`
 *     governa o bloco empurrado, não a tool). `ingest`/`code_sync` nunca
 *     aparecem: são escrita, não do turno do agente.
 *   - 7: efetiva só com `inject.enabled` **e** `mcp.enabled`;
 *     `instruction_enabled` governa o texto.
 *   - 8: `output.system.push` (nunca substitui o prompt do host); idempotente;
 *     **nunca lança** (NFR-03); `output.system` fora da forma ⇒ não escreve.
 *
 * Custo: reenviado a cada turno, então o teto é contrato (`≤ 1200` chars; a
 * redação com o gatilho da RFC-005 mede 925 com código e 804 sem — medição
 * registrada, não pin). Unidade `chars/4` (ADR-009).
 *
 * E9-S1: a instrução só cita parâmetro que o servidor (v1.2.0) aceita —
 * `depth` sai de `code_neighbors` (campo fixo em 1, `2` ⇒ 422) e
 * `memory_episode_facts` entra (a tool mais barata do episódio aos fatos).
 * `memory_episodes` declara o lote máximo; a linha de `[ep=…]` carrega todos.
 */

/**
 * Teto do texto da instrução (chars). Reenviado a cada turno: é contrato.
 *
 * Era 1000. Subiu para 1200 em 2026-11-13 (decisão do dono) para acomodar o
 * gatilho de expansão da RFC-005 §5.3: a redação com o gatilho mede 925 com
 * código e 804 sem, e os 75 chars de folga que restavam sob o teto antigo não
 * deixavam espaço para evoluir o texto sem quebrar o CI a cada ajuste.
 *
 * O aumento custa ~50 tokens/turno no pior caso (1200/4 = 300 contra 250) e
 * **não** muda nenhum limite do servidor: o teto de resposta do memtier é
 * outro (`MAX_RESPONSE_TOKENS=16000`, ADR-009) e o watchdog do hook é de
 * latência, não de tamanho.
 */
export const INSTRUCTION_MAX_CHARS = 1200;

/** Dependências do hook — só config efetiva, sem I/O (ADR-004). */
export interface SystemRuntime {
  /** `inject.enabled` — sem injeção não há bloco nem protocolo. */
  enabled: boolean;
  /** `inject.instruction_enabled` — governa o TEXTO, não o bloco. */
  instructionEnabled: boolean;
  /** `mcp.enabled` — sem MCP não existe tool a anunciar. */
  mcpEnabled: boolean;
  /** `code_index.enabled` — há chunks/arestas no grafo (conteúdo, não push). */
  codeIndexEnabled: boolean;
}

/** Subconjunto da `Config` que a instrução lê (nada além das três flags). */
export interface SystemConfig {
  inject: { enabled: boolean; instruction_enabled: boolean };
  mcp: { enabled: boolean };
  code_index: { enabled: boolean };
}

/**
 * `Config` efetiva → runtime do hook. Existe para a derivação ser **pura e
 * testável sem boot** (um boot com `code_index.enabled` spawna o indexer — não
 * cabe num teste de unidade).
 *
 * Deliberadamente **não** lê `inject.code_enabled`: as tools de código são
 * PULL e dependem do CONTEÚDO (`code_index.enabled`), não do bloco empurrado
 * (decisão 6). Essa é a linha que o teste de derivação protege.
 */
export function systemRuntimeFrom(config: SystemConfig): SystemRuntime {
  return {
    enabled: config.inject.enabled,
    instructionEnabled: config.inject.instruction_enabled,
    mcpEnabled: config.mcp.enabled,
    codeIndexEnabled: config.code_index.enabled,
  };
}

/** Parágrafo 1 — o que o bloco é (amostra, não o conjunto). */
const INTRO =
  "O workspace tem um grafo via MCP. Os blocos graph-memory e graph-code são " +
  "uma AMOSTRA: cite pelo id e expanda o que faltar.";

/**
 * Gatilho de expansão (RFC-005 §5.3, decisão do dono em 2026-11-13).
 *
 * Antes: "Expanda pelas tools, com o id como chave" — dizia *como*, não
 * *quando*. Consequência medida: expansão por reflexo em todo turno, e
 * `memory_episodes` (o caminho mais caro, ~5.000 tokens) escolhido por ser o
 * mais óbvio. O critério abaixo condiciona a expansão a o fato ser decisivo
 * para a resposta.
 */
const TRIGGER =
  "Expanda quando o fato for load-bearing e o bloco não cobrir; senão use o bloco.";

/**
 * Orçamento de `memory_episodes`. Verificado no servidor vivo (2026-11-13):
 * 5 uuids ⇒ 200, 6 uuids ⇒ 422, uuid malformado ⇒ 422. Sem esta linha o modelo
 * descobre o teto apanhando, e o 422 aborta a expansão inteira (a rota de
 * memória não trunca — ver RFC-005 §2).
 */
const EPISODES_BUDGET = "[ep=…] aceita até 5 uuids: 6+ é 422. Peça os mais relevantes.";

/**
 * Parágrafo 2 — quando e em que ordem expandir, com a chave de entrada de cada
 * tool.
 *
 * A **ordem das linhas é a ordem de uso** (RFC-005 §5.2/§5.3), medida por
 * precisão do conteúdo, não por preço:
 *   1. `memory_episode_facts` — fatos do MESMO episódio (irmãos de origem).
 *      ~250 tokens por chamada e ~94% de fatos de domínio. Mais barato e mais
 *      preciso: por isso vem primeiro, à frente de `memory_neighbors`.
 *   2. `memory_neighbors` — fatos ligados por ARESTA nomeada, de outra origem.
 *      Mesmo volume de fatos novos que (1), mas só ~80% de domínio: 20% das
 *      arestas são de processo (`CO_ANALYZED_WITH` e afins). Útil quando a
 *      pergunta é de dependência ("o que usa isso", "onde está definido");
 *      ruído quando a pergunta é "o que foi decidido neste turno".
 *   3. `memory_episodes` — texto bruto da conversa. ~5.000 tokens para os top-5
 *      e apenas ~10% dos chars vêm do `user`. Só para proveniência/citação
 *      literal, nunca para "dar contexto".
 *   4. `recall` — busca nova, não expansão.
 *
 * A qualificação "só p/ dependência" e "só p/ citação" é deliberada: sem ela o
 * modelo trata as três como equivalentes e escolhe a mais óbvia (episódios).
 */
function expansionParagraph(rt: SystemRuntime): string {
  const lines = [
    // `next_cursor` é o campo de SAÍDA; a entrada se chama `cursor`. Medido no
    // v1.2.0: passar `next_cursor` como argumento é ignorado em silêncio.
    "- memory_episode_facts (uuid de [ep=…]): fatos do episódio — 1º passo.",
    "- memory_neighbors (uuid de [id=…]; limit ≤25, cursor de next_cursor): " +
      "vizinhos — só p/ dependência.",
    "- memory_episodes (uuids de [ep=…], até 5): texto do episódio — só p/ citação.",
    "- recall (query; as_of, depth, entity_types): outra busca.",
  ];
  if (rt.codeIndexEnabled) {
    // `depth` NÃO aparece aqui: o campo é fixo em 1 no servidor (v1.2.0) e
    // `depth: 2` é 422 — citar parâmetro recusado custa mais que não citar.
    lines.push(
      "- code_neighbors (uuid de [id=…]; direction, edge_kind): arestas.",
      "- code_search (query; labels, min_score): outra busca.",
    );
  }
  return `${TRIGGER}\n${lines.join("\n")}\n${EPISODES_BUDGET}`;
}

/** Parágrafo 3 — vocabulário dos ids + semântica de `truncated` (sem nome de tool). */
const VOCABULARY =
  "Ids são uuid completo (36 chars): malformado é 422, inexistente é vazio. " +
  "[id=…] é o fato ou o chunk; [ep=…] é o episódio, e a linha traz todos. " +
  "`truncated: true` = há mais: siga o `next_cursor` como `cursor` ou refaça a busca.";

/**
 * Texto da instrução, derivado da config efetiva — `null` quando nada deve ser
 * anunciado. Pura: sem I/O, sem log; fácil de medir e testar.
 */
export function buildInstruction(rt: SystemRuntime): string | null {
  if (!rt.enabled || !rt.instructionEnabled || !rt.mcpEnabled) return null;
  return [INTRO, expansionParagraph(rt), VOCABULARY].join("\n\n");
}

/** Forma mínima do `output` do hook (`system: string[]`). */
interface SystemOutput {
  system?: unknown;
}

/**
 * Acrescenta a instrução ao system prompt. **Nunca lança**: config ausente,
 * `output` malformado ou `system` que não é array terminam em no-op. Idempotente
 * — confere se o texto já está lá antes de empurrar (defesa contra reentrância
 * do host, que reusa o mesmo `output`).
 */
export function appendInstruction(rt: SystemRuntime, output: SystemOutput): void {
  try {
    if (!rt || typeof rt !== "object") return;
    const text = buildInstruction(rt);
    if (!text) return;
    const system = output?.system;
    if (!Array.isArray(system)) return;
    if (system.includes(text)) return;
    system.push(text);
  } catch {
    // NFR-03: falhar aqui não pode derrubar o turno.
  }
}

/** Registra o hook no formato do Kilo (`{ "hook.name": fn }`). */
export function systemHook(rt: SystemRuntime) {
  return {
    "experimental.chat.system.transform": async (
      _input: Record<string, unknown>,
      output: { system: string[] },
    ): Promise<void> => {
      appendInstruction(rt, output);
    },
  };
}
