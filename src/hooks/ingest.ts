/**
 * Hook da ingestão (E4-S1) — thin.
 *
 * Registra o hook genérico `event` do Kilo e, ao ver `message.updated` ou
 * `session.idle`, **acorda** a rotina em background. O evento é só sinal: nem o
 * payload nem `parts` são fonte de conteúdo (ADR-007) — a rotina lê o `kilo.db`.
 *
 * Não há limiar por linhas (E4-S7d): `message.updated` envia só turno fechado;
 * `session.idle` fecha o turno aberto. Um turno que fica aberto sem próximo
 * evento ganha um **timer de idade** (default 30 min, E4-S7d) que o drena.
 *
 * Os **dois** eventos apontam para a MESMA rotina (ADR-007); a diferença é o
 * parâmetro (`drainAll`), não duas implementações.
 *
 * Nunca bloqueia o turno (FR-203): o handler resolve assim que dispara a rotina
 * (`void runIngest(...)`); a trava por sessão evita corrida entre os eventos
 * repetidos (`message.updated` dispara 2–3× por mensagem — medido).
 */

import { debug, logFatal } from "../logger.ts";
import { resolveTurnMaxAgeMs } from "../config.ts";
import {
  createBackendProvider,
  type BackendProvider,
  type DbPathSource,
  type SqliteBackend,
} from "../ingest/db.ts";
import {
  runIngest,
  type IngestClient,
  type IngestConfig,
  type IngestOutcome,
  type IngestRuntime,
} from "../ingest/routine.ts";

/** Dependências do hook (injetáveis para teste, sem banco/rede reais). */
export interface IngestHookRuntime {
  cfg: IngestConfig;
  /**
   * Caminho do `kilo.db` — string fixa **ou** resolvedor lazy (`DbPathSource`).
   * O resolvedor desacopla a resolução do boot: resolver no `server()` do plugin
   * podia travar quando dependia do runtime (deadlock medido). A resolução fica
   * para a primeira abertura do backend, fora do caminho crítico. Aceita
   * resolver síncrono (`resolveRuntimeDbPath`, regra do runtime sem I/O) ou
   * assíncrono.
   */
  dbPath: DbPathSource;
  /** Caminho do estado (`.kilo/graph-ingest.json`). */
  statePath: string;
  client: IngestClient;
  /** Backend SQLite injetável (teste) — quando ausente, abre o real. */
  backend?: SqliteBackend;
  /** Trava compartilhada entre os gatilhos (default criada aqui). */
  lock?: Set<string>;
}

/** Forma mínima do `Event` do SDK que a ingestão consome. */
interface EventLike {
  type?: unknown;
  properties?: {
    info?: { sessionID?: unknown };
    sessionID?: unknown;
  };
}

/** Extrai o `sessionID` do evento (`message.updated` traz em `properties.info`). */
export function sessionIdFromEvent(event: EventLike): string | null {
  const fromInfo = event.properties?.info?.sessionID;
  if (typeof fromInfo === "string" && fromInfo) return fromInfo;
  const fromProps = event.properties?.sessionID;
  if (typeof fromProps === "string" && fromProps) return fromProps;
  return null;
}

/** Relógio do timer de idade. Injetar exigiria um seam global; os testes usam
 * uma idade curta (40 ms) e o `setTimeout` real, que exercita o mesmo cálculo de
 * delay sem tornar o teste dependente de um relógio falso. */
const nowMs = (): number => Date.now();

/**
 * Lê a idade do turno da config, com default e clamp.
 *
 * **Uma única implementação** (`resolveTurnMaxAgeMs` em `config.ts`) para o
 * config e o hook: duas cópias divergiriam no caso fracionário (`2.5` ⇒ default
 * num lado, `2` ms no outro). A config já valida; isto cobre um
 * `IngestConfig` construído à mão (teste/CLI).
 */
function resolveTurnMaxAge(value: number | undefined): number {
  return resolveTurnMaxAgeMs(value);
}

