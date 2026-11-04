/**
 * Injeção de memória — do texto do usuário ao bloco injetado (E2-S1 tracer;
 * endurecido na E2-S2).
 *
 * Fluxo: `client.recall(query)` → (dedup por turno) → `applyBudget` → formata o
 * bloco com procedência (`[CONTEXTO DE MEMÓRIA]`, sentinela `graph-memory` —
 * FR-105). Resposta vazia ⇒ `null` (não injeta bloco vazio).
 *
 * Endurecimento (E2-S2): `max_tokens` no request (A1), `timeout_ms` como
 * `AbortSignal` da chamada, dedup por turno (não reinjeta a mesma memória —
 * FR-104), health gate opcional e log de `truncated`.
 *
 * ADR-009: o teto de volume é **por endpoint** (`memoryMaxTokens` → `max_tokens`
 * no body de `/v1/recall`); o corte de chars do cliente morreu.
 * `maxMemories` segue como corte de **contagem**.
 *
 * Recebe o client (injetável) e a config; não lê env/arquivo. O hook
 * (`hooks/messages.ts`) é thin e só liga isto ao transform.
 */

import type { Fact, MemtierClient, RecallOpts, RecallResult } from "../client.ts";
import { debug, log } from "../logger.ts";
import { applyBudget, type Budget } from "./budget.ts";
import { isValidUuid } from "./uuid.ts";

/** Sentinela do bloco de memória (não colide com `ov-memory` do antecessor). */
export const MEMORY_SENTINEL = "graph-memory";

/** Título do bloco — procedência visível ao modelo (FR-105). */
export const MEMORY_HEADER = "[CONTEXTO DE MEMÓRIA]";

/** Config da injeção consumida por `memory.ts` (subconjunto de `inject.*`). */
export interface RecallConfig extends Budget {
  /** Teto de tokens do endpoint de recall (ADR-009). `undefined` ⇒ sem teto A1. */
  memoryMaxTokens?: number;
  /** Teto da chamada de recall (ms) — governa o `AbortSignal`. */
  timeoutMs?: number;
  /** Checa `health()` antes do recall e degrada rápido se não estiver ok. */
  healthGate?: boolean;
}

/** O que `memory.ts` precisa do client (permite stub estreito em teste). */
export type RecallClient = Pick<MemtierClient, "recall"> &
  Partial<Pick<MemtierClient, "health">>;

/**
 * Sanitiza o texto VINDO DE FORA (o `fact` é conteúdo do grafo, não nosso).
 *
 * Sem isto, um fato contendo `\n</context>` FECHA o bloco da sentinela e o que
 * vier depois entra no turno como instrução fora do envelope — prompt injection
 * por memória envenenada, além de corromper a métrica de injeção (D-3).
 *
 * Quebras de linha viram espaço (um fato é UMA linha) e `<`/`>` do conteúdo são
 * neutralizados (`&lt;`/`&gt;`), de modo que nenhuma tag pode ser aberta ou
 * fechada pelo texto do fato. O wrapper (que é nosso) fica intacto.
 *
 * E9-S3: a neutralização cobre **todo** separador de linha (`\r\n`, `\r`, `\n`,
 * `\u2028`, `\u2029`). `groupByText` conta linhas pelos grupos, então um
 * separador que passasse renderizaria uma "linha" quebrada em duas e faria
 * `lines` divergir do bloco — além de violar "um fato é UMA linha".
 */
