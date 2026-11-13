/**
 * `ingest/db.ts` — leitura do `kilo.db` (E4-S1, tracer bullet).
 *
 * Fonte de verdade da ingestão: o conteúdo **nunca** vem do payload do evento
 * (ADR-007). Aqui se localiza o banco de sessões, se lê `message` + `part` e se
 * remonta o texto de cada mensagem (user E assistant).
 *
 * Backend SQLite: o runtime do Kilo pode ser Bun ou Node. Segue o antecessor
 * (`openviking-memory.js:975`): tenta `bun:sqlite`, depois `node:sqlite`. O
 * `import` é feito por especificador **não-literal** de propósito — o `tsc` não
 * resolve tipos de nenhum dos dois e o backend é tratado como dinâmico.
 *
 * Cursor por **identidade** `(time_created, id)` — nunca `OFFSET` (ADR-008): o
 * avanço é uma tupla, imune à remoção de linhas antes do cursor.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

import { debug } from "../logger.ts";

/** Nome do arquivo do banco de sessões do Kilo (fixo por decisão do runtime). */
export const KILO_DB_FILENAME = "kilo.db";

/** Subconjunto de env que o runtime consulta para localizar o `kilo.db`. */
export interface RuntimeEnv {
  XDG_DATA_HOME?: string;
  KILO_DB?: string;
}

/**
 * Diretório de **dados** do runtime (`Path.data`), do qual o `kilo.db` deriva.
 * Replica a regra do binário do Kilo:
 *
 *   `data = join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "kilo")`
 *
 * **Não** é `Path.state` (`~/.local/state/kilo`): o runtime guarda o banco em
 * `data`, e `GET /path` — que o plugin antes consultava — só expõe `state`,
 * `config`, `worktree` e `directory` (nunca `data`). Derivar de `state` apontava
 * para um diretório sem `kilo.db`. O plugin roda **no mesmo processo** do runtime
 * e herda o `process.env`, então esta é a própria fonte de verdade do runtime.
 */
export function runtimeDataDir(
  env: RuntimeEnv = process.env,
  home: string = homedir(),
): string {
  const xdg = env.XDG_DATA_HOME?.trim();
  const base = xdg && isAbsolute(xdg) ? xdg : join(home, ".local", "share");
  return join(base, "kilo");
}

/**
 * Caminho do `kilo.db` **como o runtime o registra** — sem heurística nem
 * fallback inventado pelo plugin. Regra do binário do Kilo:
 *
 *   - `KILO_DB` setado: `:memory:` ou caminho absoluto ⇒ usado como está;
 *     caso contrário, relativo a `Path.data`;
 *   - sem `KILO_DB`: `join(Path.data, "kilo.db")`.
 *
 * `Path.data` = `XDG_DATA_HOME ?? ~/.local/share` + `/kilo`. `XDG_DATA_HOME`
 * deve ser **absoluto**; um valor relativo é ignorado (cairia no cwd do daemon e
 * apontaria para o lugar errado).
 *
 * `KILO_DB` relativo é resolvido com `join(Path.data, KILO_DB)` **sem
 * sanitização de `..`** — espelha a regra do runtime. O plugin não inventa uma
 * política própria: se o runtime apontar o banco para outro lugar via `KILO_DB`,
 * o plugin deve ler o MESMO arquivo (`KILO_DB` é env do próprio runtime, não
 * entrada não-confiável de rede). Divergir aqui apontaria para um banco que o
 * runtime não usa.
 */
export function defaultDbPath(
  env: RuntimeEnv = process.env,
  home: string = homedir(),
): string {
  const data = runtimeDataDir(env, home);
  const kiloDb = env.KILO_DB?.trim();
  if (kiloDb) {
    if (kiloDb === ":memory:" || isAbsolute(kiloDb)) return kiloDb;
    return join(data, kiloDb);
  }
  return join(data, KILO_DB_FILENAME);
}

/**
 * Caminho default do `kilo.db` na instância corrente do runtime. Mantido como
 * constante para compatibilidade; o valor é calculado uma vez no carregamento
 * (o env do runtime é estável durante a vida do processo).
 */
export const DEFAULT_DB_PATH = defaultDbPath();

/**
 * Resolve o caminho do `kilo.db` **a partir do runtime do Kilo**. O plugin roda
 * in-process, então a resolução é a própria regra do runtime (`defaultDbPath`),
 * aplicada ao `process.env` herdado — nunca `process.cwd()` nem um caminho
 * derivado de `Path.state`. Síncrona e sem I/O: não bloqueia o boot nem depende
 * de rede (o `await` de `client.path.get` no boot travava o `server()`).
 */
export function resolveRuntimeDbPath(env: RuntimeEnv = process.env): string {
  const dbPath = defaultDbPath(env);
  debug(`ingest: db do runtime resolvido em ${dbPath}`);
  return dbPath;
}

/** Um resultado cru do SQLite (coluna → valor). */
export type DbRow = Record<string, unknown>;

/** Porta mínima de leitura do SQLite (permite backend falso em teste). */
export interface SqliteBackend {
  query(sql: string, params: unknown[]): DbRow[];
  close(): void;
}

/** Rolê já normalizada que a ingestão consome. */
export interface IngestMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  /** Epoch ms (`message.time_created`). */
  time_created: number;
}