export function ingestHook(rt: IngestHookRuntime) {
  const lock = rt.lock ?? new Set<string>();
  const routineRt: IngestRuntime = {
    cfg: rt.cfg,
    statePath: rt.statePath,
    client: rt.client,
    lock,
  };

  // Backend lazy e **retentável** (revisão adversarial da E4-S1): falha de
  // abertura não é cacheada, e o handle é fechado no `dispose`. Backend
  // injetado (teste) tem precedência e é embrulhado num provedor trivial.
  const provider: BackendProvider = rt.backend
    ? { get: async () => rt.backend!, close: () => {} }
    : createBackendProvider(rt.dbPath, {
        // Degradação explícita (ADR-007): sem banco a ingestão não roda — mas
        // nunca é silencioso.
        onError: (err) =>
          logFatal(
            `ingest open db (${typeof rt.dbPath === "string" ? rt.dbPath : "runtime"})`,
            err,
          ),
      });

  /**
   * Timers de idade por sessão (E4-S7d). O `Map` vive na **closure do hook**,
   * não em módulo: a chave `sessionId` nunca cruza workspaces (o hook é
   * instanciado uma vez por boot **por workspace**).
   *
   * `turnStartedAt` é quando o turno foi visto aberto pela primeira vez (o
   * rearme **não** o atualiza — senão um turno sem `user` novo nunca venceria
   * enquanto chegassem `message.updated`). `statePath` é redundante com o hook,
   * mas torna o timer auto-descritivo.
   */
  const turnTimers = new Map<
    string,
    { timer: NodeJS.Timeout; statePath: string; turnStartedAt: number; maxAge: number }
  >();

  /**
   * Arma/cancela o timer conforme o último `IngestOutcome`.
   *
   * - turno **aberto** e com pendência ⇒ arma (cancelando o anterior e
   *   **preservando** `turnStartedAt`);
   * - turno **fechado** ⇒ cancela e remove;
   * - sem pendência (`rows === 0 && exhausted`) ⇒ nunca arma (timer perpétuo em
   *   sessão ociosa);
   * - `exhausted` com turno aberto e conteúdo ⇒ arma: é exatamente o caso da
   *   cauda (43,6% do conteúdo do corpus), e o `idle` não é observável.
   */
  /**
   * Dispara o flush de idade. Extraído (em vez de anônimo dentro do
   * `setTimeout`) para o teste poder exercitá-lo **sem esperar 30 minutos**: o
   * relógio é injetado, mas o agendamento real do `setTimeout` não é.
   */
  const fireAge = (sessionId: string, backend: SqliteBackend): void => {
    // A entrada NÃO é removida antes do dreno: se a passada falhar, o rearme
    // abaixo a substitui; se devolver `[]` (pendente consolidado em outra
    // passada), a entrada antiga mantém `turnStartedAt` e o timer é rearmado
    // com o tempo restante (nenhum pedido de idade se perde).
    const startedAt = turnTimers.get(sessionId)?.turnStartedAt ?? nowMs();
    turnTimers.delete(sessionId);
    debug(`ingest age flush session=${sessionId}`);
    // `drainAll = true` + `closedByAge`: o hook **verificou** a idade; o turno
    // só fecha agora porque o relógio venceu (matriz da S7d).
    void runIngest(routineRt, backend, sessionId, true)
      .then((next) => {
        armTurnTimer(sessionId, backend, next, startedAt);
      })
      .catch(() => {
        // `runIngest` não deveria rejeitar; se rejeitar, o timer não pode
        // desaparecer junto com a pendência.
        armTurnTimer(sessionId, backend, [{ sent: false, rows: 0, closed: false }], startedAt);
      });
  };

  /** Arma (ou rearma) o `setTimeout` da sessão, sempre com `unref`. */
  const armTimer = (
    sessionId: string,
    backend: SqliteBackend,
    turnStartedAt: number,
    maxAge: number,
  ): void => {
    const timer = setTimeout(
      () => fireAge(sessionId, backend),
      Math.max(0, turnStartedAt + maxAge - nowMs()),
    );
    // `unref`: o timer nunca segura o processo vivo.
    timer.unref();
    turnTimers.set(sessionId, { timer, statePath: rt.statePath, turnStartedAt, maxAge });
  };

  const armTurnTimer = (
    sessionId: string,
    backend: SqliteBackend,
    outcomes: IngestOutcome[],
    /**
     * Origem do turno, quando quem chama já a conhece (o flush de idade). Sem
     * isso, `existing?.turnStartedAt` é a única fonte e um `outcomes=[]` a
     * perderia.
     */
    startedAtOverride?: number,
  ): void => {
    if (!rt.cfg.enabled) return;
    const last = outcomes[outcomes.length - 1];
    const existing = turnTimers.get(sessionId);
    if (!last) {
      // Passada não executou (trava ocupada, `pendingDrain` consolidado): o
      // turno continua pendente. Se havia timer, o início é preservado e o
      // timer é rearmado — senão o pedido de idade se perderia até um evento
      // que pode nunca vir.
      if (!existing && startedAtOverride === undefined) return;
      const maxAge = resolveTurnMaxAge(rt.cfg.turn_max_age_ms);
      const turnStartedAt = existing?.turnStartedAt ?? startedAtOverride ?? nowMs();
      if (existing) clearTimeout(existing.timer);
      armTimer(sessionId, backend, turnStartedAt, maxAge);
      return;
    }
    if (last.closed !== false) {
      // Turno fechou (ou não houve leitura): nada a esperar.
      if (existing) {
        clearTimeout(existing.timer);
        turnTimers.delete(sessionId);
      }
      return;
    }
    if (last.rows === 0 && last.exhausted) {
      // Sessão ociosa sem pendência: nenhum timer.
      if (existing) {
        clearTimeout(existing.timer);
        turnTimers.delete(sessionId);
      }
      return;
    }
    const maxAge = resolveTurnMaxAge(rt.cfg.turn_max_age_ms);
    // `turnStartedAt` é preservado: um turno que recebe `message.updated` sem
    // parar deve vencer no instante original, não 30 min após o último evento.
    const turnStartedAt = existing?.turnStartedAt ?? startedAtOverride ?? nowMs();
    if (existing) clearTimeout(existing.timer);
    const timer = setTimeout(
      () => fireAge(sessionId, backend),
      Math.max(0, turnStartedAt + maxAge - nowMs()),
    );
    // `unref`: o timer nunca segura o processo vivo.
    timer.unref();

    turnTimers.set(sessionId, { timer, statePath: rt.statePath, turnStartedAt, maxAge });
  };

  return {
    event: async (input: { event: unknown }): Promise<void> => {
      if (!rt.cfg.enabled) return;
      const event = (input?.event ?? {}) as EventLike;
      // Os dois gatilhos acordam a MESMA rotina; `session.idle` leva `drainAll`.
      const drainAll =
        event.type === "session.idle"
          ? true
          : event.type === "message.updated"
            ? false
            : null;
      if (drainAll === null) return;
      const sessionId = sessionIdFromEvent(event);
      if (!sessionId) return;
      let backend: SqliteBackend;
      try {
        backend = await provider.get();
      } catch {
        // Já logado pelo `onError`; o próximo evento tenta abrir de novo.
        return;
      }
      debug(`ingest wake session=${sessionId} type=${event.type} drain=${drainAll}`);
      // Background: o evento NUNCA espera a ingestão (FR-203). `runIngest`
      // engole os erros; a promessa não é drenada no shutdown.
      void runIngest(routineRt, backend, sessionId, drainAll).then((outcomes) => {
        // E4-S7d: o turno que ficou aberto ganha um timer de idade. Só um por
        // sessão: o anterior é cancelado antes de armar o novo.
        armTurnTimer(sessionId, backend, outcomes);
      });
    },
    dispose: (): void => {
      // E4-S7d: nenhum timer sobrevive ao dispose (o teste conta timers vivos).
      for (const entry of turnTimers.values()) clearTimeout(entry.timer);
      turnTimers.clear();
      provider.close();
    },
    /** Inspeção de timers (testes de vida útil: unref, rearme, dispose). */
    __timers: turnTimers,
    /** Dispara o flush de idade (teste determinístico, sem esperar 30 min). */
    __fireAge: (sessionId: string, backend: SqliteBackend): void => fireAge(sessionId, backend),
    /** Quanto falta para o timer da sessão vencer (ms), ou `-1` se não há. */
    __delayLeft: (sessionId: string): number => {
      const entry = turnTimers.get(sessionId);
      if (!entry) return -1;
      return entry.turnStartedAt + entry.maxAge - nowMs();
    },
  };
}