function sanitizeFactText(text: string): string {
  return text
    .replace(/\r\n|[\r\n\u2028\u2029]/g, " ")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Episódios VÁLIDOS do fato, na ordem do fio, sem duplicata (E9-S2).
 *
 * - `episodes` ausente/null/vazio/não-lista ⇒ `[]`;
 * - item não-string ou fora da forma 8-4-4-4-12 ⇒ descartado;
 * - dedup preservando a primeira aparição;
 * - NÃO reordena.
 *
 * Um episódio torto no meio (`episodes[2]`) não derruba os vizinhos válidos: a
 * omissão é **por item de `episodes`**, nunca por "o primeiro".
 */
export function episodesOf(fact: Fact): string[] {
  const eps = fact.episodes;
  if (!Array.isArray(eps)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const ep of eps) {
    if (!isValidUuid(ep) || seen.has(ep)) continue;
    seen.add(ep);
    out.push(ep);
  }
  return out;
}

/**
 * Quantos ITENS da família têm identidade **presente mas inválida** — o que o
 * injetor loga uma vez por turno (decisão 2). Ausência (`undefined`/`null`/
 * `""`/lista vazia) é servidor antigo esperado: não conta.
 *
 * Conta o **item** (fato), não o campo: um fato com `uuid` E um episódio torto
 * é UM item afetado, e o log diz "N item(ns)" — contar cada campo do mesmo fato
 * faria a mensagem mentir sobre quantos itens degradaram. `episodes` presente
 * mas que não é lista também é item afetado: o campo veio no fio com forma fora
 * do contrato, e degradar sem avisar é o que a decisão 2 proíbe.
 */
function invalidIdentityCount(facts: Fact[]): number {
  return facts.filter((f) => itemHasInvalidIdentity(f)).length;
}

/**
 * O item tem alguma identidade presente porém malformada?
 *
 * E9-S2: varre **todos** os episódios, não só o `[0]`. Com o `+N` fora, um
 * episódio torto em índice ≥ 1 deixaria de ser avisado se o predicado olhasse
 * só o primeiro — o aviso é o único sinal de que aquele marcador foi omitido.
 */
function itemHasInvalidIdentity(fact: Fact): boolean {
  if (presentButInvalid(fact.uuid)) return true;
  const episodes = fact.episodes;
  if (episodes === undefined || episodes === null) return false;
  if (!Array.isArray(episodes)) return true;
  return episodes.some((ep) => presentButInvalid(ep));
}

/** Um valor existe no fio mas não é uuid válido (ausência não é anomalia). */
function presentButInvalid(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === "string" && value === "") return false;
  return !isValidUuid(value);
}

/**
 * Identidade de um fato no dedup do turno (decisão 4).
 *
 * Usa a MESMA validação do bloco: `uuid ?? fact` estaria errado — um uuid
 * malformado (ou `""`, que o `??` não protege) viraria chave de dedup enquanto
 * o marcador correspondente é omitido. O prefixo `text:` separa os dois espaços
 * de nome (um `fact` que por acaso fosse um uuid não colide com outro fato).
 */
export function factKey(fact: Fact): string {
  return isValidUuid(fact.uuid) ? fact.uuid : `text:${fact.fact}`;
}

/**
 * Remove repetições da própria resposta (mesma identidade ⇒ um só fato). Espelha
 * `dedupeByIdentity` do `CodeInjector`: o dedup do turno não pode deixar dois
 * itens de mesma identidade entrarem juntos.
 */
function dedupeByFactKey(facts: Fact[]): Fact[] {
  const seen = new Set<string>();
  const out: Fact[] = [];
  for (const f of facts) {
    const key = factKey(f);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(f);
  }
  return out;
}

/**
 * Formata um **grupo** de fatos de texto idêntico como UMA linha (E9-S3).
 * `invalid_at` não aparece (o recall só devolve vigentes). Grupo sem `valid_at`
 * no primeiro fato não mostra data — mesmo que outro membro tenha.
 *
 * Marcadores: todos os `[id=…]` válidos do grupo (ordem de aparição, sem
 * duplicata) e depois a **união** dos `[ep=…]` válidos (ordem de primeira
 * aparição, sem duplicata). A união preserva a decisão 3: dois fatos de mesmo
 * texto podem ter episódios diferentes, e nenhum deles some.
 */
function formatGroup(group: FactGroup): string {
  const first = group.facts[0];
  const date = first?.valid_at?.trim();
  const suffix = date ? ` (válido desde ${sanitizeFactText(date)})` : "";
  return `- ${group.text}${suffix}${groupMarkers(group)}`;
}

