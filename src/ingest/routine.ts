/**
 * `ingest/routine.ts` — a **única** rotina de ingestão (E4-S1).
 *
 * Os gatilhos (`message.updated`, `session.idle`, o timer de idade da E4-S7d)
 * acordam esta rotina; o evento **nunca** ingere nem carrega conteúdo (ADR-007)
 * — a rotina lê o banco pelo cursor e decide. A unidade de envio é o **turno**
 * (E4-S7): `message.updated` envia turnos fechados e para no aberto;
 * `session.idle`/CLI/timer fecham o turno aberto (`closedByAge`).
 *
 * Garantias:
 *   - **nunca lança** pela interface `runIngest` (degrada e loga);
 *   - **trava por sessão**: chamadas concorrentes (os eventos repetem) não
 *     avançam o cursor duas vezes para o mesmo lote;
 *   - hash e cursor só são gravados **após** o `202` (aceite — L-1).
 */

import {
  AuthError,
  InfraError,
  MemtierHttpError,
  type MemtierClient,
} from "../client.ts";
import { debug, log, logFatal } from "../logger.ts";
import {
  batchHash,
  latestReferenceTime,
  MAX_SLICE_BYTES,
  renderBodyWithinLimit,
  utf8Bytes,
  type Batch,
} from "./batch.ts";
import {
  cursorBefore,
  findTurnOpener,
  IngestReadError,
  isExhausted,
  readTurn,
  type IngestMessage,
  type SessionCursor,
  type SqliteBackend,
} from "./db.ts";
import {
  hasSentBatch,
  loadState,
  markBatchAccepted,
  markBatchSent,
  saveState,
  setCursor,
  type IngestState,
} from "./state.ts";

/** Config da ingestão (subconjunto de `ingest.*`). */
export interface IngestConfig {
  enabled: boolean;
  /**
   * Teto de mensagens **com conteúdo** por episódio (E4-S7c; default 60). Não
   * é limiar de gatilho nem contagem de linhas lidas.
   */
  batch_size: number;
  /**
   * Idade que fecha um turno aberto (E4-S7d; default 1.800.000 = 30 min).
   * Opcional na rotina: quem chama sem idade usa o default; o hook sempre passa.
   */
  turn_max_age_ms?: number;
  /** Teto de hashes por workspace (L-2; aplicado na E4-S4). */
  max_hashes: number;
}

/** O que a rotina precisa do client (permite stub estreito em teste). */
export type IngestClient = Pick<MemtierClient, "ingest">;

/**
 * Estado já resetado que foi logado (L-3) — evita repetir a linha a cada
 * gatilho num workspace cujo estado ainda não existe. Chave: caminho + classe
 * do reset (ausente/corrompido).
 */
const resetLogged = new Set<string>();

/** Extrai a classe do reset do motivo (para a chave de dedup do log). */
function resetClass(reason: string): string {
  if (reason.startsWith("JSON corrompido")) return "corrupt";
  if (reason.startsWith("shape inválido")) return "shape";
  return "missing";
}

/**
 * Mutex assíncrono **por workspace** (caminho do estado) em torno de uma passada
 * da rotina. A trava do `IngestRuntime` é **por sessão** (ADR-007 D-7), mas o
 * arquivo de estado é do **workspace**: duas sessões diferentes rodando em
 * paralelo fariam `loadState`→`saveState` e a última escrita perderia a da outra
 * (cursor/hash perdidos ⇒ reenvio). Este mutex serializa a transação
 * ler-modificar-gravar por workspace (achado da revisão adversarial). Sessões
 * DIFERENTES continuam permitidas; elas apenas enfileiram na seção crítica.
 */
const wsMutex = new Map<string, Promise<void>>();

/**
 * Drenos (`session.idle`) **pedidos** enquanto outra passada segurava a trava.
 * Consumido por quem detém a trava (não descartado) — garante que o resto seja
 * drenado mesmo se o `session.idle` chegar no meio de uma passada de
 * `message.updated` (decisão 4; achado da revisão adversarial).
 *
 * Chave `${statePath}\0${sessionId}`: o mesmo `sessionId` em workspaces
 * distintos é outro pedido (o arquivo de estado é do workspace).
 */
interface PendingDrain {
  closedByAge: boolean;
}
const pendingDrain = new Map<string, PendingDrain>();

async function withWorkspaceLock<T>(path: string, fn: () => Promise<T>): Promise<T> {
  const prev = wsMutex.get(path) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const chained = prev.then(() => gate);
  wsMutex.set(path, chained);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (wsMutex.get(path) === chained) wsMutex.delete(path);
  }
}