/** Cursor por identidade — par do último rolê lido (ADR-008). */
export interface SessionCursor {
  last_ts: number;
  last_id: string;
}

/**
 * Fatia de um turno, pronta para virar episódio (E4-S7a).
 *
 * `closed` e `more` **não** são independentes: só existem três combinações
 * (decisão 3 da spec) — `(true,false)` turno terminou, `(true,true)` fatia
 * intermediária de um turno grande (a próxima é continuação) e `(false,false)`
 * turno aberto (não enviar em `message.updated`). `closed=true` com
 * `more=true` só aparece quando o teto (mensagens ou bytes) fecha a fatia no
 * meio do turno.
 */
export interface TurnRead {
  /** Mensagens COM CONTEÚDO da fatia, na ordem do banco. */
  messages: IngestMessage[];
  /** `user` que abriu o turno (`null` em turno sem cabeçalho). */
  opener: IngestMessage | null;
  /** `true` = esta fatia é continuação (o abridor NÃO está em `messages`). */
  isContinuation: boolean;
  /** Cursor da última linha do turno ESCANEADA e consumível (inclui cauda sem conteúdo). */
  last: SessionCursor | null;
  /** Linhas escaneadas nesta passada (inclui sem conteúdo e a espiada de `more`). */
  rows: number;
  /** `true` = a fatia está fechada e pode ser enviada. */
  closed: boolean;
  /** `true` ⇒ o turno fechou e ainda há mais conteúdo dele (continuação). */
  more: boolean;
}

/** Limites de uma leitura de turno. */
export interface TurnLimits {
  /** Teto de mensagens COM CONTEÚDO na fatia. */
  maxMessages: number;
  /** Teto de BYTES do corpo (inclui o cabeçalho/abridor). */
  maxBytes: number;
  /** `true` = tratar o turno aberto como fechado (idade vencida/`drainAll`). */
  closedByAge: boolean;
}

/** Backend falso/injetável construído sobre uma função `query` (teste). */
export function fakeBackend(
  query: (sql: string, params: unknown[]) => DbRow[],
): SqliteBackend {
  return { query, close: () => {} };
}

/** `bun:sqlite` → porta única. `Database` exige `{ readonly }` (minúsculo). */
async function openBunBackend(dbPath: string): Promise<SqliteBackend | null> {
  try {
    const spec = "bun:sqlite";
    const mod = (await import(spec)) as {
      Database?: new (p: string, o?: unknown) => unknown;
      default?: { Database?: new (p: string, o?: unknown) => unknown };
    };
    const Database = mod.Database ?? mod.default?.Database ?? mod.default;
    if (typeof Database !== "function") return null;
    const db = new Database(dbPath, { readonly: true }) as {
      query: (sql: string) => { all: (...p: unknown[]) => DbRow[] };
      close: () => void;
    };
    return {
      query: (sql, params) => db.query(sql).all(...params),
      close: () => db.close(),
    };
  } catch {
    return null;
  }
}

/** `node:sqlite` → porta única. `DatabaseSync` exige `{ readOnly }` (camelCase). */
async function openNodeBackend(dbPath: string): Promise<SqliteBackend | null> {
  try {
    const spec = "node:sqlite";
    const mod = (await import(spec)) as {
      DatabaseSync?: new (p: string, o?: unknown) => unknown;
    };
    const Database = mod.DatabaseSync;
    if (typeof Database !== "function") return null;
    const db = new Database(dbPath, { readOnly: true }) as {
      prepare: (sql: string) => { all: (...p: unknown[]) => DbRow[] };
      close: () => void;
    };
    return {
      query: (sql, params) => db.prepare(sql).all(...params),
      close: () => db.close(),
    };
  } catch {
    return null;
  }
}

/**
 * Abre o banco em modo leitura (bun:sqlite → node:sqlite). Lança quando nenhum
 * backend funciona/abre — o chamador degrada (nunca silencioso, ADR-007).
 */
export async function openSqliteBackend(dbPath: string): Promise<SqliteBackend> {
  const bun = await openBunBackend(dbPath);
  if (bun) return bun;
  const node = await openNodeBackend(dbPath);
  if (node) return node;
  throw new Error(`nenhum backend SQLite disponível para ${dbPath}`);
}

/**
 * Provedor do backend com **abertura lazy e retentável**. Um `kilo.db` ainda
 * não criado no 1º evento (ou um `SQLITE_BUSY` transitório) não pode inutilizar
 * a ingestão até o próximo restart (defeito medido na revisão adversarial da
 * E4-S1): a falha **não** é cacheada — a próxima chamada tenta abrir de novo. O
 * handle é fechado por `close()`, que o `dispose` do plugin drena.
 */
export interface BackendProvider {
  get(): Promise<SqliteBackend>;
  close(): void;
}

/**
 * Fonte do caminho do `kilo.db`: uma string fixa **ou** um resolvedor lazy.
 *
 * O resolvedor é aceito por dois motivos: (a) desacopla a resolução do boot —
 * um resolver que consulte o runtime não trava o `server()` do plugin (deadlock
 * medido quando a resolução aguardava rede no boot); (b) permite resolver **sem
 * I/O** (`resolveRuntimeDbPath`, a regra do runtime aplicada ao env herdado) na
 * primeira abertura do backend, fora do caminho crítico. Aceita resolver
 * **síncrono ou assíncrono** (`string | Promise<string>`): a resolução in-process
 * é síncrona e não deve pagar o custo/risco de virar `Promise`.
 */