/** Marcadores `[id=…]`/`[ep=…]` do grupo (ids primeiro, depois a união de eps). */
function groupMarkers(group: FactGroup): string {
  const ids = new Set<string>();
  for (const f of group.facts) {
    if (isValidUuid(f.uuid)) ids.add(f.uuid);
  }
  const eps = new Set<string>();
  for (const f of group.facts) {
    for (const ep of episodesOf(f)) eps.add(ep);
  }
  const markers = [
    ...[...ids].map((id) => `[id=${id}]`),
    ...[...eps].map((ep) => `[ep=${ep}]`),
  ];
  return markers.length > 0 ? ` ${markers.join(" ")}` : "";
}

/** Um grupo de fatos de texto idêntico (já sanitizado), na ordem de aparição. */
export interface FactGroup {
  /**
   * Texto do grupo: sanitizado, com `trim()` e espaços internos colapsados —
   * exatamente a chave de agrupamento. É o texto exibido na linha, então dois
   * fatos que colapsam na mesma chave produzem a mesma linha em qualquer ordem.
   */
  text: string;
  /** >= 1; todos com o mesmo texto sanitizado. Nunca reordenado. */
  facts: Fact[];
}

/**
 * Chave de agrupamento — e texto exibido — sobre o texto **já sanitizado**:
 * `trim()` + colapso de espaços internos. Não normaliza caixa, acento nem
 * pontuação: dois textos que só diferem nisso são fatos distintos. Sanitizar
 * antes de agrupar é deliberado: o bloco mostra o sanitizado, e dois textos que
 * colapsam depois da sanitização são o mesmo texto no bloco.
 *
 * O texto do grupo É esta chave (não o cru do primeiro fato): assim a linha não
 * depende da ordem de chegada (`"a  b"` e `"a b"` produzem a mesma linha) e a
 * sanitização acontece uma vez só por fato.
 *
 * Texto vazio ou só de espaços colapsa na chave `""`: esses fatos viram UMA linha
 * `- ` com os marcadores deles. É perda de texto que já não existia (o fato não
 * tinha conteúdo legível), não de identidade — os uuids continuam na linha.
 */
function groupKey(fact: Fact): string {
  return sanitizeFactText(fact.fact).trim().replace(/\s+/g, " ");
}

/**
 * Agrupa por texto sanitizado, preservando a ordem de primeira aparição dos
 * grupos e a ordem interna de cada um. Função **pura** (exportada porque é
 * testável direto — não é plumbing entre camadas).
 *
 * O `factKey` (dedup por uuid) **não** muda: dois fatos de mesmo texto continuam
 * sendo dois fatos; o que muda é que passam a ocupar uma linha.
 */
export function groupByText(facts: Fact[]): FactGroup[] {
  const index = new Map<string, FactGroup>();
  const out: FactGroup[] = [];
  for (const f of facts) {
    const key = groupKey(f);
    const existing = index.get(key);
    if (existing) {
      existing.facts.push(f);
      continue;
    }
    const group: FactGroup = { text: key, facts: [f] };
    index.set(key, group);
    out.push(group);
  }
  return out;
}

/**
 * Monta o bloco a partir dos grupos já calculados. Lista vazia ⇒ `null` — o
 * chamador não injeta bloco vazio. Existe para `commit` reaproveitar o mesmo
 * agrupamento que usa para contar `lines` (sem agrupar duas vezes, e sem uma
 * segunda contagem poder divergir da formatação).
 */
function formatGroupsBlock(groups: FactGroup[]): string | null {
  if (groups.length === 0) return null;
  const lines = groups.map(formatGroup).join("\n");
  return `\n\n<context ${MEMORY_SENTINEL}="true">\n${MEMORY_HEADER}\n${lines}\n</context>`;
}