/** Dependências da rotina (injetáveis para teste, sem banco/rede reais). */
export interface IngestRuntime {
  cfg: IngestConfig;
  /** Caminho do estado (`.kilo/graph-ingest.json`). */
  statePath: string;
  client: IngestClient;
  /** Trava por sessão, compartilhada entre os gatilhos (uma execução por vez). */
  lock: Set<string>;
}

/** Resultado de uma passada (observabilidade + teste). */
export interface IngestOutcome {
  /** `true` quando um lote foi enviado e aceito (202). */
  sent: boolean;
  /** Linhas lidas do banco nesta passada (métrica; NÃO é condição de parada). */
  rows: number;
  /** `true` = não há mais linha após o cursor (fim da sessão). */
  exhausted?: boolean;
  /** `true` = a fatia fechou; o laço pode continuar drenando. */
  closed?: boolean;
  hash?: string;
  jobId?: string;
  msgs?: number;
  /**
   * `false` quando a passada **não** avançou o cursor (o dreno deve parar, não
   * girar). `undefined`/`true` = houve progresso ou nada a fazer. É medido
   * dentro da seção crítica (não relendo o arquivo), para não confundir um
   * avanço de outra sessão com o desta.
   */
  cursorAdvanced?: boolean;
}

/**
 * Classifica a falha do envio para o log correto (nunca propaga):
 * `401`/`403` precisa de ação (visível); `503` é memtier degradado (discreto);
 * o resto é inesperado (visível).
 */
export function logIngestFailure(err: unknown): void {
  if (err instanceof AuthError) {
    logFatal(`ingest auth (${err.status})`, err);
    return;
  }
  if (err instanceof InfraError) {
    log(`ingest: memtier indisponível (${err.status}); lote não enviado`);
    return;
  }
  if (err instanceof MemtierHttpError) {
    logFatal(`ingest (${err.status})`, err);
    return;
  }
  if (err instanceof IngestReadError) {
    // Leitura do banco falhou (transitório): nada foi enviado nem perdido — o
    // próximo gatilho relê. Degrada em log, nunca fatal (NFR-03).
    log("ingest: banco indisponível; lote não enviado (retry no próximo gatilho)");
    return;
  }
  logFatal("ingest", err);
}

/** Estados que já tiveram a migração logada (dedup por `statePath`). */
const migrationLogged = new Set<string>();

/**
 * Migra `lines20-v1` → `turn-v1` **uma vez** (E4-S7b, decisão 11).
 *
 * Preserva `sessions` e `sentBatches`, **limpa** `sentBatchHashes` (5.000
 * hashes mortos que nunca mais seriam comparados) e **recua** o cursor de cada
 * sessão até o abridor do turno corrente. O recuo é obrigatório: o cursor
 * legado pode estar no meio do turno, e sem ele o 1º episódio sairia só com
 * `assistant`, sem o pedido.
 *
 * **Atomicidade.** Os recuos são acumulados num mapa local e só entram no
 * estado (com `strategy` e a limpeza de hashes) se **todas** as sessões
 * migrarem. Uma falha transitória de leitura em qualquer sessão descarta o
 * mapa inteiro e deixa o estado em `lines20-v1` intocado — sem isso o `state`
 * parcial seria persistido por um `saveState` posterior da própria passada, e a
 * próxima migração recuaria de novo a sessão já recuada (um turno por passada).
 *
 * Reingestão: o recuo produz um intervalo **maior**; o pedido volta a entrar no
 * episódio (é o objetivo). A mensagem já aceita dentro do turno pode reaparecer
 * no episódio novo — custo assumido na spec (a duplicação só acontece quando o
 * turno foi partido antes da migração; o hash novo não casa com o antigo por
 * construção).
 */
function migrateStrategy(rt: IngestRuntime, state: IngestState, backend: SqliteBackend): void {
  if (state.strategy === "turn-v1") return;
  const rewound: Record<string, SessionCursor> = {};
  for (const sessionId of Object.keys(state.sessions)) {
    const cursor = state.sessions[sessionId]!;
    let opener: IngestMessage | null;
    try {
      opener = findTurnOpener(backend, sessionId, cursor);
      if (opener) rewound[sessionId] = cursorBefore(backend, sessionId, opener);
    } catch (err) {
      // Leitura falhou no meio: NADA é migrado nesta passada (nem as sessões
      // já recuadas). A migração roda de novo no próximo gatilho.
      debug(`ingest: migração adiada session=${sessionId}`);
      void err;
      return;
    }
  }
  Object.assign(state.sessions, rewound);
  state.strategy = "turn-v1";
  state.sentBatchHashes = [];
  saveState(rt.statePath, state);
  const key = rt.statePath;
  if (migrationLogged.has(key)) return;
  migrationLogged.add(key);
  log(
    `ingest: estratégia migrada lines20-v1 → turn-v1 (cursor recuado ao abridor, hashes limpos)` +
      ` sessions=${Object.keys(state.sessions).length} recuados=${Object.keys(rewound).length}`,
  );
}