export type DbPathSource = string | (() => string | Promise<string>);

/** Provedor real (abre `dbPath` sob demanda); `open`/`onError` injetáveis. */
export function createBackendProvider(
  dbPath: DbPathSource,
  opts: {
    open?: (p: string) => Promise<SqliteBackend>;
    onError?: (err: unknown) => void;
  } = {},
): BackendProvider {
  const open = opts.open ?? openSqliteBackend;
  let current: SqliteBackend | null = null;
  let inflight: Promise<SqliteBackend> | null = null;
  return {
    get: async () => {
      if (current) return current;
      if (!inflight) {
        inflight = Promise.resolve()
          .then(() => (typeof dbPath === "function" ? dbPath() : dbPath))
          .then((resolved) => open(resolved))
          .then((b) => {
            current = b;
            return b;
          })
          .catch((err) => {
            // Não cacheia a falha: a próxima chamada tenta de novo.
            inflight = null;
            opts.onError?.(err);
            throw err;
          });
      }
      return inflight;
    },
    close: () => {
      const b = current;
      current = null;
      inflight = null;
      if (b) {
        try {
          b.close();
        } catch {
          // Fechar nunca pode derrubar o shutdown (NFR-03).
        }
      }
    },
  };
}

/** `true` quando o rolê é user/assistant (o gatilho não filtra, o leitor sim). */
function isIngestRole(role: unknown): role is "user" | "assistant" {
  return role === "user" || role === "assistant";
}

/**
 * Falha ao ler o banco (backend ocupado/WAL, arquivo travado). É **transitória**
 * por natureza: a leitura aborta e o cursor **não** avança, para o próximo
 * gatilho reler as mesmas mensagens. Distinta de "mensagem sem texto" (que
 * avança) — confundir as duas perde mensagens para sempre (defeito medido na
 * revisão adversarial da E4-S1).
 */
export class IngestReadError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, { cause });
    this.name = "IngestReadError";
  }
}

/**
 * Texto dos `part` de tipo `text` de uma mensagem. Lança quando a consulta dos
 * `part` falha (banco ocupado/WAL): o chamador NÃO pode tratar isso como "sem
 * texto" — senão o cursor avança e a mensagem é perdida para sempre (defeito
 * medido na revisão adversarial da E4-S1).
 */
function reconstructContent(
  backend: SqliteBackend,
  msgId: string,
  parsed: { role?: unknown; mode?: unknown; summary?: unknown },
): string {
  // Compactação: o antecessor devolve o marcador literal e **não** consulta os
  // `part` (vazios). `summary` é um booleano no banco real — não há resumo a
  // extrair. Mantido idêntico ao antecessor para não divergir do corpus dele.
  if (parsed.role === "assistant" && parsed.mode === "compaction") {
    return "[session compacted]";
  }
  // Sem `try/catch`: erro de leitura propaga como `IngestReadError` (abaixo),
  // distinguindo "sem texto" de "não consegui ler".
  const rows = backend.query("SELECT data FROM part WHERE message_id = ?", [msgId]);
  const texts: string[] = [];
  for (const r of rows) {
    const raw = r.data;
    if (typeof raw !== "string") continue;
    let p: unknown;
    try {
      p = JSON.parse(raw);
    } catch {
      continue;
    }
    // `JSON.parse` de `"null"`/`"123"`/`'"x"'` NÃO é um objeto: sem este guard,
    // `p.type` lançaria `TypeError`, que `readTurn` classificaria como falha
    // TRANSITÓRIA de leitura (`IngestReadError`) — o cursor nunca avançaria e a
    // linha reprocessaria para sempre (achado da revisão adversarial). Não-objeto
    // é linha de `part` corrompida: pula (é irrecuperável), não trava.
    if (p === null || typeof p !== "object") continue;
    const part = p as { type?: unknown; text?: unknown };
    if (part.type === "text" && typeof part.text === "string" && part.text.trim()) {
      texts.push(part.text.trim());
    }
  }
  if (texts.length > 0) return texts.join("\n");
  // Fallback do antecessor: mensagem de usuário pode trazer o texto nos diffs
  // (`summary.diffs`); no banco real `summary` é booleano, então o guard de array
  // segue valendo (defensivo, nunca dispara hoje).
  const summary = parsed.summary as { diffs?: unknown } | undefined;
  if (parsed.role === "user" && Array.isArray(summary?.diffs)) {
    return summary.diffs.filter((d): d is string => typeof d === "string").join("\n");
  }
  return "";
}

/** Tamanho da página interna de `readTurn` (spec S7a). */
const TURN_PAGE_SIZE = 256;

/** Query keyset da sessão após o cursor (sem `OFFSET`, ADR-008). */
const MESSAGE_AFTER_CURSOR_SQL =
  "SELECT id, time_created, data FROM message " +
  "WHERE session_id = ? " +
  "AND (time_created > ? OR (time_created = ? AND id > ?)) " +
  "ORDER BY time_created ASC, id ASC";