/**
 * Monta o bloco injetado (procedência + sentinela). Lista vazia ⇒ `null` — o
 * chamador não injeta bloco vazio.
 *
 * E9-S3: colapsa textos idênticos em uma linha (internamente). A assinatura
 * pública NÃO muda — o agrupamento é detalhe de formatação.
 */
export function formatMemoryBlock(facts: Fact[]): string | null {
  return formatGroupsBlock(groupByText(facts));
}

/**
 * Resultado de uma injeção — bloco pronto + métricas do turno (base da
 * observabilidade do E7: `recall_ms`, `facts`, `injected_chars`).
 */
export interface InjectionResult {
  /** Bloco formatado, pronto para virar um part de texto. */
  block: string;
  /** Nº de fatos injetados (após orçamento e dedup). Pode ser > `lines`. */
  facts: number;
  /** Linhas do bloco (após colapso de texto idêntico). */
  lines: number;
  /** Itens devolvidos pelo recall, antes do dedup do turno. */
  received: number;
  /** `received - facts`: itens que não chegaram ao bloco. */
  dropped: number;
  /** Chars do bloco injetado. */
  chars: number;
  /** Latência do recall HTTP (ms). */
  recallMs: number;
}

/** Opções de `recall` derivadas da config (limit/max_tokens/signal). */
function recallOpts(cfg: RecallConfig, signal?: AbortSignal): RecallOpts {
  const opts: RecallOpts = { limit: cfg.maxMemories };
  if (cfg.memoryMaxTokens !== undefined) opts.maxTokens = cfg.memoryMaxTokens;
  if (signal) opts.signal = signal;
  return opts;
}

/**
 * O que uma passada de recall devolve ANTES de formatar (E3c-S2): os fatos já
 * filtrados pelo dedup do turno e cortados ao teto `maxMemories`. Não há mais
 * teto de chars no cliente (ADR-009): o volume é limitado no servidor pelo
 * `max_tokens` por endpoint.
 */
export interface MemoryPrep {
  facts: Fact[];
  /** Itens crus do recall (antes do filtro de `seen`) — base de `dropped`. */
  received: number;
  recallMs: number;
}

/** Timeout da chamada de recall como `AbortSignal` (ou `undefined` sem teto). */
function timeoutSignal(cfg: RecallConfig): AbortSignal | undefined {
  return cfg.timeoutMs && cfg.timeoutMs > 0
    ? AbortSignal.timeout(cfg.timeoutMs)
    : undefined;
}

/** Loga o envelope A1 quando o servidor devolve `truncated`. */
function logBudget(result: RecallResult): void {
  if (result.truncated) {
    log(
      `recall truncated tokens_estimated=${result.tokensEstimated ?? "?"} ` +
        `(orçamento A1)`,
    );
  }
}

/**
 * Recall de baixo nível: chama o client e loga o envelope A1. Lança no erro do
 * client (HTTP tipado / transporte) — a política de degradação fica no hook.
 */
async function runRecall(
  client: RecallClient,
  cfg: RecallConfig,
  query: string,
  signal?: AbortSignal,
): Promise<{ result: RecallResult; recallMs: number }> {
  const start = Date.now();
  const result = await client.recall(query, recallOpts(cfg, signal));
  const recallMs = Date.now() - start;
  logBudget(result);
  return { result, recallMs };
}

/** Linha de observabilidade do turno (E7; campos de caminho desde a E9-S4). */
export function logInjection(m: InjectionResult): void {
  log(
    `inject recall_ms=${m.recallMs} received=${m.received} facts=${m.facts} ` +
      `lines=${m.lines} dropped=${m.dropped} injected_chars=${m.chars}`,
  );
}

/**
 * Emite o aviso de identidade malformada (decisão 2). Devolve `true` quando
 * avisou — quem tem estado de turno usa o retorno para "uma vez por turno" sem
 * reimplementar a condição (que divergiria do aviso).
 */