/**
 * Uma passada da rotina. **Pode lançar** no erro do client (HTTP/tipado) — a
 * política de degradação e a trava ficam em `runIngest`. Não avança o cursor
 * quando o envio falha (o próximo gatilho relê o mesmo lote).
 *
 * `drainAll` (E4-S3) é a **única** diferença entre os dois gatilhos: quando
 * `true` (`session.idle`/CLI/timer de idade), o turno **aberto** também é
 * fechado (`closedByAge`) e enviado; quando `false` (`message.updated`), só
 * turno **fechado** (fronteira, teto de mensagens ou de bytes) sai. Não há
 * limiar por linhas desde a E4-S7d.
 */
export async function ingestOnce(
  rt: IngestRuntime,
  backend: SqliteBackend,
  sessionId: string,
  drainAll = false,
  /**
   * Override do `closedByAge` para um dreno **consolidado** (E4-S7d). Ausente ⇒
   * igual a `drainAll`, que é a matriz dos quatro gatilhos. Existe porque um
   * pedido pendente carrega o próprio flag, e o consumidor não pode descartá-lo
   * (um pedido de idade viraria dreno comum e o turno jovem sairia cedo).
   */
  closedByAge?: boolean,
): Promise<IngestOutcome> {
  if (!rt.cfg.enabled) return { sent: false, rows: 0 };

  // L-3: o reset do estado é **registrado**, nunca silencioso — o cursor volta
  // ao início e o próximo `session.idle` reenvia (custo aceito). Registrado uma
  // vez por estado/motivo (senão todo `message.updated` de um workspace novo
  // repetiria a linha).
  const state = loadState(
    rt.statePath,
    undefined,
    (reason) => {
      const key = `${rt.statePath}\0${resetClass(reason)}`;
      if (resetLogged.has(key)) return;
      resetLogged.add(key);
      log(`ingest: estado resetado (${reason}); cursor reinicia session=${sessionId}`);
    },
    // Shape inválido NÃO é reset: o estado é válido, só está na estratégia
    // anterior. Loga separado para o operador não ler "perda".
    (reason) => {
      const key = `${rt.statePath}\0shape:${reason}`;
      if (resetLogged.has(key)) return;
      resetLogged.add(key);
      log(`ingest: estado com shape inesperado (${reason}); migração segue`);
    },
  );
  // Migração de estratégia (E4-S7b): roda **após** o `loadState`, com
  // `saveState` próprio e dedup próprio — nunca pelo `onReset` (que a
  // classificaria como "estado resetado", e o operador leria perda quando o
  // cursor foi preservado).
  migrateStrategy(rt, state, backend);

  const prev = state.sessions[sessionId] ?? { last_ts: 0, last_id: "" };
  // Defesa local: `batch_size` inválido não pode virar "sem teto" (um turno de
  // 261 mensagens sairia num episódio só). A config já aplica o default; este
  // guard cobre um `IngestRuntime` construído à mão.
  const maxMessages = Number.isFinite(rt.cfg.batch_size) && rt.cfg.batch_size > 0
    ? Math.floor(rt.cfg.batch_size)
    : 60;
  const turn = readTurn(
    backend,
    sessionId,
    prev,
    {
      maxMessages,
      maxBytes: MAX_SLICE_BYTES,
      // Matriz `drainAll` × `closedByAge` (E4-S7d): `message.updated` só envia
      // turno fechado; `session.idle`/CLI **afirmam** que o turno acabou; o
      // timer de idade (também `drainAll=true`) só chega aqui quando o relógio
      // já venceu. Quem decide a idade é o hook, não a rotina — por isso a
      // rotina não olha o relógio.
      closedByAge: closedByAge ?? drainAll,
    },
    // Linha "veneno" (`data` não-JSON): avança o cursor (é irrecuperável), mas
    // deixa rastro — nunca silenciosa (revisão adversarial da E4-S1).
    (msgId) => log(`ingest: linha ilegível ignorada id=${msgId} session=${sessionId}`),
  );
  const { messages, last, rows } = turn;

  // Terminação = query após o cursor vazia (decisão 12). Melhor-esforço: uma
  // falha transitória **nesta** consulta não pode descartar um lote já pronto,
  // então o erro degrada para "não esgotado" e o próximo gatilho reavalia.
  let exhausted = false;
  try {
    exhausted = isExhausted(backend, sessionId, last ?? prev);
  } catch (err) {
    if (!(err instanceof IngestReadError)) throw err;
    debug(`ingest: não foi possível verificar fim da sessão session=${sessionId}`);
  }
  if (rows === 0) {
    debug(`ingest: sem pendências session=${sessionId}`);
    return {
      sent: false,
      rows: 0,
      cursorAdvanced: false,
      exhausted,
      closed: true,
    };
  }
  // Sem limiar por linhas (decisão 1): quem decide enviar é o turno estar
  // **fechado** (fronteira, teto, `drainAll`/idade). Turno aberto não sai em
  // `message.updated` e o laço para nele.
  if (!turn.closed) {
    debug(
      `ingest: turno aberto rows=${rows} session=${sessionId}; aguardando fecho`,
    );
    return {
      sent: false,
      rows,
      cursorAdvanced: false,
      exhausted,
      closed: false,
    };
  }
  // Nada com conteúdo na fatia: só há cauda/linhas ilegíveis. O cursor avança
  // sobre o que foi escaneado (senão trava); o `body` não pode ser vazio.
  if (messages.length === 0) {
    if (last) {
      setCursor(state, sessionId, last);
      saveState(rt.statePath, state);
    } else {
      // Nenhuma linha avançável (id/ts inválidos na janela): não trava o dreno,
      // mas registra — nunca silencioso.
      log(`ingest: ${rows} linhas sem id/ts válidos session=${sessionId}`);
    }
    debug(`ingest: lote de ${rows} linhas sem texto session=${sessionId}`);
    return {
      sent: false,
      rows,
      cursorAdvanced: last !== null,
      exhausted,
      closed: turn.closed,
    };
  }

  // Corpo com o cabeçalho da continuação (decisão 5) e o guard dos 64 KB do
  // servidor (decisão 10): o abridor entra no orçamento e é truncado com marca
  // se `abridor + mensagens` não couber.
  const rendered = renderBodyWithinLimit(messages, turn.opener, turn.isContinuation);
  if (rendered.truncatedChars !== 0) {
    // `> 0` = cabeçalho truncado (decisão 10); `< 0` = último recurso (corpo
    // que não caberia nem sem cabeçalho — mensagem maior que o limite do
    // servidor). Os dois são **logados**, nunca silenciosos.
    log(
      `ingest: corpo truncado chars=${rendered.truncatedChars} ` +
        `bytes=${utf8Bytes(rendered.body)} session=${sessionId}`,
    );
  }
  const batch: Batch = {
    body: rendered.body,
    hash: batchHash(messages, sessionId),
    referenceTime: latestReferenceTime(messages),
  };
  if (hasSentBatch(state, batch.hash)) {
    if (last) {
      setCursor(state, sessionId, last);
      saveState(rt.statePath, state);
    }
    debug(`ingest: lote ${batch.hash} já enviado (dedup) session=${sessionId}`);
    return {
      sent: false,
      rows,
      hash: batch.hash,
      cursorAdvanced: last !== null,
      exhausted,
      closed: turn.closed,
    };
  }

  const res = await rt.client.ingest(batch.body, batch.referenceTime, sessionId);
  // Só após o 202: hash (idempotência, com teto FIFO — L-2), auditoria (L-1) e
  // cursor avançam juntos, no mesmo write atômico. O 202 confirma o **ACEITE**,
  // não o processamento: `confirmed:false` é a incerteza auditável. Não se cria
  // reenvio nem espera por confirmação (decisão do dono) — o lote pode ser
  // perdido, e a auditoria permite ao operador identificá-lo.
  markBatchSent(state, batch.hash, rt.cfg.max_hashes);
  markBatchAccepted(
    state,
    {
      hash: batch.hash,
      job_id: res.job_id,
      reference_time: batch.referenceTime,
      accepted_at: new Date().toISOString(),
      confirmed: false,
    },
    rt.cfg.max_hashes,
  );
  if (last) setCursor(state, sessionId, last);
  saveState(rt.statePath, state);

  log(
    `ingest sent session=${sessionId} rows=${rows} msgs=${messages.length} ` +
      `hash=${batch.hash} job_id=${res.job_id ?? "?"} status=${res.status ?? "?"} ` +
      `reference_time=${batch.referenceTime} accepted_not_confirmed=true`,
  );
  return {
    sent: true,
    rows,
    hash: batch.hash,
    jobId: res.job_id,
    msgs: messages.length,
    cursorAdvanced: true,
    exhausted,
    closed: turn.closed,
  };
}