/** Lê uma página de `message`; falha vira `IngestReadError` (transitória). */
function readMessagePage(
  backend: SqliteBackend,
  sessionId: string,
  after: SessionCursor,
  limit: number,
): DbRow[] {
  try {
    return backend.query(`${MESSAGE_AFTER_CURSOR_SQL} LIMIT ?`, [
      sessionId,
      after.last_ts,
      after.last_ts,
      after.last_id,
      limit,
    ]);
  } catch (err) {
    // Leitura do banco falhou (ocupado/WAL): aborta SEM avançar o cursor — o
    // próximo gatilho relê o mesmo lote (nada é perdido nem enviado).
    throw new IngestReadError(`leitura de message falhou (${sessionId})`, err);
  }
}

/**
 * Leitor **lazy** de páginas com cursor keyset. Avança o cursor interno pelo
 * último `(time_created, id)` válido da página, então a próxima página continua
 * onde a anterior parou — nunca `OFFSET`.
 *
 * Linha sem `(time_created, id)` válido **não** pode avançar o keyset. Se a
 * página cheia termina nessas linhas, elas reaparecem na página seguinte com a
 * mesma chave; por isso o leitor conta a cauda inválida já entregue
 * (`skipPrefix`) e a descarta na releitura. Uma página inteira sem nenhuma
 * chave válida não pode progredir: o leitor **para** (`stalled`) em vez de
 * girar sobre a mesma página para sempre.
 */
function makeMessageReader(
  backend: SqliteBackend,
  sessionId: string,
  cursor: SessionCursor,
): { next: () => DbRow | null; stalled: () => boolean } {
  let after: SessionCursor = cursor;
  let buffer: DbRow[] = [];
  let index = 0;
  let skipPrefix = 0;
  let fetched = false;
  let pageFull = false;
  let stalled = false;
  return {
    stalled: () => stalled,
    next: () => {
      for (;;) {
        if (skipPrefix > 0) {
          // Cauda inválida já entregue: descarta a repetição do prefixo.
          const drop = Math.min(skipPrefix, buffer.length - index);
          index += drop;
          skipPrefix -= drop;
          if (index < buffer.length) return buffer[index++]!;
        } else if (index < buffer.length) {
          return buffer[index++]!;
        }
        if (fetched && !pageFull) return null;
        buffer = readMessagePage(backend, sessionId, after, TURN_PAGE_SIZE);
        index = 0;
        fetched = true;
        pageFull = buffer.length === TURN_PAGE_SIZE;
        if (buffer.length === 0) return null;
        // Último índice com chave válida; a cauda depois dele não avança.
        let lastValid = -1;
        for (let i = 0; i < buffer.length; i++) {
          const id = typeof buffer[i]!.id === "string" ? buffer[i]!.id : "";
          if (id && coerceEpoch(buffer[i]!.time_created) !== null) lastValid = i;
        }
        if (lastValid < 0) {
          // Nenhuma chave para avançar: a mesma página voltaria idêntica.
          stalled = true;
          buffer = [];
          index = 0;
          pageFull = false;
          return null;
        }
        const tail = buffer[lastValid]!;
        after = {
          last_ts: coerceEpoch(tail.time_created)!,
          last_id: String(tail.id),
        };
        // A próxima página repete as linhas após `lastValid`.
        skipPrefix = buffer.length - 1 - lastValid;
      }
    },
  };
}

/** Linha decodificada de `message` (só o que a leitura de turno precisa). */
interface DecodedRow {
  cursor: SessionCursor;
  role: "user" | "assistant";
  /** Texto reconstruído; `""` = sem conteúdo (não conta como mensagem). */
  content: string;
}

/**
 * Decodifica uma linha crua. Linhas inválidas/veneno são **consumíveis** mas
 * não viram mensagem: devolve `{ cursor }` sem `role` (o chamador avança o
 * cursor e segue). Falha de leitura de `part` lança — nunca vira "sem texto".
 */
function decodeMessageRow(
  backend: SqliteBackend,
  row: DbRow,
  onPoison?: (msgId: string) => void,
): DecodedRow | null {
  const id = typeof row.id === "string" ? row.id : "";
  const ts = coerceEpoch(row.time_created);
  if (!id || ts === null) return null;
  const cursor: SessionCursor = { last_ts: ts, last_id: id };
  const raw = row.data;
  if (typeof raw !== "string") return { cursor, role: "assistant", content: "" };
  let rawParsed: unknown;
  try {
    rawParsed = JSON.parse(raw);
  } catch {
    // Linha "veneno": irrecuperável reprocessando, então o cursor avança — mas
    // é registrado, nunca silencioso.
    onPoison?.(id);
    return { cursor, role: "assistant", content: "" };
  }
  if (rawParsed === null || typeof rawParsed !== "object" || Array.isArray(rawParsed)) {
    onPoison?.(id);
    return { cursor, role: "assistant", content: "" };
  }
  const parsed = rawParsed as { role?: unknown; mode?: unknown; summary?: unknown };
  if (!isIngestRole(parsed.role)) {
    // `role` fora de user/assistant: consumível, sem conteúdo.
    return { cursor, role: "assistant", content: "" };
  }
  let content: string;
  try {
    content = reconstructContent(backend, id, parsed);
  } catch (err) {
    throw new IngestReadError(`leitura de part falhou (${msgIdSafe(id)})`, err);
  }
  return { cursor, role: parsed.role, content };
}

/** Bytes UTF-8 de uma linha renderizada do corpo (`role: content`). */
function renderedLineBytes(m: IngestMessage): number {
  return Buffer.byteLength(`${m.role}: ${m.content}`, "utf8");
}