function warnMalformedIds(facts: Fact[], escopo: string): boolean {
  const invalid = invalidIdentityCount(facts);
  if (invalid === 0) return false;
  log(
    `recall: uuid fora do formato 8-4-4-4-12 em ${invalid} item(ns) — ` +
      `marcador(es) [id=]/[ep=] omitido(s) no bloco (${escopo})`,
  );
  return true;
}

/**
 * Recall + orçamento + formatação, sem estado. Devolve o bloco pronto para virar
 * um part injetado, ou `null` quando não há o que injetar (0 fatos após o
 * orçamento). **Lança** o erro do client — quem chama (o hook) degrada.
 *
 * Sem observabilidade de turno (isso é do `MemoryInjector`, o caminho do hook).
 * Caminho avulso não tem estado de turno: uma chamada = um aviso.
 */
export async function recallAndFormat(
  client: RecallClient,
  cfg: RecallConfig,
  query: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const { result } = await runRecall(client, cfg, query, signal);
  const facts = applyBudget(result.facts, cfg);
  warnMalformedIds(facts, "recall avulso");
  return formatMemoryBlock(facts);
}

/**
 * Injetor com estado de **dedup por turno** (FR-104): a mesma memória não é
 * reinjetada no mesmo turno.
 *
 * O **turno** aqui é o que o nome diz: uma mensagem do usuário e as respostas do
 * modelo até a próxima mensagem do usuário. A identidade é o `turnoId` — o `id`
 * da `UserMessage` do Kilo (estável e único por turno). O **texto** do usuário
 * NÃO serve: duas mensagens diferentes com o mesmo texto colapsariam no mesmo
 * turno e a segunda não receberia memória; e um turno que roda o `transform`
 * mais de uma vez não pode ser tratado como turno novo.
 *
 * Ao mudar o `turnoId`, o conjunto de fatos já injetados é limpo. Fatos já vistos
 * no turno são filtrados antes do orçamento — se nada sobra, devolve `null` (não
 * injeta bloco vazio).
 *
 * > Nota de vocabulário: no antecessor (openviking) `turno` designava o **batch
 * > de ingestão** (`turnQueue`, `ingestBatchSize` → `POST …/messages/batch`) —
 * > nome herdado, semanticamente impróprio. Aqui o termo volta ao sentido
 * > literal (um passo da conversa); o lote de ingestão é `batch` (E4).
 */
export class MemoryInjector {
  private readonly client: RecallClient;
  private readonly cfg: RecallConfig;
  /** `turnoId` corrente; `null` = nenhum turno visto ainda nesta sessão. */
  private turnoId: string | null = null;
  /** O turno corrente já injetou um bloco? Um turno injeta **no máximo um**. */
  private injectedThisTurn = false;
  /** Aviso de uuid malformado já saiu neste turno? Um **por turno por família**. */
  private idsWarnedThisTurn = false;
  private readonly seen = new Set<string>();

  constructor(client: RecallClient, cfg: RecallConfig) {
    this.client = client;
    this.cfg = cfg;
  }

  /** Health gate opcional — `true` quando pode tentar o recall. */
  async ready(): Promise<boolean> {
    if (!this.cfg.healthGate || !this.client.health) return true;
    try {
      return (await this.client.health()).ok;
    } catch {
      return false;
    }
  }

  /**
   * Sincroniza o turno: ao mudar o `turnoId`, limpa o dedup. Devolve `true`
   * quando a família AINDA não injetou neste turno (pode tentar). Idempotente —
   * chamável mais de uma vez no mesmo turno (o `transform` roda 2×).
   */
  beginTurn(turnoId: string): boolean {
    if (turnoId !== this.turnoId) {
      this.turnoId = turnoId;
      this.seen.clear();
      this.injectedThisTurn = false;
      this.idsWarnedThisTurn = false;
    }
    return !this.injectedThisTurn;
  }