/**
 * Interface estável da rotina: adquire a trava por sessão, roda a passada (ou o
 * **dreno completo**, quando `drainAll`) e **nunca lança** (falha vira log).
 * Chamada em background pelos gatilhos.
 *
 * Devolve as passadas executadas (para observabilidade do chamador — o CLI
 * manual agrega o resumo no console). Chamada concorrente na mesma sessão ⇒
 * `[]` (nada executado). Falha ⇒ passadas até o erro (o erro vira log, não
 * propaga).
 *
 * Com `drainAll = true` (`session.idle`), repete passadas até não sobrar nada
 * (`pendentes == 0`, decisão 4 do ADR-007) — o último lote leva o resto. O
 * avanço do cursor a cada passada garante a terminação; um passo sem progresso
 * (nos casos patológicos) encerra o laço em vez de girar.
 */
export async function runIngest(
  rt: IngestRuntime,
  backend: SqliteBackend,
  sessionId: string,
  drainAll = false,
): Promise<IngestOutcome[]> {
  // Uma passada "não-dreno" segurando a trava por sessão (I/O de banco + estado)
  // não pode fazer um `session.idle` que chega nesse intervalo ser DESCARTADO —
  // senão o resto < lote fica preso até o próximo evento (fere a decisão 4). O
  // pedido de dreno é **consolidado** (`pendingDrain`), não perdido: quem segura
  // a trava o absorve ao terminar.
  const drainKey = `${rt.statePath}\0${sessionId}`;
  if (rt.lock.has(sessionId)) {
    if (drainAll) {
      // O flag vai junto do pedido: quem consome decide a semântica com ele.
      const request: PendingDrain = { closedByAge: true };
      pendingDrain.set(drainKey, request);
      debug(`ingest: dreno pendente registrado session=${sessionId}`);
    } else {
      debug(`ingest: execução concorrente ignorada session=${sessionId}`);
    }
    return [];
  }
  rt.lock.add(sessionId);
  const outcomes: IngestOutcome[] = [];
  try {
    let guard = 0;
    let drain = drainAll;
    /** Flag do pedido consolidado; `undefined` ⇒ derivar de `drain`. */
    let closedByAgeFlag: boolean | undefined;
    while (true) {
      // O mutex por workspace serializa a transação ler-modificar-gravar do
      // arquivo de estado (duas sessões não podem se sobrescrever).
      const outcome = await withWorkspaceLock(rt.statePath, () =>
        ingestOnce(rt, backend, sessionId, drain, drain ? closedByAgeFlag : undefined),
      );
      outcomes.push(outcome);
      // Dreno pedido por um `session.idle`/timer durante esta passada: é
      // **absorvido** (nunca descartado) e o pedido roda já com a semântica de
      // dreno (`closedByAge`), antes de qualquer condição de parada. Quando a
      // passada corrente já é dreno, o pedido está satisfeito (a entrada é
      // removida para o `Map` não crescer).
      // `Map.delete` devolve `boolean` — o pedido tem de ser LIDO antes de
      // removido, senão o flag se perde (era o bug: escrevia e nunca lia).
      const pending = pendingDrain.get(drainKey);
      pendingDrain.delete(drainKey);
      if (pending && !drain) {
        closedByAgeFlag = pending.closedByAge;
        drain = true;
        continue;
      }
      if (!drain && !outcome.closed) {
        // `message.updated`: envia enquanto a fatia **fechar** e para na
        // primeira fatia de turno aberto (decisão do laço, S7c).
        return outcomes;
      }
      if (outcome.exhausted) {
        // Terminação: a query após o cursor voltou vazia (decisão 12).
        debug(`ingest: drenado session=${sessionId}`);
        return outcomes;
      }
      // Progresso esperado: o cursor avançou (send/dedup/sem-texto). Se não
      // avançou e não enviou, para — não girar sobre o mesmo estado.
      if (outcome.cursorAdvanced === false) {
        debug(`ingest: dreno sem progresso session=${sessionId}; encerrando`);
        return outcomes;
      }
      if (++guard > 10_000) {
        logFatal("ingest guard", new Error(`dreno excedeu o teto de passadas session=${sessionId}`));
        return outcomes;
      }
    }
  } catch (err) {
    logIngestFailure(err);
    return outcomes;
  } finally {
    rt.lock.delete(sessionId);
  }
}