/**
 * Bytes do corpo que a fatia produziria. Espelha `renderBody`: separador
 * `\n\n` entre linhas e, na continuação, o abridor no topo (decisão 5).
 */
function sliceBodyBytes(
  messages: IngestMessage[],
  opener: IngestMessage | null,
  includeOpener: boolean,
): number {
  const lines: IngestMessage[] = includeOpener && opener ? [opener, ...messages] : messages;
  if (lines.length === 0) return 0;
  let total = 0;
  for (let i = 0; i < lines.length; i++) {
    if (i > 0) total += 2; // "\n\n"
    total += renderedLineBytes(lines[i]!);
  }
  return total;
}

/**
 * Busca **para trás** o último `user` **com conteúdo** com
 * `(time_created, id) <= cursor` — o abridor do turno corrente. É o que dá
 * `opener` às fatias de continuação e o que a migração usa para recuar o
 * cursor (decisão 11). Nunca lança por linha veneno: só `IngestReadError` na
 * falha de leitura.
 */
export function findTurnOpener(
  backend: SqliteBackend,
  sessionId: string,
  cursor: SessionCursor,
  onPoison?: (msgId: string) => void,
): IngestMessage | null {
  const sql =
    "SELECT id, time_created, data FROM message " +
    "WHERE session_id = ? " +
    "AND (time_created < ? OR (time_created = ? AND id <= ?)) " +
    "ORDER BY time_created DESC, id DESC LIMIT ?";
  // Chave inicial = cursor. Cada página só pode **recuar** a chave; se uma
  // página cheia não recuar nada, a mesma página voltaria para sempre.
  let after: SessionCursor = cursor;
  for (;;) {
    let rows: DbRow[];
    try {
      rows = backend.query(sql, [
        sessionId,
        after.last_ts,
        after.last_ts,
        after.last_id,
        TURN_PAGE_SIZE,
      ]);
    } catch (err) {
      throw new IngestReadError(`leitura de message falhou (${sessionId})`, err);
    }
    if (rows.length === 0) return null;
    let advanced = false;
    for (const row of rows) {
      const id = typeof row.id === "string" ? row.id : "";
      const ts = coerceEpoch(row.time_created);
      if (!id || ts === null) continue;
      const decoded = decodeMessageRow(backend, row, onPoison);
      if (decoded && decoded.role === "user" && decoded.content !== "") {
        return {
          id,
          role: "user",
          content: decoded.content,
          time_created: ts,
        };
      }
      if (ts < after.last_ts || (ts === after.last_ts && id < after.last_id)) {
        after = { last_ts: ts, last_id: id };
        advanced = true;
      }
    }
    // Página cheia sem retroceder a chave: parar evita repetir a mesma página.
    if (rows.length < TURN_PAGE_SIZE || !advanced) return null;
  }
}

/**
 * Cursor imediatamente **anterior** à linha `message` dada (ordem
 * `(time_created, id)`), ou `{0,""}` quando não há linha antes — é o recuo
 * deliberado da migração (decisão 11).
 *
 * Usa a query reversa, não aritmética de `time_created - 1`: ids são texto e
 * subtrair 1 do ts releria linhas de outro turno quando há empates no mesmo
 * milissegundo. Linhas anteriores sem `(time_created, id)` válido são **puladas**
 * (nunca colapsam para `{0,""}`): o recuo para a linha mais próxima utilizável,
 * como fazem `findTurnOpener` e `makeMessageReader`.
 */
export function cursorBefore(
  backend: SqliteBackend,
  sessionId: string,
  message: IngestMessage,
): SessionCursor {
  const sql =
    "SELECT id, time_created, data FROM message " +
    "WHERE session_id = ? " +
    "AND (time_created < ? OR (time_created = ? AND id < ?)) " +
    "ORDER BY time_created DESC, id DESC LIMIT ?";
  let aTs = message.time_created;
  let aId = message.id;
  for (;;) {
    let rows: DbRow[];
    try {
      rows = backend.query(sql, [sessionId, aTs, aTs, aId, TURN_PAGE_SIZE]);
    } catch (err) {
      throw new IngestReadError(`leitura de message falhou (${sessionId})`, err);
    }
    if (rows.length === 0) return { last_ts: 0, last_id: "" };
    let advanced = false;
    for (const row of rows) {
      const id = typeof row.id === "string" ? row.id : "";
      const ts = coerceEpoch(row.time_created);
      if (id && ts !== null) return { last_ts: ts, last_id: id };
      // Sem chave válida: não pode ser o cursor. Se a linha ainda tiver ts,
      // usa-o só para continuar a varredura para trás.
      if (ts !== null && (ts < aTs || (ts === aTs && id < aId))) {
        aTs = ts;
        aId = id;
        advanced = true;
      }
    }
    // Página cheia sem retroceder: parar (nunca girar sobre a mesma página).
    if (rows.length < TURN_PAGE_SIZE || !advanced) return { last_ts: 0, last_id: "" };
  }
}

/**
 * Lê **um turno** (ou a próxima fatia dele) após o cursor (E4-S7a).
 *
 * Unidade de parada: fronteira de turno (próximo `user` **com conteúdo**), teto
 * de mensagens com conteúdo, teto de bytes do corpo, `closedByAge` ou fim da
 * sessão. Pagina internamente porque o tamanho do turno não é conhecido a
 * priori.
 *
 * Disciplina do cursor (decisão 6): `last` é a última linha **escaneada e
 * consumível** do turno — inclui a cauda sem conteúdo (tool/reasoning), exclui
 * a `user` de fronteira e tudo depois dela. A espiada feita para decidir `more`
 * **não** é consumida, mas conta em `rows`.
 */