  /**
   * Avisa UMA vez por turno quando a identidade veio presente mas malformada
   * (decisão 2). Um booleano, como `floorWarnedThisTurn` do `CodeInjector`:
   * repetir por uuid transformaria um deploy desalinhado em spam de log.
   * Ausência de uuid (servidor antigo) NÃO avisa — é degradação esperada.
   */
  private warnInvalidIds(facts: Fact[]): void {
    if (this.idsWarnedThisTurn) return;
    this.idsWarnedThisTurn = warnMalformedIds(facts, "injeção do turno");
  }

  /**
   * Prepara uma injeção de memória SEM commitar (E3c-S2): sincroniza o turno,
   * checa "um bloco por turno", faz o recall e devolve os fatos **filtrados pelo
   * dedup** e cortados ao teto `maxMemories`. `null` ⇒ nada a preparar (turno já
   * injetou / teto zero). **Lança** o erro do client — o orquestrador decide.
   *
   * `received` é o tamanho cru de `result.facts`, medido ANTES do filtro de
   * `seen`: é o denominador de `dropped`, que cobre dedup e corte por teto.
   */
  async prepare(turnoId: string, query: string): Promise<MemoryPrep | null> {
    if (!this.beginTurn(turnoId)) return null;
    const { result, recallMs } = await runRecall(
      this.client,
      this.cfg,
      query,
      timeoutSignal(this.cfg),
    );
    const received = result.facts.length;
    const fresh = dedupeByFactKey(
      result.facts.filter((f) => !this.seen.has(factKey(f))),
    );
    const facts = fresh.slice(0, Math.max(0, this.cfg.maxMemories));
    this.warnInvalidIds(facts);
    return { facts, received, recallMs };
  }

  /**
   * Commita o resultado de `prepare` com a lista final (`applyJointBudget` pode
   * ter cortado mais). Marca o dedup e devolve o bloco formatado — `null` quando
   * a lista final ficou vazia (não injeta bloco vazio). Só marca o turno como
   * injetado quando HOUVE bloco: lista vazia não consome o "um por turno" (mesma
   * semântica do E2 — a próxima passada do `transform` pode tentar de novo).
   */
  commit(prep: MemoryPrep, facts: Fact[]): InjectionResult | null {
    // Agrupa UMA vez: o mesmo agrupamento formata o bloco e conta `lines`, então
    // `lines` não pode divergir do bloco por uma segunda passada.
    const groups = groupByText(facts);
    const block = formatGroupsBlock(groups);
    if (!block) return null;
    // E9-S3: marca TODOS os uuids de TODOS os fatos injetados. Se marcasse só o
    // primeiro de um grupo colapsado, o segundo voltaria no turno seguinte como
    // linha separada — perda silenciosa de memória.
    for (const f of facts) this.seen.add(factKey(f));
    this.injectedThisTurn = true;
    const injection: InjectionResult = {
      block,
      facts: facts.length,
      lines: groups.length,
      received: prep.received,
      dropped: prep.received - facts.length,
      chars: block.length,
      recallMs: prep.recallMs,
    };
    logInjection(injection);
    return injection;
  }

  /**
   * Recall + dedup + orçamento + bloco (caminho só-de-memória, E2). `null` ⇒ nada
   * a injetar. Fina camada sobre `prepare`/`commit` com `applyBudget` (corte por
   * contagem — `maxMemories`; o volume é do servidor, ADR-009).
   *
   * `turnoId` identifica o turno (o `id` da `UserMessage`); `query` é o texto
   * usado no recall. Trocar de turno limpa o dedup; o mesmo turno NUNCA
   * reinjeta a mesma memória, por mais vezes que o `transform` rode nele.
   */
  async inject(turnoId: string, query: string): Promise<InjectionResult | null> {
    const prep = await this.prepare(turnoId, query);
    if (!prep) return null;
    const facts = applyBudget(prep.facts, this.cfg);
    const injection = this.commit(prep, facts);
    if (!injection) {
      debug(`recall: nada novo a injetar (${prep.facts.length} fatos)`);
    }
    return injection;
  }
}