export function readTurn(
  backend: SqliteBackend,
  sessionId: string,
  cursor: SessionCursor,
  limits: TurnLimits,
  onPoison?: (msgId: string) => void,
): TurnRead {
  const maxMessages = limits.maxMessages > 0 ? limits.maxMessages : Number.POSITIVE_INFINITY;
  const maxBytes = limits.maxBytes > 0 ? limits.maxBytes : Number.POSITIVE_INFINITY;
  const reader = makeMessageReader(backend, sessionId, cursor);
  const messages: IngestMessage[] = [];
  // O abridor é resolvido na primeira mensagem de conteúdo: se ela é `user`, o
  // turno começa aqui; se é `assistant`, o cursor está no meio de um turno e o
  // abridor vem do lookup reverso (decisão 11).
  let opener: IngestMessage | null = null;
  let openerResolved = false;
  let last: SessionCursor | null = null;
  let rows = 0;
  let closed = false;
  let more = false;

  /** Resolve o abridor na 1ª mensagem de conteúdo da fatia. */
  const resolveOpener = (first: IngestMessage): void => {
    if (openerResolved) return;
    openerResolved = true;
    opener =
      first.role === "user"
        ? first
        : findTurnOpener(backend, sessionId, cursor, onPoison);
  };

  /** `true` quando o abridor desta fatia não está entre as `messages`. */
  const openerOutside = (): boolean =>
    opener !== null && (messages.length === 0 || messages[0]!.id !== opener.id);

  for (;;) {
    const row = reader.next();
    if (row === null) {
      // Fim da sessão. Um turno no fim segue **aberto** (pode receber mais
      // mensagens), com duas exceções: a fatia já bateu o teto de mensagens
      // (`(true,false)` = "teto na última fatia") e a fatia é continuação (o
      // turno já foi partido; este é o resto dele).
      if (messages.length > 0 && (messages.length >= maxMessages || openerOutside())) {
        closed = true;
      }
      break;
    }
    rows += 1;
    const decoded = decodeMessageRow(backend, row, onPoison);
    if (!decoded) continue; // linha sem id/ts válido: não é consumível
    if (decoded.content === "") {
      last = decoded.cursor; // cauda sem conteúdo: consumível
      continue;
    }
    // Fronteira: `user` com conteúdo depois de o turno já ter conteúdo. Não
    // consome — a âncora do próximo turno precisa sobreviver (decisão 6).
    if (decoded.role === "user" && messages.length > 0) {
      closed = true;
      break;
    }
    const firstOfSlice = messages.length === 0;
    if (firstOfSlice) {
      resolveOpener({
        id: decoded.cursor.last_id,
        role: decoded.role,
        content: decoded.content,
        time_created: decoded.cursor.last_ts,
      });
    }
    // Teto de mensagens: a mensagem entra inteira ou vai inteira para a fatia
    // seguinte (decisão 4) — nunca é picada. O `user` de fronteira já foi
    // tratado acima, então esta mensagem é conteúdo que continua o turno.
    if (messages.length >= maxMessages) {
      more = true;
      closed = true;
      break;
    }
    const message: IngestMessage = {
      id: decoded.cursor.last_id,
      role: decoded.role,
      content: decoded.content,
      time_created: decoded.cursor.last_ts,
    };
    // Teto de bytes: o cabeçalho conta no orçamento. Uma fatia vazia aceita a
    // mensagem mesmo acima do teto (1 mensagem sozinha é caso legítimo).
    if (
      messages.length > 0 &&
      sliceBodyBytes([...messages, message], opener, openerOutside()) > maxBytes
    ) {
      more = true;
      closed = true;
      break;
    }
    messages.push(message);
    last = decoded.cursor;
  }

  if (!closed && limits.closedByAge) closed = true;
  // Leitor parado (`stalled`): a página inteira não tem `(time_created, id)`
  // válido, então não há como avançar nem o que consumir. Fechar a fatia evita
  // devolver `closed=false` com `last=null` (decisão 6, parte 2: nunca "avança
  // zero" com o turno aberto) — o chamador vê `cursorAdvanced=false` e para.
  if (!closed && (reader.stalled() || (rows > 0 && last === null))) closed = true;
  // `more` só existe com `closed` (tabela de decisão 3); por construção o par
  // proibido `closed=false, more=true` é impossível.
  return {
    messages,
    opener,
    isContinuation: messages.length > 0 && openerOutside(),
    last,
    rows,
    closed,
    more,
  };
}

/**
 * `true` quando **não há nenhuma linha** após o cursor (fim da sessão). É a
 * condição de terminação do dreno — `rows` é métrica, não parada (decisão 12).
 */
export function isExhausted(
  backend: SqliteBackend,
  sessionId: string,
  cursor: SessionCursor,
): boolean {
  const rows = readMessagePage(backend, sessionId, cursor, 1);
  return rows.length === 0;
}

/** ID para mensagem de erro (o próprio id já é string; guarda contra vazio). */
function msgIdSafe(id: string): string {
  return id || "?";
}

/**
 * Escopo de uma sessão no `kilo.db` — de ONDE ela vem (para a guarda de
 * workspace do CLI `--ingest`). É o mesmo vínculo que o
 * `kilo session list` usa para filtrar por projeto: `session.project_id` ⇒
 * `project.worktree` (+ `session.directory`/worktrees secundárias de
 * `project_directory` como âncoras).
 */
export interface SessionScope {
  /** `true` quando a sessão existe no banco. */
  found: boolean;
  /** `project.worktree` do projeto dono (vazio quando ausente). */
  projectWorktree: string;
  /** `session.directory` (a sessão corrente do prompt). */
  sessionDirectory: string;
  /** Diretórios secundários do projeto (`project_directory`, git worktrees). */
  extraDirectories: string[];
  /**
   * `session.time_created` (ordenação da seleção de alvos, E4-S6 §11). `0`
   * quando ausente — a mesma coerção (`coerceEpoch`) da listagem, para que o
   * caminho de ids e o de `--all`/`recent` ordenem igual.
   */
  timeCreated: number;
}

/**
 * Localiza o escopo de `sessionId` no banco. Devolve `found: false` quando a
 * sessão não existe (ou o banco não pôde ser lido) — o chamador trata como
 * recusa (fail-closed), nunca como "pertence". **Nunca lança.**
 */
export function lookupSessionScope(
  backend: SqliteBackend,
  sessionId: string,
): SessionScope {
  const none: SessionScope = {
    found: false,
    projectWorktree: "",
    sessionDirectory: "",
    extraDirectories: [],
    timeCreated: 0,
  };
  if (!sessionId) return none;
  try {
    const rows = backend.query(
      "SELECT s.project_id AS project_id, s.directory AS directory, " +
        "s.time_created AS time_created, p.worktree AS worktree FROM session s " +
        "LEFT JOIN project p ON p.id = s.project_id WHERE s.id = ? LIMIT 1",
      [sessionId],
    );
    const row = rows[0];
    if (!row) return none;
    const projectId = typeof row.project_id === "string" ? row.project_id : "";
    const directory = typeof row.directory === "string" ? row.directory : "";
    const worktree = typeof row.worktree === "string" ? row.worktree : "";
    let extra: string[] = [];
    if (projectId) {
      try {
        const dirs = backend.query(
          "SELECT directory FROM project_directory WHERE project_id = ?",
          [projectId],
        );
        for (const d of dirs) {
          if (typeof d.directory === "string" && d.directory) extra.push(d.directory);
        }
      } catch {
        // Diretórios secundários são âncora auxiliar: sem eles a guarda segue
        // com `worktree` + `directory` (fail-open parcial NUNCA — a recusa
        // continua possível; só a aceitação fica mais estrita).
      }
    }
    return {
      found: true,
      projectWorktree: worktree,
      sessionDirectory: directory,
      extraDirectories: extra,
      timeCreated: coerceEpoch(row.time_created) ?? 0,
    };
  } catch {
    return none;
  }
}

/**
 * `true` quando a sessão pertence ao workspace de `workspaceDir` — i.e., algum
 * dos vínculos (`project.worktree`, `session.directory`, worktrees
 * secundárias) está **dentro** de `workspaceDir`. Comparação por caminho
 * resolvido (sem `..` nem prefixo ingênuo: `/a/foo` não casa `/a/foobar`).
 * Sessão inexistente/banco ilegível ⇒ `false` (fail-closed).
 */
export function sessionBelongsToWorkspace(
  backend: SqliteBackend,
  sessionId: string,
  workspaceDir: string,
): boolean {
  const scope = lookupSessionScope(backend, sessionId);
  return scope.found && scopeBelongsToWorkspace(scope, workspaceDir);
}

/**
 * Decisão de pertencimento **pura** sobre um escopo já lido (E4-S6 §12): pula
 * candidatos vazios e usa `resolve` + `isPathInside` (mesma regra de antes —
 * a assinatura pública de `sessionBelongsToWorkspace` não muda). Escopo
 * `found` sem **nenhuma** âncora não-vazia (caso órfão) ⇒ `false`.
 */
export function scopeBelongsToWorkspace(
  scope: SessionScope,
  workspaceDir: string,
): boolean {
  const root = resolve(workspaceDir);
  const candidates = [
    scope.projectWorktree,
    scope.sessionDirectory,
    ...scope.extraDirectories,
  ];
  for (const c of candidates) {
    // Âncora vazia OU só de espaço não é âncora (o `kilo.db` grava caminho
    // absoluto ou `""`; um branco não pode resolver para o cwd).
    if (!c.trim()) continue;
    if (isPathInside(root, c)) return true;
  }
  return false;
}

/** `true` quando `child` está contido em `parent` (ou é o próprio). */
function isPathInside(parent: string, child: string): boolean {
  const resolved = resolve(child);
  if (resolved === parent) return true;
  // `parent === "/"` ⇒ o prefixo é `"/"`, não `"//"` (a raiz contém tudo).
  const prefix = parent.endsWith("/") ? parent : `${parent}/`;
  return resolved.startsWith(prefix);
}

/** Entrada da listagem de sessões do workspace (para o CLI `--ingest --all`). */
export interface WorkspaceSession {
  /** `session.id` (o `session_id` do Kilo). */
  id: string;
  /** `session.time_created` (ordenação; `0` quando ausente). */
  timeCreated: number;
}

/**
 * Comparador **único** de ordenação de sessões (E4-S6 §4): `time_created ASC`,
 * desempate `id ASC`, e **`0` no empate total** (`time_created` e `id` iguais).
 * É o único ponto de ordenação — `listWorkspaceSessions` e a resolução de ids
 * (`targets.ts`) o compartilham, para que nenhum seletor ordene diferente.
 */
export function compareSessionsOldestFirst(
  a: WorkspaceSession,
  b: WorkspaceSession,
): number {
  const diff = a.timeCreated - b.timeCreated;
  // `NaN`/`Infinity` nunca escapam de `coerceEpoch` (⇒ `0`), mas um chamador
  // direto não pode produzir um retorno inválido de comparador: cai no `id`.
  if (Number.isFinite(diff) && diff !== 0) return diff < 0 ? -1 : 1;
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}

/**
 * Lista os ids das sessões **do workspace** (`workspaceDir`), da **mais antiga
 * para a mais nova** (`time_created ASC`, desempate por `id`). O filtro espelha
 * a guarda (`sessionBelongsToWorkspace`): `project.worktree`,
 * `session.directory` e worktrees secundárias (`project_directory`) **dentro**
 * de `workspaceDir` — sessões de OUTROS workspaces nunca entram. Comparação por
 * caminho resolvido, com fronteira de diretório (`/ws/%` + igualdade exata —
 * `/ws-evil` nunca casa `/ws`). **Nunca lança** (erro ⇒ `[]`).
 */
export function listWorkspaceSessions(
  backend: SqliteBackend,
  workspaceDir: string,
): WorkspaceSession[] {
  try {
    const root = resolve(workspaceDir);
    const likeRoot = `${escapeLike(root)}/%`;
    // Pré-filtro em SQL (candidatas) + verificação exata em JS (abaixo): o
    // LIKE usa fronteira `/` e `ESCAPE`, mas a decisão final é `isPathInside`
    // (resolve `..`, sem prefixo ingênuo) — defesa em profundidade.
    const rows = backend.query(
      "SELECT s.id AS id, s.time_created AS time_created, s.directory AS directory, " +
        "s.project_id AS project_id, p.worktree AS worktree FROM session s " +
        "LEFT JOIN project p ON p.id = s.project_id " +
        "WHERE s.directory = ? OR s.directory LIKE ? ESCAPE '\\' " +
        "OR p.worktree = ? OR p.worktree LIKE ? ESCAPE '\\' " +
        "OR EXISTS (SELECT 1 FROM project_directory d WHERE d.project_id = s.project_id " +
        "AND (d.directory = ? OR d.directory LIKE ? ESCAPE '\\'))",
      [root, likeRoot, root, likeRoot, root, likeRoot],
    );
    // Worktrees secundárias candidatas por projeto (uma query só, sem N+1): a
    // sessão ancora pelo projeto mesmo com `directory` fora. O LIKE acima é só
    // **pré-filtro conservador** (§12) — a decisão final continua sendo o
    // `isPathInside` em JS, aplicado aqui aos diretórios retornados.
    const inWsProjects = new Set<string>();
    try {
      const dirs = backend.query(
        "SELECT project_id, directory FROM project_directory " +
          "WHERE directory = ? OR directory LIKE ? ESCAPE '\\'",
        [root, likeRoot],
      );
      for (const d of dirs) {
        if (
          typeof d.project_id === "string" &&
          d.project_id &&
          typeof d.directory === "string" &&
          d.directory &&
          isPathInside(root, d.directory)
        ) {
          inWsProjects.add(d.project_id);
        }
      }
    } catch {
      // Sem as secundárias a listagem segue com `worktree` + `directory`
      // (mais estrita, nunca mais frouxa).
    }
    const out: WorkspaceSession[] = [];
    for (const r of rows) {
      if (typeof r.id !== "string" || !r.id) continue;
      const directory = typeof r.directory === "string" ? r.directory : "";
      const worktree = typeof r.worktree === "string" ? r.worktree : "";
      const projectId = typeof r.project_id === "string" ? r.project_id : "";
      const belongs =
        (directory !== "" && isPathInside(root, directory)) ||
        (worktree !== "" && isPathInside(root, worktree)) ||
        (projectId !== "" && inWsProjects.has(projectId));
      if (!belongs) continue;
      out.push({ id: r.id, timeCreated: coerceEpoch(r.time_created) ?? 0 });
    }
    // Mais antiga primeiro (desempate por id — ordem total, determinística).
    return out.sort(compareSessionsOldestFirst);
  } catch {
    return [];
  }
}

/** Escapa `%`, `_` e `\` para uso em `LIKE ... ESCAPE '\\'`. */
function escapeLike(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

/**
 * Converte `time_created` num epoch ms finito, ou `null` quando não há número
 * confiável. Recusa explicitamente `null`/`undefined`/booleano/string vazia
 * (cujo `Number(...)` é `0`, não um epoch real) — sem isso um valor ausente
 * viraria epoch 0 e corromperia `reference_time` e a ordenação do cursor.
 */
export function coerceEpoch(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** Leitor de arquivo injetável (mantido para testes/uso futuro). */
export type ReadFileLike = (path: string) => string;

/** Leitor default (utf-8). Exportado para reuso simétrico entre os módulos. */
export function defaultReadFile(path: string): string {
  return readFileSync(path, "utf-8") as string;
}
