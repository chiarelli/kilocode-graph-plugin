/**
 * E4-S1 — ingestão assíncrona: `db.ts`, `batch.ts`, `state.ts`, `routine.ts`,
 * `hooks/ingest.ts` e `client.ingest`. Sem banco nem rede reais: o backend
 * SQLite e o client são injetados; o estado usa um diretório temporário.
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  AuthError,
  InfraError,
  MemtierClient,
  MemtierHttpError,
  type FetchLike,
} from "../src/client.ts";
import {
  buildBatch,
  batchHash,
  latestReferenceTime,
  MAX_BODY_BYTES,
  MAX_SLICE_BYTES,
  renderBody,
  renderBodyWithinLimit,
  utf8Bytes,
} from "../src/ingest/batch.ts";
import {
  createBackendProvider,
  cursorBefore,
  DEFAULT_DB_PATH,
  defaultDbPath,
  fakeBackend,
  isExhausted,
  IngestReadError,
  listWorkspaceSessions,
  lookupSessionScope,
  readTurn,
  resolveRuntimeDbPath,
  scopeBelongsToWorkspace,
  sessionBelongsToWorkspace,
  type DbRow,
  type IngestMessage,
  type SqliteBackend,
} from "../src/ingest/db.ts";
import { ingestOnce, runIngest, type IngestRuntime } from "../src/ingest/routine.ts";
import {
  emptyState,
  hasSentBatch,
  INGEST_STATE_REL_PATH,
  loadState,
  markBatchAccepted,
  markBatchSent,
  saveState,
} from "../src/ingest/state.ts";
import { ingestHook, sessionIdFromEvent } from "../src/hooks/ingest.ts";
import { __setLogSink } from "../src/logger.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Linha crua de `message` (o `data` é o JSON do Kilo com o `role`). */
interface FakeMsg {
  id: string;
  session_id: string;
  time_created: number;
  role: "user" | "assistant";
  texts?: string[];
  mode?: string;
}

/**
 * Backend fake realista: honra o cursor `(time_created, id)` na query de
 * `message` e devolve os `part` por `message_id`. Assim o teste exercita o
 * caminho real de `readTurn`, não um stub ingênuo.
 */
function makeBackend(msgs: FakeMsg[]): SqliteBackend {
  return fakeBackend((sql: string, params: unknown[]): DbRow[] => {
    if (sql.includes("FROM message")) {
      const [sid, ts, ts2, id, limit] = params as [string, number, number, string, number];
      // Consultas reversas: `findTurnOpener` usa `id <= ?` (inclusivo no
      // cursor); `cursorBefore` usa `id < ?` e `LIMIT 1` (a linha ANTERIOR).
      if (sql.includes("time_created < ?")) {
        const inclusive = sql.includes("id <= ?");
        return msgs
          .filter(
            (m) =>
              m.session_id === sid &&
              (m.time_created < ts ||
                (m.time_created === ts2 && (inclusive ? m.id <= id : m.id < id))),
          )
          .sort((a, b) => b.time_created - a.time_created || (a.id < b.id ? 1 : -1))
          .slice(0, limit)
          .map((m) => ({
            id: m.id,
            time_created: m.time_created,
            data: JSON.stringify({ role: m.role, mode: m.mode }),
          }));
      }
      return msgs
        .filter(
          (m) =>
            m.session_id === sid &&
            (m.time_created > ts ||
              (m.time_created === ts2 && m.id > id)),
        )
        .sort((a, b) => a.time_created - b.time_created || (a.id < b.id ? -1 : 1))
        .slice(0, limit)
        .map((m) => ({
          id: m.id,
          time_created: m.time_created,
          data: JSON.stringify({ role: m.role, mode: m.mode }),
        }));
    }
    if (sql.includes("FROM part")) {
      const mid = params[0] as string;
      const m = msgs.find((x) => x.id === mid);
      return (m?.texts ?? []).map((t) => ({
        data: JSON.stringify({ type: "text", text: t }),
      }));
    }
    return [];
  });
}

/**
 * Descritor de turno (E4-S7e). A fixture 1:1 antiga criava um mundo que não
 * existe (o corpus real é ~8,6:1 e o turno p50 tem 4 mensagens de conteúdo);
 * `genTurns` descreve turnos reais: abridor, réplicas de assistant, linhas sem
 * conteúdo e `user` silencioso.
 */
interface TurnSpec {
  /** Texto (ou tamanho) do `user` abridor. `null` = turno sem abridor. */
  opener: { text?: string; bytes?: number } | null;
  /** Réplicas de `assistant` no turno, com texto de `bytes` cada. */
  assistants?: { count: number; bytes?: number }[];
  /** Linhas sem conteúdo (tool/reasoning) nas posições declaradas. */
  nonContent?: { count: number; role?: "assistant" | "user"; mode?: string }[];
  /** `user` sem texto (não abre turno). */
  silentUser?: boolean;
}

/**
 * Texto de exatamente `bytes` bytes UTF-8 (ASCII ⇒ 1 byte por char), com um
 * prefixo único `#n ` — o corpus real tem mensagens distintas; texto repetido
 * colidiria no hash de conteúdo (o que a S7b corrige).
 */
function textOfBytes(bytes: number, seed = 0): string {
  const prefix = `#${seed} `;
  const pad = Math.max(0, bytes - prefix.length);
  return `${prefix}${"x".repeat(pad)}`.slice(0, Math.max(bytes, prefix.length));
}

/** Uma linha de turno realista: `opener` `user` + N-1 assistants de conteúdo. */
function singleTurn(count: number, startTs = 1000): FakeMsg[] {
  return genTurns([{ opener: { text: "pedido" }, assistants: [{ count: count - 1 }] }], startTs).rows;
}

/**
 * Gera as linhas de `message` a partir de descritores de turno **e** a
 * expectativa calculada (nº de turnos e de episódios com o cap default 60),
 * para o teste comparar contra o resultado sem repetir a lógica de split.
 */
function genTurns(specs: TurnSpec[], startTs = 1000): {
  rows: FakeMsg[];
  expected: { turns: number; episodes: number; contentMsgs: number };
} {
  const rows: FakeMsg[] = [];
  let ts = startTs;
  let turns = 0;
  let episodes = 0;
  let contentMsgs = 0;
  const push = (role: "user" | "assistant", texts: string[], mode?: string): void => {
    rows.push({
      id: `msg_${String(rows.length).padStart(3, "0")}`,
      session_id: "ses_a",
      time_created: ts++,
      role,
      texts,
      mode,
    });
  };
  const CAP_MESSAGES = 60;
  for (const spec of specs) {
    let content = 0;
    if (spec.opener) {
      push("user", [spec.opener.text ?? textOfBytes(spec.opener.bytes ?? 8, rows.length)]);
      content++;
      turns += 1;
    } else {
      turns += 1; // turno sem cabeçalho (sessão começa com assistant)
    }
    if (spec.silentUser) push("user", []);
    for (const a of spec.assistants ?? []) {
      for (let i = 0; i < a.count; i++) {
        push("assistant", [textOfBytes(a.bytes ?? 8, rows.length)]);
        content++;
      }
    }
    for (const n of spec.nonContent ?? []) {
      for (let i = 0; i < n.count; i++) push(n.role ?? "assistant", [], n.mode);
    }
    contentMsgs += content;
    episodes += Math.max(1, Math.ceil(content / CAP_MESSAGES));
  }
  return { rows, expected: { turns, episodes, contentMsgs } };
}

function tmpState(): { dir: string; statePath: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "graph-ingest-"));
  return {
    dir,
    statePath: join(dir, INGEST_STATE_REL_PATH),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** Client stub que registra as chamadas de `ingest`. */
function stubClient(
  impl: (
    body: string,
    rt?: string,
    saga?: string,
  ) => Promise<{ job_id?: string; status?: string }>,
) {
  const calls: Array<{ body: string; referenceTime?: string; saga?: string }> = [];
  return {
    calls,
    client: {
      ingest: async (body: string, referenceTime?: string, saga?: string) => {
        calls.push({ body, referenceTime, saga });
        return impl(body, referenceTime, saga);
      },
    },
  };
}

function rt(
  statePath: string,
  client: IngestRuntime["client"],
  over: Partial<IngestRuntime["cfg"]> = {},
): IngestRuntime {
  return {
    cfg: { enabled: true, batch_size: 20, max_hashes: 5000, ...over },
    statePath,
    client,
    lock: new Set<string>(),
  };
}

// ---------------------------------------------------------------------------
// batch.ts
// ---------------------------------------------------------------------------

function msg(id: string, role: "user" | "assistant", content: string, ts = 1): IngestMessage {
  return { id, role, content, time_created: ts };
}

test("s7b_hash_deterministic: mesmo lote/sessão ⇒ mesmo hash; conteúdo/role/id muda ⇒ muda", () => {
  const a = [msg("1", "user", "oi"), msg("2", "assistant", "olá")];
  const b = [msg("1", "user", "oi"), msg("2", "assistant", "olá")];
  assert.equal(batchHash(a, "ses_a"), batchHash(b, "ses_a"));
  assert.notEqual(batchHash(a, "ses_a"), batchHash([msg("1", "user", "oi")], "ses_a"));
  assert.notEqual(
    batchHash([msg("1", "user", "x")], "ses_a"),
    batchHash([msg("1", "assistant", "x")], "ses_a"),
  );
  // Estável entre chamadas (sem aleatoriedade).
  assert.equal(batchHash(a, "ses_a"), batchHash(a, "ses_a"));
});

test("s7b_hash_ids_matter: mesmo conteúdo em ids diferentes ⇒ hashes diferentes", () => {
  const one = [msg("1", "user", "OK"), msg("2", "assistant", "OK")];
  const two = [msg("11", "user", "OK"), msg("12", "assistant", "OK")];
  assert.notEqual(batchHash(one, "ses_a"), batchHash(two, "ses_a"));
});

test("s7b_hash_no_collision_across_sessions: mesmo conteúdo em sessões distintas não colide", () => {
  const lote = [msg("1", "user", "Responda APENAS: OK")];
  assert.notEqual(batchHash(lote, "ses_a"), batchHash(lote, "ses_b"));
});

test("s7b_hash_same_content_diff_ids: 4 lotes do mesmo texto com ids distintos ⇒ 4 hashes", () => {
  const hashes = new Set<string>();
  for (let i = 0; i < 4; i++) {
    hashes.add(
      batchHash(
        [msg(`u${i}`, "user", "diga OK"), msg(`a${i}`, "assistant", "OK")],
        "ses_a",
      ),
    );
  }
  assert.equal(hashes.size, 4);
});

test("s7b_hash_cross_session: o caso real (16 de 19 grupos são cross-session)", () => {
  // "Pode commitar" em duas sessões, mesmos roles/conteúdo, ids diferentes.
  const a = [msg("a1", "user", "Pode commitar"), msg("a2", "assistant", "Sim")];
  const b = [msg("b1", "user", "Pode commitar"), msg("b2", "assistant", "Sim")];
  assert.notEqual(batchHash(a, "ses_1"), batchHash(b, "ses_2"));
});

test("batch_render_body: cada mensagem vira `role: content` separado por linha em branco", () => {
  const body = renderBody([msg("1", "user", "oi"), msg("2", "assistant", "olá")]);
  assert.equal(body, "user: oi\n\nassistant: olá");
});

test("batch_reference_time: é a mensagem MAIS ATUAL (não a mais antiga)", () => {
  const batch = buildBatch(
    [msg("1", "user", "a", 1000), msg("2", "assistant", "b", 3000), msg("3", "user", "c", 2000)],
    "ses_a",
  );
  assert.equal(batch.referenceTime, new Date(3000).toISOString());
  assert.equal(latestReferenceTime([msg("1", "user", "a", 500)]), new Date(500).toISOString());
});

test("batch_reference_time_empty: lote sem timestamp válido lança", () => {
  assert.throws(() => latestReferenceTime([]), /time_created/);
});

test("s7d_shouldSend_gone: o limiar por linhas não existe mais (decisão 1)", async () => {
  // A remoção é o critério de aceite da história; o `rg` correspondente roda no
  // fechamento (S7e). Aqui o teste garante que ninguém reintroduziu a export.
  const mod = (await import("../src/ingest/batch.ts")) as Record<string, unknown>;
  assert.equal("shouldSend" in mod, false);
});

// ---------------------------------------------------------------------------
// db.ts — localização (pelo runtime) e leitura
// ---------------------------------------------------------------------------

test("db_runtime_path: usa Path.data do runtime (XDG_DATA_HOME) + `kilo.db`", () => {
  // O runtime guarda o banco em `Path.data`, NUNCA em `Path.state` (~/.local/state).
  // Aqui, com XDG_DATA_HOME setado, o db deriva dele — não de `state`.
  const db = resolveRuntimeDbPath({ XDG_DATA_HOME: "/home/u/.local/share" });
  assert.equal(db, join("/home/u/.local/share", "kilo", "kilo.db"));
});

test("db_runtime_path_default_data: sem XDG_DATA_HOME ⇒ ~/.local/share/kilo/kilo.db", () => {
  assert.equal(defaultDbPath({}, "/home/u"), join("/home/u/.local/share/kilo", "kilo.db"));
});

test("db_runtime_path_kilo_db_abs: KILO_DB absoluto é honrado como está", () => {
  assert.equal(
    resolveRuntimeDbPath({ KILO_DB: "/custom/dir/my.db" }),
    "/custom/dir/my.db",
  );
});

test("db_runtime_path_kilo_db_memory: KILO_DB=:memory: é honrado", () => {
  assert.equal(resolveRuntimeDbPath({ KILO_DB: ":memory:" }), ":memory:");
});

test("db_runtime_path_kilo_db_relative: KILO_DB relativo cai em Path.data", () => {
  assert.equal(
    resolveRuntimeDbPath({ XDG_DATA_HOME: "/data", KILO_DB: "alt.db" }),
    join("/data", "kilo", "alt.db"),
  );
});

test("db_runtime_path_no_xdg: sem env ⇒ default do runtime (nunca Path.state)", () => {
  // `DEFAULT_DB_PATH` é a regra do runtime aplicada ao env atual; e nunca aponta
  // para `.local/state` (o defeito original usava `Path.state`).
  assert.equal(DEFAULT_DB_PATH, defaultDbPath());
  assert.ok(!DEFAULT_DB_PATH.includes("/.local/state/"), DEFAULT_DB_PATH);
});

test("db_runtime_path_xdg_relative_ignored: XDG_DATA_HOME relativo cai no default", () => {
  // Um XDG_DATA_HOME relativo resolveria contra o cwd do daemon (lugar errado);
  // a regra do runtime o ignora. Sem isto, o plugin abriria um banco inexistente.
  assert.equal(
    defaultDbPath({ XDG_DATA_HOME: "rel/dir" }, "/home/u"),
    join("/home/u/.local/share/kilo", "kilo.db"),
  );
});

test("db_runtime_path_kilo_db_blank: KILO_DB vazio/whitespace cai no default", () => {
  assert.equal(
    defaultDbPath({ KILO_DB: "" }, "/home/u"),
    join("/home/u/.local/share/kilo", "kilo.db"),
  );
  assert.equal(
    defaultDbPath({ KILO_DB: "   " }, "/home/u"),
    join("/home/u/.local/share/kilo", "kilo.db"),
  );
});

test("db_runtime_path_kilo_db_subpath: subcaminho relativo é resolvido em Path.data", () => {
  assert.equal(
    defaultDbPath({ XDG_DATA_HOME: "/data", KILO_DB: "sub/dir.db" }, "/home/u"),
    join("/data", "kilo", "sub/dir.db"),
  );
});

test("db_runtime_path_xdg_whitespace: XDG_DATA_HOME com espaços é trimado", () => {
  assert.equal(
    defaultDbPath({ XDG_DATA_HOME: "  /data/x  " }, "/home/u"),
    join("/data/x", "kilo", "kilo.db"),
  );
});

/*
 * Migração dos testes que chamavam `readBatch` direto (E4-S7e). A tabela da
 * spec aponta destino `s7a_turn_read_single`/`s7a_frontier_user_not_consumed`/
 * `s7a_tail_noncontent_consumed` para estes casos, mas esses nomes JÁ existem
 * (são os testes de contrato do `readTurn` da S7a, com fixture própria). Dar o
 * mesmo nome a dois testes seria uma colisão; estes pinam o mesmo comportamento
 * por outro ângulo (leitura completa, avanço de cursor, linha sem texto, outra
 * sessão) e mantêm a cobertura que os antigos `db_read_batch*` tinham.
 */
test("turn_read_one_turn: remonta texto (user+assistant), cursor por tupla e sem OFFSET", () => {
  const { rows } = genTurns([{ opener: { text: "p" }, assistants: [{ count: 2 }] }]);
  const backend = makeBackend(rows);
  const read = readTurn(backend, "ses_a", { last_ts: 0, last_id: "" }, turnLimits({
    closedByAge: true,
  }));
  assert.equal(read.rows, 3);
  assert.equal(read.messages.length, 3);
  assert.deepEqual(
    read.messages.map((m) => m.role),
    ["user", "assistant", "assistant"],
  );
  assert.deepEqual(read.last, { last_ts: 1002, last_id: "msg_002" });
});

test("turn_read_cursor_advances: cursor avança e não relê o já lido", () => {
  const { rows } = genTurns([
    { opener: { text: "p1" }, assistants: [{ count: 1 }] },
    { opener: { text: "p2" }, assistants: [{ count: 1 }] },
  ]);
  const backend = makeBackend(rows);
  const first = readTurn(backend, "ses_a", { last_ts: 0, last_id: "" }, turnLimits());
  const second = readTurn(backend, "ses_a", first.last!, turnLimits());
  assert.deepEqual(
    second.messages.map((m) => m.id),
    ["msg_002", "msg_003"],
  );
});

test("turn_read_skips_nontext: linha sem texto não vira mensagem, mas avança o cursor", () => {
  const backend = makeBackend([
    { id: "msg_000", session_id: "ses_a", time_created: 1, role: "user", texts: [] },
    { id: "msg_001", session_id: "ses_a", time_created: 2, role: "assistant", texts: ["ok"] },
  ]);
  const read = readTurn(backend, "ses_a", { last_ts: 0, last_id: "" }, turnLimits({
    closedByAge: true,
  }));
  assert.equal(read.rows, 2);
  assert.equal(read.messages.length, 1);
  assert.equal(read.messages[0]!.id, "msg_001");
  assert.deepEqual(read.last, { last_ts: 2, last_id: "msg_001" });
});

test("turn_read_other_session: só a sessão pedida é lida", () => {
  const backend = makeBackend([
    { id: "m1", session_id: "ses_a", time_created: 1, role: "user", texts: ["a"] },
    { id: "m2", session_id: "ses_b", time_created: 2, role: "user", texts: ["b"] },
  ]);
  const read = readTurn(backend, "ses_b", { last_ts: 0, last_id: "" }, turnLimits({
    closedByAge: true,
  }));
  assert.deepEqual(read.messages.map((m) => m.content), ["b"]);
});

// ---------------------------------------------------------------------------
// state.ts
// ---------------------------------------------------------------------------

test("state_empty_default: estado vazio já nasce em `turn-v1`", () => {
  assert.deepEqual(emptyState(), {
    strategy: "turn-v1",
    sessions: {},
    sentBatchHashes: [],
    sentBatches: [],
  });
});

test("state_load_missing_or_corrupt: degrada para vazio, não lança", () => {
  assert.deepEqual(loadState("/nope.json", () => {
    throw new Error("ENOENT");
  }), emptyState());
  assert.deepEqual(loadState("/bad.json", () => "{not json"), emptyState());
});

test("s4_l3_reset_logged: reset do estado é reportado (ausente e corrompido)", () => {
  // L-3: o reset nunca é silencioso. `onReset` é chamado com o motivo nos dois
  // casos — arquivo ilegível (ENOENT) e JSON corrompido.
  const reasons: string[] = [];
  const missing = loadState(
    "/nope.json",
    () => {
      throw new Error("ENOENT: no such file");
    },
    (r) => reasons.push(r),
  );
  assert.deepEqual(missing, emptyState());
  assert.equal(reasons.length, 1);
  assert.match(reasons[0]!, /ilegível/);

  const corrupt = loadState("/bad.json", () => "{not json", (r) => reasons.push(r));
  assert.deepEqual(corrupt, emptyState());
  assert.equal(reasons.length, 2);
  assert.match(reasons[1]!, /JSON corrompido/);
});

test("state_load_valid: cursor e hashes válidos são lidos; inválidos descartados", () => {
  const raw = JSON.stringify({
    sessions: {
      ses_a: { last_ts: 10, last_id: "m1" },
      ses_bad: { last_ts: "x" },
    },
    sentBatchHashes: ["h1", 2, "h2"],
    sentBatches: [
      { hash: "h1", reference_time: "x", accepted_at: "y", confirmed: false },
      { hash: 3 },
      null,
    ],
  });
  const st = loadState("/ok.json", () => raw);
  assert.deepEqual(st.sessions.ses_a, { last_ts: 10, last_id: "m1" });
  assert.equal(st.sessions.ses_bad, undefined);
  assert.deepEqual(st.sentBatchHashes, ["h1", "h2"]);
  assert.equal(st.sentBatches!.length, 1);
  assert.equal(st.sentBatches![0]!.hash, "h1");
});

test("s7b_strategy_default_legacy: estado sem `strategy` lê como lines20-v1", () => {
  const st = loadState("/ok.json", () =>
    JSON.stringify({ sessions: { ses_a: { last_ts: 10, last_id: "m1" } }, sentBatchHashes: [] }),
  );
  assert.equal(st.strategy, "lines20-v1");
});

test("s7b_state_load_preserves_strategy: `loadState` preserva o campo", () => {
  const st = loadState("/ok.json", () =>
    JSON.stringify({ strategy: "turn-v1", sessions: {}, sentBatchHashes: [] }),
  );
  assert.equal(st.strategy, "turn-v1");
});

test("s7b_state_invalid_strategy_falls_back: valor inválido ⇒ lines20-v1, sem reset", () => {
  const reasons: string[] = [];
  const st = loadState(
    "/ok.json",
    () => JSON.stringify({ strategy: "v9", sessions: {}, sentBatchHashes: [] }),
    (r) => reasons.push(r),
  );
  assert.equal(st.strategy, "lines20-v1");
  assert.deepEqual(reasons, [], "estado válido na estratégia anterior não é reset");
});

test("s7b_strategy_migrates_once: migra, preserva sessions/sentBatches e zera hashes", async () => {
  const { statePath, cleanup } = tmpState();
  try {
    // Estado legado: 2 turnos, cursor no fim do 1º (meio do 2º turno).
    const { rows } = genTurns([
      { opener: { text: "p1" }, assistants: [{ count: 2 }] },
      { opener: { text: "p2" }, assistants: [{ count: 2 }] },
    ]);
    const legacy = {
      sessions: {
        ses_a: { last_ts: 1005, last_id: "msg_005" },
        ses_outra: { last_ts: 1, last_id: "x" },
      },
      sentBatchHashes: ["h1", "h2"],
      sentBatches: [
        { hash: "h1", reference_time: "t", accepted_at: "a", confirmed: false as const },
      ],
    };
    saveState(statePath, legacy);
    const backend = makeBackend(rows);
    const { client } = stubClient(async () => ({ job_id: "j" }));
    await runIngest(rt(statePath, client), backend, "ses_a", true);
    const st = loadState(statePath);
    assert.equal(st.strategy, "turn-v1");
    // Os hashes legados (h1/h2) foram limpos na troca; o hash do lote novo da
    // passada (defesa secundária) entra depois.
    assert.equal(st.sentBatchHashes.includes("h1"), false, "hashes legados limpos");
    assert.equal(st.sentBatchHashes.includes("h2"), false, "hashes legados limpos");
    assert.equal(st.sentBatches![0]!.hash, "h1", "auditoria legada preservada (append-only)");
    assert.ok(st.sessions.ses_outra, "sessões são preservadas");
  } finally {
    cleanup();
  }
});

test("s7b_strategy_no_remigrate: já `turn-v1` ⇒ nada muda e não loga", async () => {
  const { statePath, cleanup } = tmpState();
  const lines: string[] = [];
  __setLogSink((l) => lines.push(l));
  try {
    const { rows } = genTurns([{ opener: { text: "p1" }, assistants: [{ count: 2 }] }]);
    saveState(statePath, {
      strategy: "turn-v1",
      sessions: { ses_a: { last_ts: 1002, last_id: "msg_002" } },
      sentBatchHashes: ["keep"],
      sentBatches: [],
    });
    const { client } = stubClient(async () => ({ job_id: "j" }));
    await runIngest(rt(statePath, client), makeBackend(rows), "ses_a", true);
    const st = loadState(statePath);
    assert.deepEqual(st.sentBatchHashes, ["keep"], "não limpa hashes de quem já migrou");
    assert.deepEqual(st.sessions.ses_a, { last_ts: 1002, last_id: "msg_002" });
    assert.equal(lines.filter((l) => l.includes("migrada")).length, 0);
  } finally {
    __setLogSink(null);
    cleanup();
  }
});

test("s7b_migration_log_is_not_reset: o log fala em migrada, nunca em resetado", async () => {
  const { statePath, cleanup } = tmpState();
  const lines: string[] = [];
  __setLogSink((l) => lines.push(l));
  try {
    const { rows } = genTurns([{ opener: { text: "p1" }, assistants: [{ count: 2 }] }]);
    saveState(statePath, {
      sessions: { ses_a: { last_ts: 1002, last_id: "msg_002" } },
      sentBatchHashes: ["h"],
      sentBatches: [],
    });
    const { client } = stubClient(async () => ({ job_id: "j" }));
    await runIngest(rt(statePath, client), makeBackend(rows), "ses_a", true);
    const mig = lines.filter((l) => l.includes("estratégia migrada"));
    assert.equal(mig.length, 1, "migração logada UMA vez");
    assert.match(mig[0]!, /migrada/);
    assert.equal(
      lines.some((l) => l.includes("estado resetado")),
      false,
      "migrar não é resetar (o cursor foi preservado/recuado)",
    );
  } finally {
    __setLogSink(null);
    cleanup();
  }
});

test("s7b_migration_rewinds_to_opener: o cursor recua ao abridor do turno", async () => {
  const { statePath, cleanup } = tmpState();
  try {
    // Turno: msg_000 (user) + msg_001..msg_004 (assistant). Cursor legado em
    // msg_003 (MEIO do turno).
    const { rows } = genTurns([{ opener: { text: "pedido" }, assistants: [{ count: 4 }] }]);
    saveState(statePath, {
      sessions: { ses_a: { last_ts: 1003, last_id: "msg_003" } },
      sentBatchHashes: [],
      sentBatches: [],
    });
    const backend = makeBackend(rows);
    const { client, calls } = stubClient(async () => ({ job_id: "j" }));
    await runIngest(rt(statePath, client), backend, "ses_a", true);
    // A migração recuou para antes do abridor ⇒ o turno remonta INTEIRO.
    assert.equal(calls.length, 1);
    assert.match(calls[0]!.body, /^user: pedido/, "o episódio começa no pedido");
    assert.equal(calls[0]!.body.split("\n\n").length, 5, "turno inteiro: user + 4");
  } finally {
    cleanup();
  }
});

test("s7b_migration_no_opener_keeps_cursor: sessão sem `user` anterior mantém o cursor", async () => {
  const { statePath, cleanup } = tmpState();
  try {
    const rows: FakeMsg[] = [
      { id: "msg_000", session_id: "ses_a", time_created: 1000, role: "assistant", texts: ["a1"] },
      { id: "msg_001", session_id: "ses_a", time_created: 1001, role: "assistant", texts: ["a2"] },
      { id: "msg_002", session_id: "ses_a", time_created: 1002, role: "assistant", texts: ["a3"] },
    ];
    saveState(statePath, {
      sessions: { ses_a: { last_ts: 1000, last_id: "msg_000" } },
      sentBatchHashes: [],
      sentBatches: [],
    });
    const { client, calls } = stubClient(async () => ({ job_id: "j" }));
    await runIngest(rt(statePath, client), makeBackend(rows), "ses_a", true);
    // Sem abridor, o cursor fica onde estava: só as linhas após msg_000 saem.
    const st = loadState(statePath);
    assert.equal(st.strategy, "turn-v1");
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.body.split("\n\n").length, 2, "msg_001 e msg_002");
  } finally {
    cleanup();
  }
});

test("s7b_migration_atomic_on_deferral: falha em 1 sessão não recua as outras", async () => {
  const { statePath, cleanup } = tmpState();
  try {
    const { rows } = genTurns([{ opener: { text: "p1" }, assistants: [{ count: 2 }] }]);
    const base = makeBackend(rows);
    // A migração é atômica: `ses_a` (1ª) recuaria, mas a leitura de
    // `ses_poison` (2ª) falha transitória ⇒ NENHUMA sessão recua e a
    // estratégia fica em `lines20-v1`. O gatilho é o nº de queries reversas:
    // 2 por sessão migrável (`findTurnOpener` + `cursorBefore`), a 3ª falha.
    let reverseQueries = 0;
    const flaky: SqliteBackend = {
      query: (sql, params) => {
        if (sql.includes("time_created < ?")) {
          reverseQueries += 1;
          if (reverseQueries === 3) throw new Error("SQLITE_BUSY: database is locked");
        }
        return base.query(sql, params);
      },
      close: () => {},
    };
    saveState(statePath, {
      sessions: {
        ses_a: { last_ts: 1002, last_id: "msg_002" },
        ses_poison: { last_ts: 1002, last_id: "msg_002" },
      },
      sentBatchHashes: ["h1"],
      sentBatches: [],
    });
    const { client } = stubClient(async () => ({ job_id: "j" }));
    await runIngest(rt(statePath, client), flaky, "ses_a", true);
    const st = loadState(statePath);
    assert.equal(st.strategy, "lines20-v1", "migração adiada: estratégia intocada");
    assert.deepEqual(st.sessions.ses_a, { last_ts: 1002, last_id: "msg_002" }, "ses_a NÃO recuou");
    assert.deepEqual(st.sentBatchHashes, ["h1"], "hashes NÃO foram limpos");
  } finally {
    cleanup();
  }
});

test("s7b_rewind_to_genesis: abridor é a primeira linha ⇒ cursor {0,\"\"}", async () => {
  const { rows } = genTurns([{ opener: { text: "pedido" }, assistants: [{ count: 2 }] }]);
  const backend = makeBackend(rows);
  const before = cursorBefore(backend, "ses_a", {
    id: "msg_000",
    role: "user",
    content: "pedido",
    time_created: 1000,
  });
  assert.deepEqual(before, { last_ts: 0, last_id: "" });
  // E a leitura a partir dele remonta o turno inteiro, do pedido.
  const read = readTurn(backend, "ses_a", before, turnLimits({ closedByAge: true }));
  assert.equal(read.messages[0]!.content, "pedido");
  assert.equal(read.messages.length, 3);
});

test("s7b_cursorBefore_skips_invalid_predecessor: predecessor venenoso não colapsa para zero", () => {
  // Ordem: m1 (válida) → m2 (id vazio) → abridor m3. `cursorBefore(m3)` deve
  // devolver m1, não {0,""} (o recuo para a linha mais próxima UTILIZÁVEL).
  const rows: DbRow[] = [
    { id: "m1", time_created: 1000, data: JSON.stringify({ role: "assistant" }) },
    { id: "", time_created: 1001, data: JSON.stringify({ role: "assistant" }) },
    { id: "m3", time_created: 1002, data: JSON.stringify({ role: "user" }) },
  ];
  const backend = fakeBackend((sql: string): DbRow[] => {
    if (!sql.includes("FROM message")) return [];
    return rows;
  });
  const before = cursorBefore(backend, "ses_a", {
    id: "m3",
    role: "user",
    content: "p",
    time_created: 1002,
  });
  assert.deepEqual(before, { last_ts: 1000, last_id: "m1" });
});

test("s7b_shape_log_on_invalid_strategy: valor inválido loga shape, nunca reset", async () => {
  const { statePath, cleanup } = tmpState();
  const lines: string[] = [];
  __setLogSink((l) => lines.push(l));
  try {
    mkdirSync(join(statePath, ".."), { recursive: true });
    writeFileSync(
      statePath,
      JSON.stringify({ strategy: "v9", sessions: {}, sentBatchHashes: [] }),
      "utf-8",
    );
    const { rows } = genTurns([{ opener: { text: "p" }, assistants: [{ count: 1 }] }]);
    const { client } = stubClient(async () => ({ job_id: "j" }));
    await runIngest(rt(statePath, client), makeBackend(rows), "ses_a", true);
    assert.ok(
      lines.some((l) => l.includes("shape inesperado") && l.includes("v9")),
      "o shape inválido é registrado",
    );
    assert.equal(lines.some((l) => l.includes("estado resetado")), false, "não é reset");
  } finally {
    __setLogSink(null);
    cleanup();
  }
});

test("s7b_migration_idempotent: rodar de novo sobre turn-v1 não muda nada", async () => {
  const { statePath, cleanup } = tmpState();
  try {
    const { rows } = genTurns([{ opener: { text: "p" }, assistants: [{ count: 1 }] }]);
    saveState(statePath, {
      sessions: { ses_a: { last_ts: 1000, last_id: "msg_000" } },
      sentBatchHashes: [],
      sentBatches: [],
    });
    const backend = makeBackend(rows);
    const c1 = stubClient(async () => ({ job_id: "j1" }));
    await runIngest(rt(statePath, c1.client), backend, "ses_a", true);
    const first = loadState(statePath);
    const c2 = stubClient(async () => ({ job_id: "j2" }));
    await runIngest(rt(statePath, c2.client), backend, "ses_a", true);
    assert.deepEqual(loadState(statePath).strategy, "turn-v1");
    assert.deepEqual(loadState(statePath).sessions, first.sessions);
  } finally {
    cleanup();
  }
});

test("state_atomic_write: grava em tmp e renomeia; cria o diretório", () => {
  const writes: Array<[string, string]> = [];
  let renamed: [string, string] | null = null;
  let madeDir = "";
  saveState("/ws/.kilo/graph-ingest.json", emptyState(), {
    writeFile: (p, d) => writes.push([p, d]),
    rename: (from, to) => {
      renamed = [from, to];
    },
    mkdir: (p) => {
      madeDir = p;
    },
  });
  assert.equal(madeDir, "/ws/.kilo");
  assert.match(writes[0]![0], /\.tmp$/);
  assert.deepEqual(renamed, [
    "/ws/.kilo/graph-ingest.json.tmp",
    "/ws/.kilo/graph-ingest.json",
  ]);
  assert.doesNotThrow(() => JSON.parse(writes[0]![1]));
});

test("state_has_sent: membership do hash", () => {
  const st = { sessions: {}, sentBatchHashes: ["abc"] };
  assert.equal(hasSentBatch(st, "abc"), true);
  assert.equal(hasSentBatch(st, "zzz"), false);
});

// ---------------------------------------------------------------------------
// routine.ts
// ---------------------------------------------------------------------------

test("s7d_frontier_sends: 2 turnos, message.updated ⇒ envia o 1º turno e para no aberto", async () => {
  const { statePath, cleanup } = tmpState();
  try {
    const { rows } = genTurns([
      { opener: { text: "pedido 1" }, assistants: [{ count: 2 }] },
      { opener: { text: "pedido 2" }, assistants: [{ count: 2 }] },
    ]);
    const backend = makeBackend(rows);
    const { client, calls } = stubClient(async () => ({ job_id: "job_1", status: "queued" }));
    const outcome = await ingestOnce(rt(statePath, client), backend, "ses_a", false);

    assert.equal(outcome.sent, true);
    assert.equal(outcome.msgs, 3);
    assert.equal(calls.length, 1);
    // O corpo começa na âncora do turno (decisão 5).
    assert.match(calls[0]!.body, /^user: pedido 1/);
    assert.equal(calls[0]!.referenceTime, new Date(1002).toISOString());
    assert.equal(calls[0]!.saga, "ses_a");

    const st = loadState(statePath);
    // O cursor para na última linha do 1º turno: o `user` do 2º sobrevive.
    assert.deepEqual(st.sessions.ses_a, { last_ts: 1002, last_id: "msg_002" });
    assert.equal(st.sentBatchHashes.length, 1);
    assert.equal(st.sentBatchHashes[0], outcome.hash);
  } finally {
    cleanup();
  }
});

test("s7d_no_threshold_open_turn: turno aberto ⇒ NÃO envia; closed = false", async () => {
  const { statePath, cleanup } = tmpState();
  try {
    const { rows } = genTurns([{ opener: { text: "pedido" }, assistants: [{ count: 2 }] }]);
    const backend = makeBackend(rows);
    const { client, calls } = stubClient(async () => ({ job_id: "j" }));
    const outcome = await ingestOnce(rt(statePath, client), backend, "ses_a", false);
    assert.equal(outcome.sent, false);
    assert.equal(outcome.closed, false);
    assert.equal(calls.length, 0);
    // Nada persistido: o cursor continua no início (o turno pode crescer).
    assert.deepEqual(loadState(statePath).sessions, {});
  } finally {
    cleanup();
  }
});

test("ingest_once_dedup: lote já enviado (hash no estado) ⇒ não reenvia, mas avança o cursor", async () => {
  const { statePath, cleanup } = tmpState();
  try {
    const { rows } = genTurns([{ opener: { text: "pedido" }, assistants: [{ count: 2 }] }]);
    const backend = makeBackend(rows);
    const hash = batchHash(
      rows.map((m, i) => ({
        id: m.id,
        role: m.role,
        content: m.texts![0] ?? `texto ${i}`,
        time_created: m.time_created,
      })),
      "ses_a",
    );
    saveState(statePath, {
      strategy: "turn-v1",
      sessions: {},
      sentBatchHashes: [hash],
    });
    const { client, calls } = stubClient(async () => ({ job_id: "j" }));
    const outcome = await ingestOnce(rt(statePath, client), backend, "ses_a", true);
    assert.equal(outcome.sent, false);
    assert.equal(calls.length, 0);
    assert.deepEqual(loadState(statePath).sessions.ses_a, {
      last_ts: 1002,
      last_id: "msg_002",
    });
  } finally {
    cleanup();
  }
});

test("ingest_once_client_error: erro do client propaga; cursor NÃO avança", async () => {
  const { statePath, cleanup } = tmpState();
  try {
    const backend = makeBackend(genTurns([{ opener: { text: "pedido" }, assistants: [{ count: 2 }] }]).rows);
    const { client } = stubClient(async () => {
      throw new MemtierHttpError(500, "boom");
    });
    await assert.rejects(() => ingestOnce(rt(statePath, client), backend, "ses_a", true));
    const st = loadState(statePath);
    assert.deepEqual(st.sessions, {});
    assert.deepEqual(st.sentBatchHashes, []);
  } finally {
    cleanup();
  }
});

test("ingest_once_empty_text: turno sem conteúdo ⇒ não envia, avança o cursor", async () => {
  const { statePath, cleanup } = tmpState();
  try {
    // 20 linhas sem conteúdo nenhum (nem abridor): a janela é só cauda.
    const backend = makeBackend(
      singleTurn(20).map((m) => ({ ...m, texts: [] })),
    );
    const { client, calls } = stubClient(async () => ({ job_id: "j" }));
    const outcome = await ingestOnce(rt(statePath, client), backend, "ses_a", true);
    assert.equal(outcome.sent, false);
    assert.equal(calls.length, 0);
    // A cauda sem conteúdo é consumível (decisão 6) — o cursor avança nela.
    assert.deepEqual(loadState(statePath).sessions.ses_a, {
      last_ts: 1019,
      last_id: "msg_019",
    });
  } finally {
    cleanup();
  }
});

test("ingest_once_disabled: desligado ⇒ no-op", async () => {
  const { statePath, cleanup } = tmpState();
  try {
    const backend = makeBackend(singleTurn(20));
    const { client, calls } = stubClient(async () => ({ job_id: "j" }));
    const outcome = await ingestOnce(
      rt(statePath, client, { enabled: false }),
      backend,
      "ses_a",
    );
    assert.equal(outcome.sent, false);
    assert.equal(calls.length, 0);
  } finally {
    cleanup();
  }
});

test("run_ingest_never_throws: falha do client vira log, sem exceção", async () => {
  const { statePath, cleanup } = tmpState();
  try {
    const backend = makeBackend(singleTurn(20));
    const { client } = stubClient(async () => {
      throw new AuthError(401, "sem token");
    });
    await assert.doesNotReject(() => runIngest(rt(statePath, client), backend, "ses_a"));
  } finally {
    cleanup();
  }
});

test("run_ingest_lock: chamadas concorrentes na mesma sessão ⇒ uma execução", async () => {
  const { statePath, cleanup } = tmpState();
  try {
    const backend = makeBackend(genTurns([{ opener: { text: "pedido" }, assistants: [{ count: 2 }] }]).rows);
    let inFlight = 0;
    let maxInFlight = 0;
    let count = 0;
    const { client } = stubClient(async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      count++;
      await new Promise((r) => setTimeout(r, 10));
      inFlight--;
      return { job_id: "j" };
    });
    const runtime = rt(statePath, client);
    await Promise.all([
      runIngest(runtime, backend, "ses_a", true),
      runIngest(runtime, backend, "ses_a", true),
      runIngest(runtime, backend, "ses_a", true),
    ]);
    assert.equal(count, 1, "só uma passada deve enviar");
    assert.equal(maxInFlight, 1);
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// hooks/ingest.ts
// ---------------------------------------------------------------------------

test("session_id_from_event: message.updated (info.sessionID) e session.idle (sessionID)", () => {
  assert.equal(
    sessionIdFromEvent({ type: "message.updated", properties: { info: { sessionID: "ses_x" } } }),
    "ses_x",
  );
  assert.equal(
    sessionIdFromEvent({ type: "session.idle", properties: { sessionID: "ses_y" } }),
    "ses_y",
  );
  assert.equal(sessionIdFromEvent({ type: "message.updated", properties: {} }), null);
});

test("hook_repassa_batch_size: o hook aplica o teto recebido (60 ⇒ fatias de 60)", async () => {
  // Comportamental: `cfg.batch_size = 60` chega ao `runIngest` do hook. Um
  // turno de 70 mensagens sai em 2 fatias de 60 + 10; se o teto se perdesse
  // (default antigo 20), sairiam 4 fatias.
  const { statePath, cleanup } = tmpState();
  try {
    const { rows } = genTurns([{ opener: { text: "pedido" }, assistants: [{ count: 69 }] }]);
    const { client, calls } = stubClient(async () => ({ job_id: "j" }));
    const hooks = ingestHook({
      cfg: { enabled: true, batch_size: 60, max_hashes: 100 },
      dbPath: "ignored",
      statePath,
      client,
      backend: makeBackend(rows),
    });
    await hooks.event({
      event: { type: "session.idle", properties: { sessionID: "ses_a" } },
    });
    await waitFor(() => calls.length >= 2, 5000);
    assert.equal(calls.length, 2, "60 + 10 ⇒ 2 fatias (não 4)");
    assert.equal(calls[0]!.body.split("\n\n").length, 60);
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// E4-S7d — fim do limiar; flush por idade; ciclo de vida do timer
// ---------------------------------------------------------------------------

/** Cria um hook com um turno aberto já visto. */
function ageHook(opts: {
  statePath: string;
  rows: FakeMsg[];
  turn_max_age_ms?: number;
  lock?: Set<string>;
}) {
  const { client, calls } = stubClient(async () => ({ job_id: "j" }));
  const hooks = ingestHook({
    cfg: {
      enabled: true,
      batch_size: 60,
      turn_max_age_ms: opts.turn_max_age_ms ?? 1_800_000,
      max_hashes: 5000,
    },
    dbPath: "ignored",
    statePath: opts.statePath,
    client,
    backend: makeBackend(opts.rows),
    lock: opts.lock,
  });
  return { hooks, calls };
}

/** Timers vivos do hook (o `dispose` zera). */
function timersOf(hooks: { __timers: Map<string, unknown> }): Map<string, unknown> {
  return hooks.__timers;
}

test("s7d_drain_sends_open: turno aberto + drainAll ⇒ envia", async () => {
  const { statePath, cleanup } = tmpState();
  try {
    const backend = makeBackend(
      genTurns([{ opener: { text: "pedido" }, assistants: [{ count: 2 }] }]).rows,
    );
    const { client, calls } = stubClient(async () => ({ job_id: "j" }));
    const outcome = await ingestOnce(rt(statePath, client), backend, "ses_a", true);
    assert.equal(outcome.sent, true);
    assert.equal(calls.length, 1);
  } finally {
    cleanup();
  }
});

test("s7d_drain_all_closed_slices: turno de 130 msgs, drainAll=false ⇒ 3 fatias numa chamada", async () => {
  const { statePath, cleanup } = tmpState();
  try {
    const backend = makeBackend(
      genTurns([{ opener: { text: "pedido" }, assistants: [{ count: 129 }] }]).rows,
    );
    const { client, calls } = stubClient(async () => ({ job_id: "j" }));
    await runIngest(rt(statePath, client, { batch_size: 60 }), backend, "ses_a", false);
    assert.equal(calls.length, 3);
  } finally {
    cleanup();
  }
});

test("s7d_drain_terminates_on_exhausted: turno só-de-tool ⇒ dreno termina", async () => {
  const { statePath, cleanup } = tmpState();
  try {
    // Conteúdo já consumido; restam SÓ linhas `tool`.
    const rows = genTurns([
      { opener: { text: "pedido" }, assistants: [{ count: 1 }], nonContent: [{ count: 5 }] },
    ]).rows;
    saveState(statePath, {
      strategy: "turn-v1",
      sessions: { ses_a: { last_ts: 1001, last_id: "msg_001" } },
      sentBatchHashes: [],
      sentBatches: [],
    });
    const { client, calls } = stubClient(async () => ({ job_id: "j" }));
    const outcomes = await runIngest(rt(statePath, client), makeBackend(rows), "ses_a", true);
    assert.equal(calls.length, 0, "nada a enviar");
    assert.equal(outcomes.at(-1)!.cursorAdvanced, true, "o cursor avançou na cauda");
    // E a próxima passada já está esgotada (não gira).
    const again = await runIngest(rt(statePath, client), makeBackend(rows), "ses_a", true);
    assert.equal(again[0]!.exhausted, true);
    assert.deepEqual(again.map((o) => o.rows), [0], "termina na 1ª passada vazia");
  } finally {
    cleanup();
  }
});

test("s7d_age_flush: turno aberto com idade CURTA ⇒ o setTimeout real dispara e envia", async () => {
  // Sem relógio injetado: idade de 40 ms e o timer do Node é quem dispara.
  // Só assim o cálculo do DELAY é exercitado (com disparo manual, um delay
  // errado — ou `Infinity` — passaria).
  const { statePath, cleanup } = tmpState();
  try {
    const { rows } = genTurns([{ opener: { text: "pedido" }, assistants: [{ count: 2 }] }]);
    const { hooks, calls } = ageHook({ statePath, rows, turn_max_age_ms: 40 });
    await hooks.event({
      event: { type: "message.updated", properties: { info: { sessionID: "ses_a" } } },
    });
    await waitFor(() => timersOf(hooks).has("ses_a"), 5000);
    assert.equal(calls.length, 0, "turno aberto não sai por message.updated");
    await waitFor(() => calls.length >= 1, 5000);
    hooks.dispose();
  } finally {
    cleanup();
  }
});

test("s7d_age_under_limit: idade longa ⇒ não envia na janela e o delay restante é ~30 min", async () => {
  const { statePath, cleanup } = tmpState();
  try {
    const { rows } = genTurns([{ opener: { text: "pedido" }, assistants: [{ count: 2 }] }]);
    const { hooks, calls } = ageHook({ statePath, rows, turn_max_age_ms: 1_800_000 });
    await hooks.event({
      event: { type: "message.updated", properties: { info: { sessionID: "ses_a" } } },
    });
    await waitFor(() => timersOf(hooks).has("ses_a"), 5000);
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(calls.length, 0, "não venceu, não envia");
    assert.equal(timersOf(hooks).size, 1, "o timer segue armado");
    const left = hooks.__delayLeft("ses_a");
    assert.ok(left > 1_700_000, `delay restante ${left} ms ≈ 30 min (não disparo imediato)`);
    hooks.dispose();
  } finally {
    cleanup();
  }
});

test("s7d_timer_unref: o timer de idade não segura o processo", async () => {
  const { statePath, cleanup } = tmpState();
  try {
    const { rows } = genTurns([{ opener: { text: "pedido" }, assistants: [{ count: 2 }] }]);
    const { hooks } = ageHook({ statePath, rows });
    await hooks.event({
      event: { type: "message.updated", properties: { info: { sessionID: "ses_a" } } },
    });
    await waitFor(() => timersOf(hooks).has("ses_a"), 5000);
    const entry = timersOf(hooks).get("ses_a") as { timer: NodeJS.Timeout };
    assert.equal(entry.timer.hasRef(), false, "unref obrigatório");
    hooks.dispose();
  } finally {
    cleanup();
  }
});

test("s7d_timer_rearmed_not_duplicated: 2 passadas ⇒ 1 timer e `turnStartedAt` preservado", async () => {
  const { statePath, cleanup } = tmpState();
  try {
    const { rows } = genTurns([{ opener: { text: "pedido" }, assistants: [{ count: 2 }] }]);
    const { hooks } = ageHook({ statePath, rows });
    const ev = { event: { type: "message.updated", properties: { info: { sessionID: "ses_a" } } } };
    await hooks.event(ev);
    await waitFor(() => timersOf(hooks).has("ses_a"), 5000);
    const first = (timersOf(hooks).get("ses_a") as { timer: NodeJS.Timeout }).timer;
    const startedFirst = (timersOf(hooks).get("ses_a") as { turnStartedAt: number }).turnStartedAt;
    await hooks.event(ev);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(timersOf(hooks).size, 1, "nunca 2 timers para a mesma sessão");
    assert.notEqual(
      (timersOf(hooks).get("ses_a") as { timer: NodeJS.Timeout }).timer,
      first,
      "o anterior foi cancelado e substituído",
    );
    // `turnStartedAt` PRESERVADO: rearmar não pode renovar a idade, senão um
    // turno com tráfego contínuo nunca venceria (starvation).
    assert.equal(
      (timersOf(hooks).get("ses_a") as { turnStartedAt: number }).turnStartedAt,
      startedFirst,
      "o rearme preserva o início do turno",
    );
    hooks.dispose();
  } finally {
    cleanup();
  }
});

test("s7d_timer_cleared_on_close: turno fecha ⇒ timer cancelado", async () => {
  const { statePath, cleanup } = tmpState();
  try {
    const { rows } = genTurns([
      { opener: { text: "p1" }, assistants: [{ count: 2 }] },
      { opener: { text: "p2" }, assistants: [{ count: 2 }] },
    ]);
    const { hooks, calls } = ageHook({ statePath, rows });
    await hooks.event({
      event: { type: "message.updated", properties: { info: { sessionID: "ses_a" } } },
    });
    await waitFor(() => timersOf(hooks).has("ses_a"), 5000);
    await hooks.event({ event: { type: "session.idle", properties: { sessionID: "ses_a" } } });
    await waitFor(() => timersOf(hooks).size === 0, 5000);
    assert.ok(calls.length >= 1);
    hooks.dispose();
  } finally {
    cleanup();
  }
});

test("s7d_dispose_clears_timers: dispose com turno aberto ⇒ nenhum timer vivo", async () => {
  const { statePath, cleanup } = tmpState();
  try {
    const { rows } = genTurns([{ opener: { text: "pedido" }, assistants: [{ count: 2 }] }]);
    const { hooks } = ageHook({ statePath, rows });
    await hooks.event({
      event: { type: "message.updated", properties: { info: { sessionID: "ses_a" } } },
    });
    await waitFor(() => timersOf(hooks).size === 1, 5000);
    hooks.dispose();
    assert.equal(timersOf(hooks).size, 0);
  } finally {
    cleanup();
  }
});

test("s7d_no_timer_without_pending: sessão sem pendência ⇒ nenhum timer", async () => {
  const { statePath, cleanup } = tmpState();
  try {
    const { hooks } = ageHook({ statePath, rows: [] });
    await hooks.event({
      event: { type: "message.updated", properties: { info: { sessionID: "ses_a" } } },
    });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(timersOf(hooks).size, 0, "sessão ociosa não ganha timer perpétuo");
    hooks.dispose();
  } finally {
    cleanup();
  }
});

test("s7d_timer_per_workspace: 2 hooks com statePaths distintos não compartilham timer", async () => {
  const a = tmpState();
  const b = tmpState();
  try {
    const { rows } = genTurns([{ opener: { text: "pedido" }, assistants: [{ count: 2 }] }]);
    const ha = ageHook({ statePath: a.statePath, rows });
    const hb = ageHook({ statePath: b.statePath, rows });
    const ev = { event: { type: "message.updated", properties: { info: { sessionID: "ses_a" } } } };
    await ha.hooks.event(ev);
    await hb.hooks.event(ev);
    await waitFor(() => timersOf(ha.hooks).size === 1 && timersOf(hb.hooks).size === 1, 5000);
    const ta = (timersOf(ha.hooks).get("ses_a") as { timer: NodeJS.Timeout }).timer;
    const tb = (timersOf(hb.hooks).get("ses_a") as { timer: NodeJS.Timeout }).timer;
    assert.notEqual(ta, tb, "timers são por hook (workspace), não globais");
    assert.equal((timersOf(ha.hooks).get("ses_a") as { statePath: string }).statePath, a.statePath);
    ha.hooks.dispose();
    hb.hooks.dispose();
    assert.equal(timersOf(ha.hooks).size, 0);
    assert.equal(timersOf(hb.hooks).size, 0);
  } finally {
    a.cleanup();
    b.cleanup();
  }
});

test("s7d_pending_drain_keeps_age_flag: o pedido consolidado fecha o turno aberto", async () => {
  // O `idle` chega durante uma passada de `message.updated` (trava ocupada). O
  // pedido consolidado carrega `closedByAge` e o turno ABERTO só sai por causa
  // disso — se o flag se perdesse, nada seria enviado.
  const { statePath, cleanup } = tmpState();
  try {
    const { rows } = genTurns([{ opener: { text: "pedido" }, assistants: [{ count: 2 }] }]);
    const { client, calls } = stubClient(async () => ({ job_id: "j" }));
    const runtime = rt(statePath, client, { batch_size: 60 });
    const p1 = runIngest(runtime, makeBackend(rows), "ses_a", false);
    const p2 = runIngest(runtime, makeBackend(rows), "ses_a", true);
    await Promise.all([p1, p2]);
    assert.equal(calls.length, 1, "o pedido consolidado enviou o turno aberto");
    assert.equal(loadState(statePath).sessions.ses_a?.last_id, "msg_002");
  } finally {
    cleanup();
  }
});

test("s7d_timer_survives_failed_flush: dreno que não devolve nada mantém o turno com timer", async () => {
  // Se o flush de idade sumisse com a entrada do `Map` e o dreno devolvesse `[]`
  // (sessão já ocupada por outra passada), o turno aberto ficaria sem timer até
  // um `message.updated` que pode nunca vir. O timer é rearmado com o mesmo
  // `turnStartedAt`.
  const { statePath, cleanup } = tmpState();
  try {
    const { rows } = genTurns([{ opener: { text: "pedido" }, assistants: [{ count: 2 }] }]);
    // Trava ocupada por fora: qualquer `runIngest` nesta sessão devolve `[]`.
    const lock = new Set<string>(["ses_a"]);
    const { hooks } = ageHook({ statePath, rows, turn_max_age_ms: 60_000, lock });
    // Não há como o evento armar o timer com a trava ocupada; então semeamos o
    // timer pelo caminho normal (trava livre) e depois ocupamos a trava.
    lock.delete("ses_a");
    await hooks.event({
      event: { type: "message.updated", properties: { info: { sessionID: "ses_a" } } },
    });
    await waitFor(() => timersOf(hooks).has("ses_a"), 5000);
    const started = (timersOf(hooks).get("ses_a") as { turnStartedAt: number }).turnStartedAt;
    // Agora a sessão está ocupada: o flush devolve `[]`.
    lock.add("ses_a");
    hooks.__fireAge("ses_a", makeBackend(rows));
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(timersOf(hooks).size, 1, "o turno continua com timer");
    assert.equal(
      (timersOf(hooks).get("ses_a") as { turnStartedAt: number }).turnStartedAt,
      started,
      "o início do turno é preservado no rearme",
    );
    hooks.dispose();
  } finally {
    cleanup();
  }
});

test("s7d_closed_by_age_override_is_read: `closedByAge=false` não fecha turno jovem", async () => {
  // Prova de que o override é LIDO (não só escrito): `drainAll=true` com
  // `closedByAge=false` mantém o turno aberto.
  const { statePath, cleanup } = tmpState();
  try {
    const backend = makeBackend(
      genTurns([{ opener: { text: "pedido" }, assistants: [{ count: 2 }] }]).rows,
    );
    const { client, calls } = stubClient(async () => ({ job_id: "j" }));
    const outcome = await ingestOnce(rt(statePath, client), backend, "ses_a", true, false);
    assert.equal(outcome.sent, false, "turno aberto continua aberto");
    assert.equal(outcome.closed, false);
    assert.equal(calls.length, 0);

    // E o override `true` (o caso do `idle`/timer) fecha e envia.
    const idle = stubClient(async () => ({ job_id: "j" }));
    const flushed = await ingestOnce(rt(statePath, idle.client), backend, "ses_a", true, true);
    assert.equal(flushed.sent, true);
    assert.equal(idle.calls.length, 1);
  } finally {
    cleanup();
  }
});

test("hook_disabled: desligado ⇒ nenhum evento dispara a rotina", async () => {
  const { statePath, cleanup } = tmpState();
  try {
    const { client, calls } = stubClient(async () => ({ job_id: "j" }));
    const hooks = ingestHook({
      cfg: { enabled: false, batch_size: 60, turn_max_age_ms: 1_800_000, max_hashes: 5000 },
      dbPath: "ignored",
      statePath,
      client,
      backend: makeBackend(singleTurn(20)),
    });
    await hooks.event({
      event: { type: "message.updated", properties: { info: { sessionID: "ses_a" } } },
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(calls.length, 0);
  } finally {
    cleanup();
  }
});

test("hook_message_updated: acorda a rotina em background (não bloqueia) e ingere", async () => {
  const { statePath, cleanup } = tmpState();
  try {
    const { client, calls } = stubClient(async () => ({ job_id: "job_9", status: "queued" }));
    const hooks = ingestHook({
      cfg: { enabled: true, batch_size: 60, max_hashes: 5000 },
      dbPath: "ignored",
      statePath,
      client,
      backend: makeBackend(
        genTurns([
          { opener: { text: "pedido 1" }, assistants: [{ count: 2 }] },
          { opener: { text: "pedido 2" }, assistants: [{ count: 2 }] },
        ]).rows,
      ),
    });
    await hooks.event({
      event: { type: "message.updated", properties: { info: { sessionID: "ses_a" } } },
    });
    // O handler resolve antes da rotina; espera o efeito (estado persistido).
    await waitFor(() => {
      try {
        return loadState(statePath).sentBatchHashes.length === 1;
      } catch {
        return false;
      }
    }, 5000);
    assert.equal(calls.length, 1);
  } finally {
    cleanup();
  }
});

test("hook_ignores_unknown_events: eventos que não são os dois gatilhos são ignorados", async () => {
  const { statePath, cleanup } = tmpState();
  try {
    const { client, calls } = stubClient(async () => ({ job_id: "j" }));
    const hooks = ingestHook({
      cfg: { enabled: true, batch_size: 60, turn_max_age_ms: 1_800_000, max_hashes: 5000 },
      dbPath: "ignored",
      statePath,
      client,
      backend: makeBackend(singleTurn(20)),
    });
    await hooks.event({
      event: { type: "message.part.updated", properties: { sessionID: "ses_a" } },
    });
    await hooks.event({ event: { type: "session.drained", properties: { sessionID: "ses_a" } } });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(calls.length, 0);
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// client.ingest
// ---------------------------------------------------------------------------

function stubFetch(
  status: number,
  body: unknown,
  onCall?: (input: string | URL, init?: RequestInit) => void,
): FetchLike {
  return async (input, init) => {
    onCall?.(input, init);
    return new Response(typeof body === "string" ? body : JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  };
}

test("client_ingest_ok: 202 ⇒ job_id; envia workspace/program/body/reference_time/saga", async () => {
  let seen: { url: string; body: unknown } | null = null;
  const client = new MemtierClient({
    url: "http://memtier:8400",
    workspace: "alfa",
    program: "default",
    fetch: stubFetch(202, { job_id: "j1", workspace: "alfa", status: "queued" }, (input, init) => {
      seen = { url: String(input), body: JSON.parse(String(init?.body)) };
    }),
  });
  const res = await client.ingest("user: oi", "2026-01-01T00:00:00.000Z", "ses_a");
  assert.equal(res.job_id, "j1");
  assert.equal(res.status, "queued");
  assert.equal(seen!.url, "http://memtier:8400/v1/ingest");
  assert.deepEqual(seen!.body, {
    workspace: "alfa",
    program: "default",
    body: "user: oi",
    reference_time: "2026-01-01T00:00:00.000Z",
    saga: "ses_a",
  });
});

test("client_ingest_auth: 401 ⇒ AuthError", async () => {
  const client = new MemtierClient({
    url: "http://memtier:8400",
    fetch: stubFetch(401, { detail: "sem token" }),
  });
  await assert.rejects(() => client.ingest("x"), (e: unknown) => e instanceof AuthError);
});

test("client_ingest_infra: 503 ⇒ InfraError", async () => {
  const client = new MemtierClient({
    url: "http://memtier:8400",
    fetch: stubFetch(503, { detail: "fila down" }),
  });
  await assert.rejects(() => client.ingest("x"), (e: unknown) => e instanceof InfraError);
});

// ---------------------------------------------------------------------------
// E4-S2 — cursor por identidade + idempotência
// ---------------------------------------------------------------------------

/**
 * Demonstração aritmética do defeito do `OFFSET` (padrão E3a/E3b), com o cursor
 * real (`readTurn`) do lado correto.
 *
 * A parte (a) mostra o **modelo** posicional: uma remoção antes do cursor desloca
 * a posição numérica e pula mensagens. A parte (b) prova que o `readTurn` (por
 * tupla) NÃO pula. Nota honesta: a parte (a) é aritmética sobre um array, não
 * exercita o `readTurn` — a garantia de que o SQL real **não contém `OFFSET`** é
 * provada por `s2_offset_regression_realsqlite` (guarda de shape sobre o SQL
 * emitido) + a comparação contra SQLite real.
 *
 * Dataset: 100 mensagens `(ts, id)`; o cursor já leu até a posição 50; então 20
 * linhas ANTES do cursor são removidas (compactação); quem lê a seguir?
 */
test("s2_offset_regression: cursor posicional PULA após remoção; tupla NÃO (discriminação)", () => {
  // Fixture REALISTA: um turno longo (o cursor por tupla não pode parar na
  // fronteira por acidente). 100 linhas, todas do mesmo turno.
  const all = genTurns([{ opener: { text: "pedido" }, assistants: [{ count: 99 }] }]).rows;
  const readCursor = { last_ts: all[49]!.time_created, last_id: all[49]!.id };

  // Cenário: 20 linhas antes do cursor foram removidas (compactação).
  const remaining = all.filter((m) => !(m.time_created >= 1030 && m.time_created < 1050));

  // (a) Abordagem DEFEITUOSA: posição numérica. O cursor está em "posição 50";
  // ao remover 20 linhas antes dele, a posição 50 do conjunto encolhido aponta
  // 20 mensagens ADIANTE ⇒ as mensagens logo após o cursor são puladas.
  const posRead = remaining.slice(50, 55); // o OV avança `OFFSET` numérico
  assert.deepEqual(
    posRead.map((m) => m.time_created),
    [1070, 1071, 1072, 1073, 1074],
    "OFFSET numérico retoma 20 posições adiante (defeito medido): as 5 seguintes saíram",
  );
  const posSkipped = remaining.filter(
    (m) => m.time_created > readCursor.last_ts && m.time_created < posRead[0]!.time_created,
  );
  assert.equal(posSkipped.length, 20, "OFFSET numérico PULA 20 mensagens (defeito medido)");

  // (b) Abordagem CORRETA: tupla `(time_created, id)`. Nada é pulado.
  const backend = makeBackend(remaining);
  const read = readTurn(backend, "ses_a", readCursor, turnLimits({
    maxMessages: 5,
    closedByAge: true,
  }));
  assert.deepEqual(
    read.messages.map((m) => m.time_created),
    [1050, 1051, 1052, 1053, 1054],
    "o cursor por tupla retoma exatamente na linha seguinte ao cursor",
  );
});

test("s2_read_error_does_not_advance: falha ao ler os `part` NÃO avança o cursor", () => {
  const { rows } = genTurns([{ opener: { text: "pedido" }, assistants: [{ count: 19 }] }]);
  const base = makeBackend(rows);
  let partCalls = 0;
  // Primeira leitura dos `part` falha (SQLITE_BUSY/WAL); as seguintes funcionam.
  const flaky: SqliteBackend = {
    query: (sql, params) => {
      if (sql.includes("FROM part")) {
        partCalls++;
        if (partCalls === 1) throw new Error("SQLITE_BUSY: database is locked");
      }
      return base.query(sql, params);
    },
    close: () => {},
  };

  assert.throws(
    () => readTurn(flaky, "ses_a", { last_ts: 0, last_id: "" }, turnLimits({ maxMessages: 20 })),
    (e: unknown) => e instanceof IngestReadError,
    "leitura de `part` indisponível deve lançar IngestReadError (transitório)",
  );

  // A retentativa (agora o banco respondeu) recupera as MESMAS mensagens —
  // prova de que o cursor não avançou sobre o lote que falhou.
  const read = readTurn(flaky, "ses_a", { last_ts: 0, last_id: "" }, turnLimits({
    maxMessages: 20,
    closedByAge: true,
  }));
  assert.equal(read.messages.length, 20);
  assert.equal(read.messages[0]!.content, "pedido");
});

test("s2_ingest_read_error_degrades_without_sending: rotina loga e não envia", async () => {
  const { statePath, cleanup } = tmpState();
  try {
    const base = makeBackend(singleTurn(20));
    const flaky: SqliteBackend = {
      query: (sql, params) => {
        if (sql.includes("FROM part")) throw new Error("disk I/O error");
        return base.query(sql, params);
      },
      close: () => {},
    };
    const { client, calls } = stubClient(async () => ({ job_id: "j" }));
    await assert.doesNotReject(() => runIngest(rt(statePath, client), flaky, "ses_a"));
    assert.equal(calls.length, 0, "lote incompleto não pode ser enviado");
    assert.deepEqual(loadState(statePath).sessions, {}, "cursor não avançou");
  } finally {
    cleanup();
  }
});

test("s2_poison_row_logged: linha com `data` não-JSON avança mas deixa rastro", () => {
  const msgs = singleTurn(3);
  const backend = fakeBackend((sql: string, params: unknown[]): DbRow[] => {
    if (sql.includes("FROM message")) {
      const [sid, ts, ts2, id, limit] = params as [string, number, number, string, number];
      const rows = [
        { id: msgs[0]!.id, session_id: sid, time_created: 1000, data: JSON.stringify({ role: "user" }) },
        { id: "msg_poison", session_id: sid, time_created: 1001, data: "{nao-e-json" },
        { id: msgs[2]!.id, session_id: sid, time_created: 1002, data: JSON.stringify({ role: "assistant" }) },
      ];
      return rows
        .filter(
          (m) =>
            (m.time_created as number) > ts ||
            ((m.time_created as number) === ts2 && (m.id as string) > id),
        )
        .slice(0, limit);
    }
    if (sql.includes("FROM part")) {
      const mid = params[0] as string;
      return [{ data: JSON.stringify({ type: "text", text: `txt ${mid}` }) }];
    }
    return [];
  });
  const poisoned: string[] = [];
  const read = readTurn(
    backend,
    "ses_a",
    { last_ts: 0, last_id: "" },
    turnLimits({ maxMessages: 10, closedByAge: true }),
    (id) => poisoned.push(id),
  );
  assert.deepEqual(poisoned, ["msg_poison"], "a linha veneno deve ser reportada");
  // Avança o cursor (irrecuperável) e não vira mensagem.
  assert.deepEqual(read.last, { last_ts: 1002, last_id: msgs[2]!.id });
  assert.equal(read.messages.some((m) => m.id === "msg_poison"), false);
  // Segundo run não relê a veneno (cursor já passou) — não é retrabalho eterno.
  const again = readTurn(
    backend,
    "ses_a",
    read.last!,
    turnLimits({ maxMessages: 10 }),
    (id) => poisoned.push(id),
  );
  assert.deepEqual(poisoned, ["msg_poison"]);
  assert.equal(again.rows, 0);
});

test("s2_restart_no_resend: estado em disco ⇒ novo runtime NÃO reenvia o já enviado", async () => {
  const { statePath, cleanup } = tmpState();
  try {
    // Dois turnos: o dreno fecha o 1º (fronteira) e o 2º (closedByAge).
    const backend = makeBackend(
      genTurns([
        { opener: { text: "pedido 1" }, assistants: [{ count: 2 }] },
        { opener: { text: "pedido 2" }, assistants: [{ count: 2 }] },
      ]).rows,
    );
    const first = stubClient(async () => ({ job_id: "j1" }));
    const firstOutcome = await runIngest(rt(statePath, first.client), backend, "ses_a", true);
    assert.equal(firstOutcome.filter((o) => o.sent).length, 2);
    assert.equal(first.calls.length, 2);

    // Simula RESTART: runtime e trava novos, MESMO arquivo de estado. O cursor
    // já cobriu tudo ⇒ nenhum pendente ⇒ nenhum envio.
    const second = stubClient(async () => ({ job_id: "j2" }));
    await runIngest(rt(statePath, second.client), backend, "ses_a", true);
    assert.equal(second.calls.length, 0, "restart não pode reenviar o lote já aceito");

    // E mesmo reenviando um gatilho de dreno, nada sai.
    await runIngest(rt(statePath, second.client), backend, "ses_a", true);
    assert.equal(second.calls.length, 0);
  } finally {
    cleanup();
  }
});

test("s2_hash_recorded_only_after_accept: falha do envio não grava hash (retry possível)", async () => {
  const { statePath, cleanup } = tmpState();
  try {
    const backend = makeBackend(genTurns([{ opener: { text: "pedido" }, assistants: [{ count: 2 }] }]).rows);
    let fail = true;
    const calls: string[] = [];
    const client = {
      ingest: async (body: string) => {
        calls.push(body);
        if (fail) throw new InfraError(503, "fila down");
        return { job_id: "j" };
      },
    };
    await assert.doesNotReject(() => runIngest(rt(statePath, client), backend, "ses_a", true));
    assert.equal(calls.length, 1);
    // Nada persistido: sem hash e sem cursor ⇒ o próximo gatilho relê e reenvia.
    assert.deepEqual(loadState(statePath), emptyState());

    fail = false;
    await runIngest(rt(statePath, client), backend, "ses_a", true);
    assert.equal(calls.length, 2, "após o 202 o mesmo lote é reenviado (nada foi gravado)");
    const st = loadState(statePath);
    assert.equal(st.sentBatchHashes.length, 1, "hash gravado só após o aceite");
    assert.ok(st.sessions.ses_a, "cursor avança junto com o hash");
  } finally {
    cleanup();
  }
});

/**
 * DISCRIMINAÇÃO do OFFSET contra SQLite REAL (`node:sqlite`): a prova do
 * ADR-008 reproduzida — remover 40 linhas ANTES do cursor. Com cursor por
 * tupla, `PULADAS = 0`; com `OFFSET` numérico, as mensagens que "desceram"
 * ficariam para sempre atrás do cursor.
 */
test("s2_offset_regression_realsqlite: remoção antes do cursor ⇒ PULADAS=0 (real)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "graph-ingest-sql-"));
  const dbPath = join(dir, "kilo.db");
  try {
    const spec = "node:sqlite";
    const { DatabaseSync } = (await import(spec)) as {
      DatabaseSync: new (p: string) => {
        exec: (s: string) => void;
        prepare: (s: string) => { run: (...a: unknown[]) => void; all: (...a: unknown[]) => DbRow[] };
        close: () => void;
      };
    };
    const db = new DatabaseSync(dbPath);
    db.exec(
      "CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT);",
    );
    db.exec(
      "CREATE TABLE part (id TEXT, message_id TEXT, data TEXT);",
    );
    const insM = db.prepare(
      "INSERT INTO message (id, session_id, time_created, data) VALUES (?,?,?,?)",
    );
    const insP = db.prepare("INSERT INTO part (id, message_id, data) VALUES (?,?,?)");
    for (let i = 0; i < 100; i++) {
      // Fixture realista: UM turno (o 1º `user` abre; o resto é assistant).
      // Alternar 1:1 criaria 100 turnos e a leitura pararia na 1ª fronteira.
      insM.run(
        `msg_${String(i).padStart(3, "0")}`,
        "ses_a",
        1000 + i,
        JSON.stringify({ role: i === 0 ? "user" : "assistant" }),
      );
      insP.run(`p_${i}`, `msg_${String(i).padStart(3, "0")}`, JSON.stringify({ type: "text", text: `t${i}` }));
    }
    // Cursor já leu até a posição 60 (ts=1059, msg_059): o que veio ANTES dele
    // (ts <= 1059) é "passado".
    const cursor = { last_ts: 1059, last_id: "msg_059" };
    // Reproduz a compactação do ADR-008: remove 40 linhas **estritamente antes**
    // do cursor (posições 20..59, ts 1020..1059). As 40 mensagens ainda NÃO lidas
    // (ts 1060..1099) ficam intactas — é exatamente o cenário em que o `OFFSET`
    // numérico pula.
    db.exec("DELETE FROM message WHERE time_created >= 1020 AND time_created <= 1059");
    const remainingAfterCursor = db
      .prepare("SELECT count(*) AS c FROM message WHERE time_created > 1059")
      .all()[0]!.c as number;
    assert.equal(remainingAfterCursor, 40, "as 40 mensagens pós-cursor devem sobreviver");

    // Guarda de SHAPE do SQL (discriminação direta): o `readTurn` não pode
    // emitir `OFFSET` — reintroduzir posição numérica tem de **reprovar** aqui.
    let capturedSql = "";
    const backend: SqliteBackend = {
      query: (sql, params) => {
        if (sql.includes("FROM message")) capturedSql = sql;
        return db.prepare(sql).all(...params);
      },
      close: () => db.close(),
    };
    const first = readTurn(backend, "ses_a", cursor, turnLimits({
      maxMessages: 1000,
      closedByAge: true,
    }));
    assert.ok(
      !/offset/i.test(capturedSql),
      `readTurn não pode usar OFFSET (cursor por identidade, ADR-008); SQL=${capturedSql}`,
    );
    // PULADAS = 0: a primeira lida é a imediatamente após o cursor (ts=1060).
    assert.equal(first.messages[0]!.time_created, 1060, "deve retomar em ts=1060 (PULADAS=0)");
    assert.equal(first.messages[0]!.id, "msg_060");
    // Todas as 40 mensagens pós-cursor são alcançáveis (nenhum buraco).
    assert.equal(first.messages.length, 40);
    assert.equal(first.messages.at(-1)!.id, "msg_099", "a sequência pós-cursor sai completa");
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Correções da revisão adversarial (fechamento E4) — casos de borda confirmados
// ---------------------------------------------------------------------------

test("adv_l1_log_emitted: o log do envio registra aceite NÃO confirmado", async () => {
  const { statePath, cleanup } = tmpState();
  const lines: string[] = [];
  __setLogSink((l) => lines.push(l));
  try {
    const backend = makeBackend(singleTurn(20));
    const { client } = stubClient(async () => ({ job_id: "job_xyz", status: "queued" }));
    await ingestOnce(rt(statePath, client), backend, "ses_a", true);
    const sent = lines.find((l) => l.includes("ingest sent"));
    assert.ok(sent, "a linha de envio deve ser emitida");
    assert.match(sent!, /accepted_not_confirmed=true/, "aceite ≠ processamento no log");
    assert.match(sent!, /job_id=job_xyz/);
  } finally {
    __setLogSink(null);
    cleanup();
  }
});

test("adv_l3_log_emitted: o reset do estado é emitido pela rotina (uma vez por classe)", async () => {
  const { statePath, cleanup } = tmpState();
  const lines: string[] = [];
  __setLogSink((l) => lines.push(l));
  try {
    // Estado ausente: a rotina deve emitir a linha de reset.
    const backend = makeBackend(singleTurn(5));
    const { client } = stubClient(async () => ({ job_id: "j" }));
    await runIngest(rt(statePath, client), backend, "ses_a", true);
    const resets = lines.filter((l) => l.includes("estado resetado"));
    assert.equal(resets.length, 1, "reset registrado (ausente)");
    // Novo gatilho, mesmo estado ausente: NÃO repete a linha (dedup).
    await runIngest(rt(statePath, client), backend, "ses_a", true);
    assert.equal(
      lines.filter((l) => l.includes("estado resetado")).length,
      1,
      "o reset não repete a cada gatilho",
    );
    // Corrupção (classe diferente) ⇒ nova linha.
    saveState(statePath, emptyState());
    writeFileSync(statePath, "{not json", "utf-8");
    await runIngest(rt(statePath, client), backend, "ses_a", true);
    assert.ok(
      lines.some((l) => l.includes("estado resetado (JSON corrompido")),
      "corrupção registra o reset",
    );
  } finally {
    __setLogSink(null);
    cleanup();
  }
});

test("adv_l2_cap_wired_through_routine: max_hashes da config limita o estado em produção", async () => {
  const { statePath, cleanup } = tmpState();
  try {
    // Um turno de 63 mensagens de conteúdo, teto=20, max_hashes=2 ⇒ o dreno
    // manda 4 fatias, mas o arquivo guarda só os 2 hashes mais recentes (FIFO
    // aplicado pela ROTINA, não só pela função pura — prova o encanamento).
    const backend = makeBackend(
      genTurns([{ opener: { text: "pedido" }, assistants: [{ count: 62 }] }]).rows,
    );
    const { client, calls } = stubClient(async () => ({ job_id: "j" }));
    await runIngest(rt(statePath, client, { max_hashes: 2, batch_size: 20 }), backend, "ses_a", true);
    assert.equal(calls.length, 4, "4 fatias enviadas");
    const st = loadState(statePath);
    assert.equal(st.sentBatchHashes.length, 2, "estado limitado pelo teto da config");
    assert.equal(st.sentBatches!.length, 2, "a auditoria respeita o mesmo teto");
  } finally {
    cleanup();
  }
});

test("adv_part_json_null_does_not_stick: part `data`=null/JSON escalar não trava o cursor", () => {
  // `JSON.parse("null")`/`"123"`/`'"x"'` são válidos mas NÃO-objeto: sem o guard,
  // `p.type` lançaria `TypeError`, classificado como falha TRANSITÓRIA ⇒ cursor
  // nunca avança (livelock). Deve pular como "sem texto" e avançar.
  const backend = fakeBackend((sql: string, params: unknown[]): DbRow[] => {
    if (sql.includes("FROM message")) {
      const [sid, ts, ts2, id, limit] = params as [string, number, number, string, number];
      const rows = [
        { id: "m1", session_id: sid, time_created: 1000, data: JSON.stringify({ role: "user" }) },
        { id: "m2", session_id: sid, time_created: 1001, data: JSON.stringify({ role: "user" }) },
      ];
      return rows
        .filter((m) => m.time_created > ts || (m.time_created === ts2 && m.id > id))
        .slice(0, limit);
    }
    if (sql.includes("FROM part")) {
      const mid = params[0] as string;
      // m1: part "null" (JSON válido, não-objeto). m2: texto normal.
      if (mid === "m1") return [{ data: "null" }, { data: "123" }, { data: '"x"' }];
      return [{ data: JSON.stringify({ type: "text", text: "texto m2" }) }];
    }
    return [];
  });
  const read = readTurn(backend, "ses_a", { last_ts: 0, last_id: "" }, turnLimits({
    maxMessages: 10,
    closedByAge: true,
  }));
  assert.deepEqual(read.last, { last_ts: 1001, last_id: "m2" }, "o cursor avança sobre m1");
  assert.deepEqual(read.messages.map((m) => m.id), ["m2"], "m1 sem texto, m2 lido");
});

test("adv_message_data_scalar_poison: message `data`=null/escalar avança e reporta", () => {
  const backend = fakeBackend((sql: string, params: unknown[]): DbRow[] => {
    if (sql.includes("FROM message")) {
      const [sid, ts, ts2, id, limit] = params as [string, number, number, string, number];
      const rows = [
        { id: "m1", session_id: sid, time_created: 1000, data: "null" },
        { id: "m2", session_id: sid, time_created: 1001, data: "[1,2]" },
        { id: "m3", session_id: sid, time_created: 1002, data: JSON.stringify({ role: "user" }) },
      ];
      return rows
        .filter((m) => m.time_created > ts || (m.time_created === ts2 && m.id > id))
        .slice(0, limit);
    }
    if (sql.includes("FROM part")) {
      return [{ data: JSON.stringify({ type: "text", text: `t ${params[0]}` }) }];
    }
    return [];
  });
  const poisoned: string[] = [];
  const read = readTurn(
    backend,
    "ses_a",
    { last_ts: 0, last_id: "" },
    turnLimits({ maxMessages: 10, closedByAge: true }),
    (id) => poisoned.push(id),
  );
  assert.deepEqual(poisoned, ["m1", "m2"], "não-objeto é linha veneno (reportada)");
  assert.deepEqual(read.last, { last_ts: 1002, last_id: "m3" });
});

test("adv_null_timestamp_not_epoch_zero: time_created NULL não vira 1970", () => {
  const backend = fakeBackend((sql: string): DbRow[] => {
    if (sql.includes("FROM message")) {
      return [
        { id: "m1", time_created: null, data: JSON.stringify({ role: "user" }) },
        { id: "m2", time_created: 1000, data: JSON.stringify({ role: "user" }) },
      ];
    }
    if (sql.includes("FROM part")) {
      return [{ data: JSON.stringify({ type: "text", text: "hi" }) }];
    }
    return [];
  });
  const read = readTurn(backend, "ses_a", { last_ts: 0, last_id: "" }, turnLimits({
    maxMessages: 10,
    closedByAge: true,
  }));
  // m1 (ts null) é pulada; m2 é lida com o ts real.
  assert.deepEqual(read.messages.map((m) => m.id), ["m2"]);
  assert.equal(read.messages[0]!.time_created, 1000);
});

test("adv_dropped_idle_drain_is_coalesced: idle durante passada não descarta o dreno", async () => {
  const { statePath, cleanup } = tmpState();
  try {
    // Um turno de 7 mensagens de conteúdo com teto 5: o `message.updated` envia
    // a 1ª fatia e fica PRESO no envio (segurando a trava) enquanto o
    // `session.idle` chega.
    const backend = makeBackend(
      genTurns([{ opener: { text: "pedido" }, assistants: [{ count: 6 }] }]).rows,
    );
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const calls: string[] = [];
    const client = {
      ingest: async (body: string) => {
        calls.push(body);
        if (calls.length === 1) await gate; // segura só a 1ª passada
        return { job_id: "j" };
      },
    };
    const runtime = rt(statePath, client, { batch_size: 5 });
    // `message.updated`: envia o 1º lote de 5 e trava no `await gate`.
    const single = runIngest(runtime, backend, "ses_a", false);
    // `session.idle` chega com a trava tomada ⇒ deve CONSOLIDAR o dreno (não
    // descartar) — senão as 2 restantes ficariam presas (fere a decisão 4).
    const idle = runIngest(runtime, backend, "ses_a", true);
    await idle; // retorna cedo (trava tomada), mas sinalizou o dreno
    release();
    await single; // o detentor da trava absorve o dreno pedido
    // O dreno consolidado envia o resto (2) — total 2 fatias.
    assert.equal(calls.length, 2, "o idle consolidado drena o resto (não é descartado)");
    assert.equal(loadState(statePath).sessions.ses_a!.last_id, "msg_006");
  } finally {
    cleanup();
  }
});

test("adv_cross_session_state_not_lost: duas sessões concorrentes não se sobrescrevem", async () => {
  const { statePath, cleanup } = tmpState();
  try {
    const backendA = makeBackend(
      genTurns([{ opener: { text: "pedido a" }, assistants: [{ count: 2 }] }]).rows,
    );
    const backendB = fakeBackend((sql: string, params: unknown[]): DbRow[] => {
      if (sql.includes("FROM message")) {
        const [sid, ts, ts2, id, limit] = params as [string, number, number, string, number];
        return Array.from({ length: 3 }, (_, i) => ({
          id: `b_${String(i).padStart(3, "0")}`,
          session_id: sid,
          time_created: 2000 + i,
          data: JSON.stringify({ role: i === 0 ? "user" : "assistant" }),
        }))
          .filter((m) => m.time_created > ts || (m.time_created === ts2 && m.id > id))
          .slice(0, limit);
      }
      if (sql.includes("FROM part")) {
        return [{ data: JSON.stringify({ type: "text", text: `txt ${params[0]}` }) }];
      }
      return [];
    });
    let inFlight = 0;
    let maxInFlight = 0;
    const client = {
      ingest: async () => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 20));
        inFlight--;
        return { job_id: "j" };
      },
    };
    const runtime = rt(statePath, client);
    await Promise.all([
      runIngest(runtime, backendA, "ses_a", true),
      runIngest(runtime, backendB, "ses_b", true),
    ]);
    // O mutex por workspace serializa a transação ler-modificar-gravar: as DUAS
    // sessões coexistem no estado (antes, a última escrita apagava a primeira).
    const st = loadState(statePath);
    assert.ok(st.sessions.ses_a, "cursor de ses_a preservado");
    assert.ok(st.sessions.ses_b, "cursor de ses_b preservado");
    assert.equal(st.sentBatchHashes.length, 2, "os dois hashes sobrevivem");
    assert.equal(maxInFlight, 1, "a seção crítica do estado é serializada");
  } finally {
    cleanup();
  }
});

test("adv_loadstate_wrong_shape_logged: JSON válido de shape errado registra o reset", () => {
  for (const raw of ["[]", "123", '"x"', "null", "true"]) {
    const reasons: string[] = [];
    const st = loadState("/s.json", () => raw, (r) => reasons.push(r));
    assert.deepEqual(st, emptyState(), `shape ${raw} ⇒ estado vazio`);
    assert.equal(reasons.length, 1, `shape ${raw} ⇒ reset registrado (L-3)`);
  }
});

test("adv_config_batch_size_positive: batch_size<=0 não vira teto (default 60)", async () => {
  // A rotina não confia no valor bruto (um runtime construído à mão pode não ter
  // passado pela config): teto inválido cai em 60 e a fatia não varre tudo.
  const { rows } = genTurns([{ opener: { text: "pedido" }, assistants: [{ count: 70 }] }]);
  for (const bad of [0, -1, Number.NaN]) {
    // Estado novo por caso: o anterior já consumiu o cursor.
    const { statePath, cleanup } = tmpState();
    try {
      const { client, calls } = stubClient(async () => ({ job_id: "j" }));
      await runIngest(
        rt(statePath, client, { batch_size: bad }),
        makeBackend(rows),
        "ses_a",
        true,
      );
      assert.equal(calls.length, 2, `batch_size=${bad} ⇒ default 60 (60 + 11)`);
    } finally {
      cleanup();
    }
  }
});

test("adv_invalid_id_ts_window_logs_and_stops: janela inteira sem id/ts válidos não gira", async () => {
  const { statePath, cleanup } = tmpState();
  try {
    // Todas as linhas com id vazio ou ts não-numérico.
    const backend = fakeBackend((sql: string): DbRow[] => {
      if (sql.includes("FROM message")) {
        return [
          { id: "", time_created: 1000, data: JSON.stringify({ role: "user" }) },
          { id: "m2", time_created: null, data: JSON.stringify({ role: "user" }) },
        ];
      }
      return [];
    });
    const { client, calls } = stubClient(async () => ({ job_id: "j" }));
    await assert.doesNotReject(() => runIngest(rt(statePath, client), backend, "ses_a", true));
    assert.equal(calls.length, 0, "nada a enviar");
    // Não avança o cursor (nada válido) e não gira infinitamente (retorna).
  } finally {
    cleanup();
  }
});

test("s2_backend_provider_retries_after_failure: falha de abertura NÃO é cacheada", async () => {
  let attempts = 0;
  const fake: SqliteBackend = { query: () => [], close: () => {} };
  const provider = createBackendProvider("/missing/kilo.db", {
    open: async () => {
      attempts++;
      if (attempts === 1) throw new Error("ENOENT: banco ainda não existe");
      return fake;
    },
  });
  await assert.rejects(() => provider.get(), /ENOENT/);
  // A 2ª tentativa abre de verdade (antes, a promessa rejeitada ficava cacheada
  // para sempre — a ingestão só voltaria reiniciando o plugin).
  assert.equal(await provider.get(), fake);
  assert.equal(attempts, 2);
});

test("s2_backend_provider_close: fecha o handle uma vez e não relança", async () => {
  let closed = 0;
  const fake: SqliteBackend = { query: () => [], close: () => { closed++; } };
  const provider = createBackendProvider("/ok", { open: async () => fake });
  const b1 = await provider.get();
  assert.equal(b1, fake);
  assert.equal(await provider.get(), fake, "handle é reusado enquanto aberto");
  provider.close();
  assert.equal(closed, 1);
  // Fechar duas vezes não relança nem fecha novamente.
  provider.close();
  assert.equal(closed, 1);
});

test("s2_backend_provider_close_never_throws: erro do close não derruba o shutdown", () => {
  const provider = createBackendProvider("/x", { open: async () => ({ query: () => [], close: () => { throw new Error("boom"); } }) });
  assert.doesNotThrow(() => provider.close());
});

test("s2_backend_provider_lazy_path: resolvedor de caminho não roda até a 1ª abertura", async () => {
  // Regressão do deadlock de boot: quando o caminho do `kilo.db` vem do runtime
  // (`client.path.get`, chamada HTTP ao próprio servidor), ele NÃO pode ser
  // resolvido no boot do plugin — o `server()` travaria. Aqui o resolvedor
  // (assíncrono, como o `path.get`) só pode ser chamado na 1ª `get()`.
  let resolves = 0;
  const fake: SqliteBackend = { query: () => [], close: () => {} };
  const provider = createBackendProvider(
    async () => {
      resolves++;
      return "/runtime/kilo.db";
    },
    { open: async (p) => { assert.equal(p, "/runtime/kilo.db"); return fake; } },
  );
  assert.equal(resolves, 0, "resolvedor não roda ao construir o provider");
  assert.equal(await provider.get(), fake);
  assert.equal(resolves, 1, "resolvedor roda exatamente uma vez, na abertura");
});

test("s2_hook_dispose_closes_backend: o hook expõe `dispose` que fecha o provedor", async () => {
  const { statePath, cleanup } = tmpState();
  try {
    let closed = 0;
    const fake: SqliteBackend = { query: () => [], close: () => { closed++; } };
    const { client } = stubClient(async () => ({ job_id: "j" }));
    const hooks = ingestHook({
      cfg: { enabled: true, batch_size: 20, max_hashes: 5000 },
      dbPath: "ignored",
      statePath,
      client,
      backend: fake,
    });
    assert.equal(typeof hooks.dispose, "function");
    // O backend INJETADO é embrulhado num provedor trivial (close no-op) — o
    // importante é que `dispose` exista e não lance. O provedor real é coberto
    // acima.
    hooks.dispose();
    assert.equal(closed, 0);
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// E4-S3/S7 — session.idle fecha o turno aberto + message.updated só envia fechado
// ---------------------------------------------------------------------------

/** Roda o dreno completo (`session.idle`) e devolve os corpos enviados. */
async function drain(
  statePath: string,
  backend: SqliteBackend,
  batchSize: number,
): Promise<string[]> {
  const { client, calls } = stubClient(async () => ({ job_id: "j" }));
  await runIngest(rt(statePath, client, { batch_size: batchSize }), backend, "ses_a", true);
  return calls.map((c) => c.body);
}

test("s3_owner_example_63_20: turno de 63 msgs com teto 20 ⇒ 3 fatias de 20 + 1 de 3", async () => {
  const { statePath, cleanup } = tmpState();
  try {
    // Um TURNO de 63 mensagens de conteúdo (o exemplo do dono, agora por turno).
    const backend = makeBackend(
      genTurns([{ opener: { text: "pedido" }, assistants: [{ count: 62 }] }]).rows,
    );
    const bodies = await drain(statePath, backend, 20);
    assert.equal(bodies.length, 4, "3 fatias cheias + 1 resto");
    // A 1ª fatia começa no abridor e não o repete (20 linhas).
    assert.equal(bodies[0]!.split("\n\n").length, 20);
    assert.match(bodies[0]!, /^user: pedido/);
    // Continuação: o cabeçalho do turno entra no topo (decisão 5), então a
    // linha do abridor é ADICIONAL ao teto de mensagens de conteúdo.
    assert.equal(bodies[1]!.split("\n\n").length, 21);
    assert.match(bodies[1]!, /^user: pedido/);
    assert.equal(bodies[3]!.split("\n\n").at(-1), "assistant: #62 xxxx");
    const st = loadState(statePath);
    assert.equal(st.sessions.ses_a!.last_id, "msg_062", "cursor cobriu as 63");
    assert.equal(st.sentBatchHashes.length, 4);
  } finally {
    cleanup();
  }
});

test("s3_remainder_5: turno de 5 msgs ⇒ 1 fatia de 5 (não fica preso no turno aberto)", async () => {
  const { statePath, cleanup } = tmpState();
  try {
    const backend = makeBackend(
      genTurns([{ opener: { text: "pedido" }, assistants: [{ count: 4 }] }]).rows,
    );
    const bodies = await drain(statePath, backend, 20);
    assert.equal(bodies.length, 1);
    assert.equal(bodies[0]!.split("\n\n").length, 5);
    assert.equal(loadState(statePath).sessions.ses_a!.last_id, "msg_004");
  } finally {
    cleanup();
  }
});

test("s3_zero_pendentes: nada pendente ⇒ não dispara (nem envia)", async () => {
  const { statePath, cleanup } = tmpState();
  try {
    const backend = makeBackend([]);
    const { client, calls } = stubClient(async () => ({ job_id: "j" }));
    const outcome = await ingestOnce(rt(statePath, client), backend, "ses_a", true);
    assert.equal(outcome.sent, false);
    assert.equal(outcome.rows, 0);
    assert.equal(calls.length, 0);
  } finally {
    cleanup();
  }
});

test("s3_trigger_difference: turno aberto NÃO sai em message.updated; session.idle envia", async () => {
  const { statePath, cleanup } = tmpState();
  try {
    const backend = makeBackend(
      genTurns([{ opener: { text: "pedido" }, assistants: [{ count: 4 }] }]).rows,
    );
    const updated = stubClient(async () => ({ job_id: "j" }));
    const o1 = await ingestOnce(rt(statePath, updated.client), backend, "ses_a", false);
    assert.equal(o1.sent, false, "turno aberto não é enviado por message.updated");
    assert.equal(updated.calls.length, 0);

    const idle = stubClient(async () => ({ job_id: "j" }));
    await runIngest(rt(statePath, idle.client), backend, "ses_a", true);
    assert.equal(idle.calls.length, 1, "session.idle drena o turno aberto");
  } finally {
    cleanup();
  }
});

test("s3_drain_cursor_concurrent: dois drenos concorrentes não corrompem o cursor", async () => {
  const { statePath, cleanup } = tmpState();
  try {
    const backend = makeBackend(
      genTurns([{ opener: { text: "pedido" }, assistants: [{ count: 62 }] }]).rows,
    );
    let inFlight = 0;
    let maxInFlight = 0;
    const calls: string[] = [];
    const client = {
      ingest: async (body: string) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        calls.push(body);
        await new Promise((r) => setTimeout(r, 5));
        inFlight--;
        return { job_id: "j" };
      },
    };
    const lock = new Set<string>();
    const runtime = rt(statePath, client, { batch_size: 20 });
    runtime.lock = lock;
    await Promise.all([
      runIngest(runtime, backend, "ses_a", true),
      runIngest(runtime, backend, "ses_a", true),
    ]);
    // A trava serializa: nenhuma sobreposição de envio e o cursor cobre tudo.
    assert.equal(maxInFlight, 1, "envios não podem se sobrepor na mesma sessão");
    const st = loadState(statePath);
    assert.equal(st.sessions.ses_a!.last_id, "msg_062", "cursor cobriu as 63");
    // Nenhum lote duplicado (hash distinto por lote).
    assert.equal(new Set(st.sentBatchHashes).size, st.sentBatchHashes.length);
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// E4-S4 — limitações L-1/L-2/L-3 como critério de aceite
// ---------------------------------------------------------------------------

test("s4_l1_audit_accept_not_confirm: lote aceito é registrado como NÃO confirmado", async () => {
  const { statePath, cleanup } = tmpState();
  try {
    const backend = makeBackend(
      genTurns([{ opener: { text: "pedido" }, assistants: [{ count: 2 }] }]).rows,
    );
    const { client } = stubClient(async () => ({ job_id: "job_l1", status: "queued" }));
    const outcome = await ingestOnce(rt(statePath, client), backend, "ses_a", true);
    assert.equal(outcome.sent, true);

    const st = loadState(statePath);
    assert.equal(st.sentBatches!.length, 1, "o lote aceito tem registro auditável");
    const audit = st.sentBatches![0]!;
    assert.equal(audit.hash, outcome.hash);
    assert.equal(audit.job_id, "job_l1");
    assert.equal(audit.reference_time, new Date(1002).toISOString());
    assert.equal(audit.confirmed, false, "o 202 confirma o ACEITE, não o processamento");
    assert.match(audit.accepted_at, /^\d{4}-\d{2}-\d{2}T/);
  } finally {
    cleanup();
  }
});

test("s4_l1_worker_failure_not_resent: lote que 'morre' no worker NÃO é reenviado (sem retry)", async () => {
  const { statePath, cleanup } = tmpState();
  try {
    const backend = makeBackend(
      genTurns([{ opener: { text: "pedido" }, assistants: [{ count: 2 }] }]).rows,
    );
    const { client, calls } = stubClient(async () => ({ job_id: "j", status: "queued" }));
    // 1ª passada: aceito (o worker pode tê-lo perdido — o plugin não sabe).
    await ingestOnce(rt(statePath, client), backend, "ses_a", true);
    assert.equal(calls.length, 1);
    const audit = loadState(statePath).sentBatches![0]!;
    // O operador consegue IDENTIFICAR o lote perdido pelos dados de auditoria.
    assert.ok(audit.job_id && audit.hash && audit.reference_time);

    // Gatilhos subsequentes: nenhum reenvio (não há retry conservador — decisão
    // do dono; reenviar duplicaria arestas, medido 9→11).
    await runIngest(rt(statePath, client), backend, "ses_a", true);
    await runIngest(rt(statePath, client), backend, "ses_a", true);
    assert.equal(calls.length, 1, "o lote perdido não é reenviado");
  } finally {
    cleanup();
  }
});

test("s4_l2_hash_cap_fifo: ultrapassar o teto evicta os mais antigos (não cresce sem limite)", () => {
  const st = emptyState();
  const cap = 3;
  for (let i = 0; i < 5; i++) markBatchSent(st, `h${i}`, cap);
  assert.equal(st.sentBatchHashes.length, cap, "arquivo limitado pelo teto");
  assert.deepEqual(st.sentBatchHashes, ["h2", "h3", "h4"], "FIFO: os antigos saem");
  // Os hashes recentes continuam presentes (dedup ainda funciona na janela).
  assert.equal(hasSentBatch(st, "h4"), true);
  assert.equal(hasSentBatch(st, "h0"), false);
});

test("s4_l2_hash_cap_unlimited_and_dedup: teto<=0 é ilimitado; hash repetido não duplica", () => {
  const st = emptyState();
  for (let i = 0; i < 10; i++) markBatchSent(st, `h${i}`, 0);
  assert.equal(st.sentBatchHashes.length, 10, "sem teto quando maxHashes<=0");
  markBatchSent(st, "h9", 0);
  assert.equal(st.sentBatchHashes.length, 10, "hash repetido não re-insere");
});

test("s4_l2_audit_also_bounded: a auditoria L-1 respeita o mesmo teto", () => {
  const st = emptyState();
  for (let i = 0; i < 5; i++) {
    markBatchAccepted(st, {
      hash: `h${i}`,
      reference_time: "t",
      accepted_at: "a",
      confirmed: false,
    }, 2);
  }
  assert.equal(st.sentBatches!.length, 2);
  assert.equal(st.sentBatches![1]!.hash, "h4");
});

test("s4_l3_corrupt_state_degrades_and_replays: corromper o estado ⇒ degrada e reinsere", async () => {
  const { statePath, cleanup } = tmpState();
  try {
    const backend = makeBackend(
      genTurns([{ opener: { text: "pedido" }, assistants: [{ count: 2 }] }]).rows,
    );
    const first = stubClient(async () => ({ job_id: "j1" }));
    await ingestOnce(rt(statePath, first.client), backend, "ses_a", true);
    assert.equal(first.calls.length, 1);

    // Corrompe o estado em disco (L-3).
    saveState(statePath, emptyState()); // zera (simula perda)
    const second = stubClient(async () => ({ job_id: "j2" }));
    await runIngest(rt(statePath, second.client), backend, "ses_a", true);
    // Comportamento DEFINIDO (documentado, não surpresa): o estado perdido faz o
    // cursor voltar ao início e o lote é reenviado — o grafo pode duplicar (custo
    // aceito). O que importa é degradar sem lançar e registrar (coberto pelo
    // `s4_l3_reset_logged`).
    assert.equal(second.calls.length, 1, "estado perdido ⇒ reenvio (consequência do L-3)");
  } finally {
    cleanup();
  }
});

test("s7d_content_cap_not_rows: o teto conta CONTEÚDO, não linhas (E4-S7)", () => {
  // 300 linhas com 61 de conteúdo e teto 60 ⇒ 2 fatias (60 + 1). O regime
  // antigo (limiar de 20 LINHAS) teria enviado tudo numa passada só.
  const { rows } = genTurns([
    {
      opener: { text: "pedido" },
      assistants: [{ count: 60 }],
      nonContent: [{ count: 239 }],
    },
  ]);
  const slices = readAllSlices(makeBackend(rows));
  assert.equal(slices.length, 2);
  assert.deepEqual(slices.map((s) => s.messages.length), [60, 1]);
});

// ---------------------------------------------------------------------------
// E4-S7a — leitura por turno: contagem por conteúdo e cursor janela≠consumida
// ---------------------------------------------------------------------------

/** Limites "sem teto" (só a fronteira de turno decide) de `readTurn`. */
function turnLimits(over: Partial<import("../src/ingest/db.ts").TurnLimits> = {}) {
  return { maxMessages: 60, maxBytes: 0, closedByAge: false, ...over };
}

test("s7a_turn_read_single: 1 user + 3 assistant ⇒ 1 fatia com 4 mensagens", () => {
  const { rows } = genTurns([{ opener: { text: "pedido" }, assistants: [{ count: 3 }] }]);
  const read = readTurn(makeBackend(rows), "ses_a", { last_ts: 0, last_id: "" }, turnLimits({
    closedByAge: true,
  }));
  assert.equal(read.messages.length, 4);
  assert.equal(read.closed, true);
  assert.equal(read.more, false);
  assert.equal(read.opener?.content, "pedido");
  assert.equal(read.isContinuation, false);
});

test("s7a_turn_open_at_tail: user + 2 assistant sem próximo user ⇒ turno ABERTO", () => {
  const { rows } = genTurns([{ opener: { text: "pedido" }, assistants: [{ count: 2 }] }]);
  const read = readTurn(makeBackend(rows), "ses_a", { last_ts: 0, last_id: "" }, turnLimits());
  assert.equal(read.closed, false);
  assert.equal(read.more, false);
});

test("s7a_turn_frontier_stops: 2 turnos ⇒ a 1ª leitura para no 1º", () => {
  const { rows } = genTurns([
    { opener: { text: "p1" }, assistants: [{ count: 2 }] },
    { opener: { text: "p2" }, assistants: [{ count: 2 }] },
  ]);
  const read = readTurn(makeBackend(rows), "ses_a", { last_ts: 0, last_id: "" }, turnLimits());
  assert.equal(read.messages.length, 3);
  assert.equal(read.messages.some((m) => m.content === "p2"), false, "2º turno não entra");
  assert.equal(read.closed, true);
  assert.equal(read.more, false);
});

test("s7a_frontier_user_not_consumed: o cursor não come a `user` de fronteira", () => {
  const { rows } = genTurns([
    { opener: { text: "p1" }, assistants: [{ count: 2 }] },
    { opener: { text: "p2" }, assistants: [{ count: 2 }] },
  ]);
  const backend = makeBackend(rows);
  const first = readTurn(backend, "ses_a", { last_ts: 0, last_id: "" }, turnLimits());
  assert.deepEqual(first.last, { last_ts: 1002, last_id: "msg_002" });
  // Não basta o FIM da 1ª leitura: o INÍCIO da 2ª tem de ser a `user` do 2º.
  const second = readTurn(backend, "ses_a", first.last!, turnLimits());
  assert.equal(second.messages[0]!.role, "user");
  assert.equal(second.messages[0]!.content, "p2");
});

test("s7a_tail_noncontent_consumed: a cauda sem conteúdo é consumível", () => {
  const { rows } = genTurns([{ opener: { text: "pedido" }, assistants: [{ count: 1 }], nonContent: [{ count: 29 }] }]);
  const backend = makeBackend(rows);
  const first = readTurn(backend, "ses_a", { last_ts: 0, last_id: "" }, turnLimits({
    closedByAge: true,
  }));
  assert.equal(first.messages.length, 2);
  assert.equal(first.last?.last_id, "msg_030", "`last` na 29ª linha `tool`");
  const second = readTurn(backend, "ses_a", first.last!, turnLimits());
  assert.equal(second.rows, 0, "a 2ª leitura não devolve linhas (sem resíduo)");
});

test("s7a_tail_only_turn_no_deadlock: só `tool` restante avança e depois esgota", () => {
  const { rows } = genTurns([{ opener: { text: "pedido" }, assistants: [{ count: 1 }], nonContent: [{ count: 5 }] }]);
  const backend = makeBackend(rows);
  // Cursor já consumiu o conteúdo; restam as 5 linhas `tool`.
  const afterContent = { last_ts: 1001, last_id: "msg_001" };
  const read = readTurn(backend, "ses_a", afterContent, turnLimits());
  assert.deepEqual(read.messages, []);
  assert.equal(read.last?.last_id, "msg_006", "o cursor avança sobre a cauda");
  assert.equal(isExhausted(backend, "ses_a", read.last!), true);
});

test("s7a_content_count_ignores_nontext: 30 linhas, 4 com texto ⇒ não corta", () => {
  const { rows } = genTurns([
    { opener: { text: "pedido" }, assistants: [{ count: 3 }], nonContent: [{ count: 26 }] },
  ]);
  const read = readTurn(makeBackend(rows), "ses_a", { last_ts: 0, last_id: "" }, turnLimits({
    maxMessages: 4,
  }));
  assert.equal(read.messages.length, 4);
  assert.equal(read.rows, 30);
});

test("s7a_user_without_text_does_not_open: `user` silencioso não divide o turno", () => {
  const { rows } = genTurns([{ opener: { text: "pedido" }, assistants: [{ count: 1 }], silentUser: true }]);
  const read = readTurn(makeBackend(rows), "ses_a", { last_ts: 0, last_id: "" }, turnLimits({
    closedByAge: true,
  }));
  assert.equal(read.messages.length, 2);
  assert.equal(read.opener?.content, "pedido");
});

test("s7a_opener_null_before_first_user: assistant antes de qualquer `user`", () => {
  const rows: FakeMsg[] = [
    { id: "msg_000", session_id: "ses_a", time_created: 1000, role: "assistant", texts: ["oi"] },
    { id: "msg_001", session_id: "ses_a", time_created: 1001, role: "assistant", texts: ["tudo bem"] },
  ];
  const read = readTurn(makeBackend(rows), "ses_a", { last_ts: 0, last_id: "" }, turnLimits());
  assert.equal(read.messages.length, 2);
  assert.equal(read.opener, null);
  assert.equal(read.isContinuation, false);
});

test("s7a_pagination_internal: turno de 300 linhas pagina (>256 linhas lidas)", () => {
  // 300 linhas no MESMO turno: 1 user + 150 assistant com texto intercalados
  // com 149 linhas `tool`. O teto de 200 mensagens só é atingido depois de
  // 200 linhas lidas ⇒ a paginação interna (256) precisa continuar.
  const rows: FakeMsg[] = [
    { id: "msg_000", session_id: "ses_a", time_created: 1000, role: "user", texts: ["pedido"] },
  ];
  // A cada 4 linhas, uma é `tool`: o 200º conteúdo cai por volta da linha 266
  // (2 páginas de 256) e o turno tem 300 linhas.
  for (let i = 1; i <= 299; i++) {
    const isContent = i % 4 !== 0;
    rows.push({
      id: `msg_${String(i).padStart(3, "0")}`,
      session_id: "ses_a",
      time_created: 1000 + i,
      role: "assistant",
      texts: isContent ? [`#${i} x`] : [],
    });
  }
  const read = readTurn(makeBackend(rows), "ses_a", { last_ts: 0, last_id: "" }, turnLimits({
    maxMessages: 200,
  }));
  assert.ok(read.rows > 256, `paginação interna: rows=${read.rows}`);
  assert.equal(read.messages.length, 200);
  assert.equal(read.more, true);
});

test("s7a_compaction_counts_as_content: `[session compacted]` entra nas mensagens", () => {
  const rows: FakeMsg[] = [
    { id: "msg_000", session_id: "ses_a", time_created: 1000, role: "user", texts: ["pedido"] },
    {
      id: "msg_001",
      session_id: "ses_a",
      time_created: 1001,
      role: "assistant",
      texts: [],
      mode: "compaction",
    },
  ];
  const read = readTurn(makeBackend(rows), "ses_a", { last_ts: 0, last_id: "" }, turnLimits({
    closedByAge: true,
  }));
  assert.equal(read.messages.length, 2);
  assert.equal(read.messages[1]!.content, "[session compacted]");
});

test("s7a_read_error_no_advance: falha em `part` lança e o cursor fica intacto", () => {
  const base = makeBackend(genTurns([{ opener: { text: "pedido" }, assistants: [{ count: 2 }] }]).rows);
  let partCalls = 0;
  const flaky: SqliteBackend = {
    query: (sql, params) => {
      if (sql.includes("FROM part")) {
        partCalls++;
        if (partCalls === 1) throw new Error("SQLITE_BUSY: database is locked");
      }
      return base.query(sql, params);
    },
    close: () => {},
  };
  const cursor = { last_ts: 0, last_id: "" };
  assert.throws(
    () => readTurn(flaky, "ses_a", cursor, turnLimits()),
    (e: unknown) => e instanceof IngestReadError,
  );
  // O cursor recebido não é mutado; a releitura recupera o turno inteiro.
  assert.deepEqual(cursor, { last_ts: 0, last_id: "" });
  const retry = readTurn(flaky, "ses_a", cursor, turnLimits({ closedByAge: true }));
  assert.equal(retry.messages.length, 3);
});



test("s7a_frontier_wins_over_cap: 60 msgs + `user` seguinte ⇒ more = false", () => {
  // A fronteira vence o teto (decisão 3): o turno tem exatamente o teto de
  // mensagens e a próxima é a `user` de um turno novo — NÃO é continuação.
  const { rows } = genTurns([
    { opener: { text: "pedido" }, assistants: [{ count: 59 }] },
    { opener: { text: "proximo" }, assistants: [{ count: 2 }] },
  ]);
  const backend = makeBackend(rows);
  const read = readTurn(backend, "ses_a", { last_ts: 0, last_id: "" }, turnLimits({
    maxMessages: 60,
  }));
  assert.equal(read.messages.length, 60);
  assert.equal(read.more, false, "fronteira vence o teto: não é continuação");
  assert.equal(read.closed, true);
  // E a `user` do 2º turno sobrevive ao cursor.
  const next = readTurn(backend, "ses_a", read.last!, turnLimits());
  assert.equal(next.messages[0]!.content, "proximo");
});

test("s7a_invalid_rows_close_instead_of_open: janela só-inválida não devolve turno aberto", () => {
  // Linhas sem id/ts válidos não são consumíveis: a fatia fecha (nada a
  // enviar) em vez de devolver `closed=false` com `last=null` — o par que a
  // decisão 6 proíbe (nunca "avança zero" com o turno aberto).
  const backend = fakeBackend((sql: string): DbRow[] => {
    if (sql.includes("FROM message")) {
      return [
        { id: "", time_created: 1000, data: JSON.stringify({ role: "user" }) },
        { id: "m2", time_created: null, data: JSON.stringify({ role: "user" }) },
      ];
    }
    return [];
  });
  const read = readTurn(backend, "ses_a", { last_ts: 0, last_id: "" }, turnLimits());
  assert.equal(read.last, null);
  assert.equal(read.closed, true, "sem progresso possível: fecha em vez de dizer aberto");
  assert.equal(read.more, false);
});

// ---------------------------------------------------------------------------
// E4-S7c — split por teto de mensagens e de bytes; cabeçalho em toda fatia
// ---------------------------------------------------------------------------

/** Lê todas as fatias de um turno, drenando até esgotar (limites reais). */
function readAllSlices(
  backend: SqliteBackend,
  limits: Partial<import("../src/ingest/db.ts").TurnLimits> = {},
): import("../src/ingest/db.ts").TurnRead[] {
  const out: import("../src/ingest/db.ts").TurnRead[] = [];
  let cursor = { last_ts: 0, last_id: "" };
  for (let i = 0; i < 50; i++) {
    const t = readTurn(backend, "ses_a", cursor, {
      maxMessages: 60,
      maxBytes: MAX_SLICE_BYTES,
      closedByAge: true,
      ...limits,
    });
    if (t.messages.length === 0) break;
    out.push(t);
    if (!t.last) break;
    cursor = t.last;
    if (!t.more) break;
  }
  return out;
}

test("s7c_cap_sixty: turno com 130 msgs de conteúdo ⇒ 3 fatias (60/60/10)", () => {
  const { rows } = genTurns([{ opener: { text: "pedido" }, assistants: [{ count: 129 }] }]);
  const slices = readAllSlices(makeBackend(rows));
  assert.equal(slices.length, 3);
  assert.deepEqual(slices.map((s) => s.messages.length), [60, 60, 10]);
  assert.equal(slices[0]!.more, true);
  assert.equal(slices[1]!.more, true);
  assert.equal(slices[2]!.more, false);
});

test("s7c_cap_exact_no_false_more: 60 msgs + `user` seguinte ⇒ 1 fatia, more=false", () => {
  const { rows } = genTurns([
    { opener: { text: "pedido" }, assistants: [{ count: 59 }] },
    { opener: { text: "proximo" }, assistants: [{ count: 2 }] },
  ]);
  const first = readTurn(makeBackend(rows), "ses_a", { last_ts: 0, last_id: "" }, {
    maxMessages: 60,
    maxBytes: MAX_SLICE_BYTES,
    closedByAge: true,
  });
  assert.equal(first.messages.length, 60);
  assert.equal(first.more, false);
  assert.equal(first.closed, true);
});

test("s7c_cap_counts_content_only: 200 linhas, 60 com texto ⇒ 1 fatia", () => {
  const { rows } = genTurns([
    { opener: { text: "pedido" }, assistants: [{ count: 59 }], nonContent: [{ count: 140 }] },
  ]);
  const slices = readAllSlices(makeBackend(rows));
  assert.equal(slices.length, 1);
  assert.equal(slices[0]!.messages.length, 60);
});

test("s7c_byte_cap_splits: 3 msgs de 20 KB ⇒ 2 fatias, nenhuma acima de 49.152 B", () => {
  const { rows } = genTurns([
    {
      opener: { text: "pedido" },
      assistants: [{ bytes: 20 * 1024, count: 3 }],
    },
  ]);
  const backend = makeBackend(rows);
  const slices = readAllSlices(backend);
  assert.equal(slices.length, 2, "20 KB + 20 KB + cabeçalho estoura 48 KB");
  for (const s of slices) {
    const body = renderBody(s.messages, s.opener, s.isContinuation);
    assert.ok(utf8Bytes(body) <= MAX_SLICE_BYTES, `fatia de ${utf8Bytes(body)} B`);
  }
});

test("s7c_single_message_over_cap: 1 msg de 50 KB ⇒ 1 fatia, não pica a mensagem", () => {
  // Turno de UMA mensagem de 50 KB: a exceção da decisão 4 — a mensagem sozinha
  // passa do teto e entra inteira.
  const rows: FakeMsg[] = [
    {
      id: "msg_000",
      session_id: "ses_a",
      time_created: 1000,
      role: "user",
      texts: [textOfBytes(50 * 1024, 0)],
    },
  ];
  const slices = readAllSlices(makeBackend(rows));
  assert.equal(slices.length, 1);
  assert.equal(slices[0]!.messages.length, 1, "a mensagem grande entra inteira");
  assert.ok(slices[0]!.messages[0]!.content.length >= 50 * 1024);
});

test("s7c_single_message_over_cap_isolated: 50 KB sozinho na fatia 2 vai inteiro", () => {
  // Abridor pequeno + mensagem de 50 KB: a fatia 2 é a mensagem sozinha (com o
  // cabeçalho), e a mensagem NÃO é picada.
  const big = textOfBytes(50 * 1024, 1);
  const rows: FakeMsg[] = [
    { id: "msg_000", session_id: "ses_a", time_created: 1000, role: "user", texts: ["pedido"] },
    { id: "msg_001", session_id: "ses_a", time_created: 1001, role: "assistant", texts: [big] },
  ];
  const slices = readAllSlices(makeBackend(rows));
  assert.equal(slices.length, 2);
  assert.equal(slices[1]!.messages.length, 1);
  assert.equal(slices[1]!.messages[0]!.content, big, "mensagem inteira na 2ª fatia");
});

test("s7c_header_full_text: `user` de 5.000 chars entra integral na continuação", () => {
  const pedido = textOfBytes(5000, 0);
  const { rows } = genTurns([
    { opener: { text: pedido }, assistants: [{ bytes: 8, count: 130 }] },
  ]);
  const slices = readAllSlices(makeBackend(rows));
  assert.equal(slices.length, 3);
  for (const s of slices.slice(1)) {
    assert.equal(s.isContinuation, true);
    const body = renderBody(s.messages, s.opener, s.isContinuation);
    assert.ok(body.startsWith(`user: ${pedido}`), "cabeçalho integral, sem corte");
  }
});

test("s7c_header_every_slice: as fatias 2 e 3 contêm o `user`; a 1ª não repete", () => {
  const { rows } = genTurns([
    { opener: { text: "PEDIDO-UNICO" }, assistants: [{ bytes: 8, count: 129 }] },
  ]);
  const slices = readAllSlices(makeBackend(rows));
  assert.equal(slices.length, 3);
  const first = renderBody(slices[0]!.messages, slices[0]!.opener, slices[0]!.isContinuation);
  const second = renderBody(slices[1]!.messages, slices[1]!.opener, slices[1]!.isContinuation);
  const third = renderBody(slices[2]!.messages, slices[2]!.opener, slices[2]!.isContinuation);
  assert.equal(
    first.split("PEDIDO-UNICO").length - 1,
    1,
    "a 1ª fatia tem o pedido uma vez (é a própria mensagem)",
  );
  assert.ok(second.startsWith("user: PEDIDO-UNICO"), "2ª fatia leva o cabeçalho");
  assert.ok(third.startsWith("user: PEDIDO-UNICO"), "3ª fatia também leva o cabeçalho");
});

test("s7c_header_counts_toward_bytes: `user` 40 KB + 2 msgs de 20 KB ⇒ cabeçalho conta", () => {
  // Sem contar o cabeçalho, as DUAS mensagens de 20 KB caberiam juntas
  // (≈41 KB < 49.152) ⇒ 2 fatias. Contando, cada uma vai com o cabeçalho de
  // 40 KB (≈61 KB) ⇒ 3 fatias. É o `==3` que prova a contabilidade.
  const rows: FakeMsg[] = [
    { id: "msg_000", session_id: "ses_a", time_created: 1000, role: "user", texts: [textOfBytes(40 * 1024, 0)] },
    { id: "msg_001", session_id: "ses_a", time_created: 1001, role: "assistant", texts: [textOfBytes(20 * 1024, 1)] },
    { id: "msg_002", session_id: "ses_a", time_created: 1002, role: "assistant", texts: [textOfBytes(20 * 1024, 2)] },
  ];
  const slices = readAllSlices(makeBackend(rows));
  assert.equal(slices.length, 3, "o cabeçalho força uma fatia por mensagem");
  for (const s of slices) {
    const body = renderBody(s.messages, s.opener, s.isContinuation);
    assert.ok(utf8Bytes(body) < MAX_BODY_BYTES, `corpo ${utf8Bytes(body)} B < 64 KB`);
  }
  // A 2ª e a 3ª fatias levam o cabeçalho com os 40 KB integrais.
  assert.equal(utf8Bytes(renderBody(slices[1]!.messages, slices[1]!.opener, true)) > MAX_SLICE_BYTES, true);
});

test("s7c_spec_two_rows_header_admitted: `user` 40 KB + msg 20 KB ⇒ 61 KB aceito", () => {
  // O cenário literal da decisão 10: `[user]` + continuação `user+msg` = 61.459 B
  // > 49.152 (o teto de fatia) e ≤ 65.536 (o do servidor) ⇒ aceito inteiro.
  const rows: FakeMsg[] = [
    { id: "msg_000", session_id: "ses_a", time_created: 1000, role: "user", texts: [textOfBytes(40 * 1024, 0)] },
    { id: "msg_001", session_id: "ses_a", time_created: 1001, role: "assistant", texts: [textOfBytes(20 * 1024, 1)] },
  ];
  const slices = readAllSlices(makeBackend(rows));
  assert.equal(slices.length, 2);
  const cont = renderBodyWithinLimit(slices[1]!.messages, slices[1]!.opener, true);
  assert.equal(cont.truncatedChars, 0, "não trunca: cabe nos 64 KB");
  assert.ok(utf8Bytes(cont.body) > MAX_SLICE_BYTES, "acima do teto de fatia (exceção da decisão 4)");
  assert.ok(utf8Bytes(cont.body) <= MAX_BODY_BYTES, "abaixo do teto do servidor");
});

test("s7c_header_too_big_truncates: `user` 50 KB + msg 20 KB ⇒ cabeçalho truncado + log", async () => {
  const { statePath, cleanup } = tmpState();
  const lines: string[] = [];
  __setLogSink((l) => lines.push(l));
  try {
    const rows: FakeMsg[] = [
      { id: "msg_000", session_id: "ses_a", time_created: 1000, role: "user", texts: [textOfBytes(50 * 1024, 0)] },
      { id: "msg_001", session_id: "ses_a", time_created: 1001, role: "assistant", texts: [textOfBytes(20 * 1024, 1)] },
    ];
    const slices = readAllSlices(makeBackend(rows));
    const last = slices.at(-1)!;
    // A continuação precisa do cabeçalho: o corpo estouraria 64 KB ⇒ trunca.
    const rendered = renderBodyWithinLimit(last.messages, last.opener, true);
    assert.ok(rendered.truncatedChars > 0, "o cabeçalho foi truncado");
    assert.ok(utf8Bytes(rendered.body) <= MAX_BODY_BYTES, `corpo ${utf8Bytes(rendered.body)} B`);
    assert.match(rendered.body, /pedido truncado: \d+ chars/);

    // E a ROTINA emite o log do truncamento (a spec exige "log emitido").
    const { client } = stubClient(async () => ({ job_id: "j" }));
    await runIngest(rt(statePath, client, { batch_size: 60 }), makeBackend(rows), "ses_a", true);
    assert.ok(
      lines.some((l) => l.includes("corpo truncado")),
      "o truncamento é logado, nunca silencioso",
    );
  } finally {
    __setLogSink(null);
    cleanup();
  }
});

test("s7c_null_opener_body_never_exceeds_64k: turno sem `user` também respeita o teto", () => {
  // Decisão 2 admite turnos sem cabeçalho (sessão começa com assistant). Sem
  // abridor não há o que truncar no topo — mas a garantia de 65.536 B continua
  // absoluta, então o último recurso corta o FIM do corpo.
  const rows: FakeMsg[] = [
    { id: "msg_000", session_id: "ses_a", time_created: 1000, role: "assistant", texts: [textOfBytes(70 * 1024, 0)] },
  ];
  const slices = readAllSlices(makeBackend(rows));
  assert.equal(slices.length, 1);
  const rendered = renderBodyWithinLimit(slices[0]!.messages, slices[0]!.opener, false);
  assert.equal(slices[0]!.opener, null, "sem abridor");
  assert.ok(utf8Bytes(rendered.body) <= MAX_BODY_BYTES, `corpo ${utf8Bytes(rendered.body)} B`);
  assert.equal(rendered.truncatedChars, -1, "marcado como último recurso");
});

test("s7c_emoji_header_no_split_surrogate: o corte do cabeçalho não parte um par", () => {
  const emoji = "😀".repeat(11_500);
  const rows: FakeMsg[] = [
    { id: "msg_000", session_id: "ses_a", time_created: 1000, role: "user", texts: [emoji] },
    { id: "msg_001", session_id: "ses_a", time_created: 1001, role: "assistant", texts: [textOfBytes(19_519, 1)] },
  ];
  const slices = readAllSlices(makeBackend(rows));
  const last = slices.at(-1)!;
  const rendered = renderBodyWithinLimit(last.messages, last.opener, true);
  assert.ok(rendered.truncatedChars > 0);
  assert.ok(utf8Bytes(rendered.body) <= MAX_BODY_BYTES);
  // Nenhum lone surrogate no corpo: pares completos ou nenhum.
  for (let i = 0; i < rendered.body.length; i++) {
    const unit = rendered.body.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = rendered.body.charCodeAt(i + 1);
      assert.ok(next >= 0xdc00 && next <= 0xdfff, `high surrogate órfão na posição ${i}`);
      i += 1;
    } else {
      assert.ok(!(unit >= 0xdc00 && unit <= 0xdfff), `low surrogate órfão na posição ${i}`);
    }
  }
});

test("s7c_wired_body_never_exceeds_64k: o corpo ENVIADO pela rotina respeita o teto", async () => {
  const { statePath, cleanup } = tmpState();
  try {
    // 64 KB: a 1ª fatia é o cabeçalho truncado; a continuação cai no último
    // recurso. O que o CLIENTE recebe nunca passa de 65.536 B.
    const rows: FakeMsg[] = [
      { id: "msg_000", session_id: "ses_a", time_created: 1000, role: "user", texts: [textOfBytes(64 * 1024, 0)] },
      { id: "msg_001", session_id: "ses_a", time_created: 1001, role: "assistant", texts: [textOfBytes(64 * 1024, 1)] },
    ];
    const { client, calls } = stubClient(async () => ({ job_id: "j" }));
    await runIngest(rt(statePath, client, { batch_size: 60 }), makeBackend(rows), "ses_a", true);
    assert.ok(calls.length >= 1);
    for (const c of calls) {
      assert.ok(
        utf8Bytes(c.body) <= MAX_BODY_BYTES,
        `corpo enviado ${utf8Bytes(c.body)} B excede 65.536`,
      );
    }
  } finally {
    cleanup();
  }
});

test("s7c_body_never_exceeds_64k: varredura de tamanhos ⇒ todo corpo ≤ 65.536 B", () => {
  for (const kb of [1, 5, 20, 30, 40, 50, 64]) {
    const rows: FakeMsg[] = [
      { id: "msg_000", session_id: "ses_a", time_created: 1000, role: "user", texts: [textOfBytes(kb * 1024, 0)] },
      { id: "msg_001", session_id: "ses_a", time_created: 1001, role: "assistant", texts: [textOfBytes(kb * 1024, 1)] },
      { id: "msg_002", session_id: "ses_a", time_created: 1002, role: "assistant", texts: [textOfBytes(kb * 1024, 2)] },
    ];
    for (const s of readAllSlices(makeBackend(rows))) {
      const rendered = renderBodyWithinLimit(s.messages, s.opener, s.isContinuation);
      assert.ok(
        utf8Bytes(rendered.body) <= MAX_BODY_BYTES,
        `kb=${kb}: corpo ${utf8Bytes(rendered.body)} B excede 65.536`,
      );
    }
  }
});

test("s7c_utf8_bytes_not_chars: 40k units UTF-16 de emoji ⇒ medido em bytes", () => {
  // 20.000 emojis = 40.000 units UTF-16 = 80.000 bytes UTF-8. Com medição em
  // CHARS (40.000) o teto de 49.152 não dispararia; em BYTES, a 2ª fatia é
  // forçada. O split acontecer prova que a medição é em bytes.
  const emoji = "😀".repeat(20_000);
  assert.equal(emoji.length, 40_000, "chars/units UTF-16");
  assert.equal(utf8Bytes(emoji), 80_000, "bytes UTF-8");
  const rows: FakeMsg[] = [
    { id: "msg_000", session_id: "ses_a", time_created: 1000, role: "user", texts: ["pedido"] },
    { id: "msg_001", session_id: "ses_a", time_created: 1001, role: "assistant", texts: [emoji] },
  ];
  const slices = readAllSlices(makeBackend(rows));
  assert.equal(slices.length, 2, "em bytes, a mensagem não cabe junto do cabeçalho");
  // E a mensagem (com 80 KB) é admitida sozinha, inteira.
  assert.equal(slices[1]!.messages[0]!.content, emoji);
});

test("s7c_message_updated_sends_all_closed_slices: turno de 261 ⇒ 5 fatias no MESMO gatilho", async () => {
  const { statePath, cleanup } = tmpState();
  try {
    // 261 mensagens de conteúdo (o exemplo da spec): 60+60+60+60+21.
    const { rows } = genTurns([{ opener: { text: "pedido" }, assistants: [{ count: 260 }] }]);
    const backend = makeBackend(rows);
    const { client, calls } = stubClient(async () => ({ job_id: "j" }));
    // `drainAll = false` (message.updated): o laço continua enquanto `closed`.
    const outcomes = await runIngest(rt(statePath, client, { batch_size: 60 }), backend, "ses_a", false);
    assert.equal(calls.length, 5, "as 5 fatias saem na mesma sequência de passadas");
    assert.deepEqual(
      outcomes.filter((o) => o.sent).map((o) => o.msgs),
      [60, 60, 60, 60, 21],
    );
  } finally {
    cleanup();
  }
});

test("s7c_message_updated_stops_at_open_turn: turno aberto para o laço", async () => {
  const { statePath, cleanup } = tmpState();
  try {
    const { rows } = genTurns([
      { opener: { text: "p1" }, assistants: [{ count: 2 }] },
      { opener: { text: "p2" }, assistants: [{ count: 2 }] },
    ]);
    const { client, calls } = stubClient(async () => ({ job_id: "j" }));
    const outcomes = await runIngest(rt(statePath, client), makeBackend(rows), "ses_a", false);
    assert.equal(calls.length, 1, "só o 1º turno (fechado) sai");
    assert.equal(outcomes.at(-1)!.closed, false, "para na 1ª fatia aberta");
  } finally {
    cleanup();
  }
});

test("s7c_render_body_first_slice_no_opener_duplication: 1ª fatia não repete o abridor", () => {
  const opener: IngestMessage = { id: "u", role: "user", content: "pedido", time_created: 1 };
  const msgs: IngestMessage[] = [
    opener,
    { id: "a", role: "assistant", content: "ok", time_created: 2 },
  ];
  assert.equal(renderBody(msgs, opener, false), "user: pedido\n\nassistant: ok");
  assert.equal(renderBody(msgs.slice(1), opener, true), "user: pedido\n\nassistant: ok");
});

/** Backend fake com UMA sessão e seu projeto (vínculo `session→project`). */
function scopeBackend(
  session: { project_id: string; directory: string; worktree: string } | null,
  extraDirs: string[] = [],
): SqliteBackend {
  return fakeBackend((sql: string): DbRow[] => {
    if (sql.includes("FROM session")) {
      return session ? [{ ...session }] : [];
    }
    if (sql.includes("FROM project_directory")) {
      return extraDirs.map((directory) => ({ directory }));
    }
    return [];
  });
}

test("scope_lookup_found: sessão existente ⇒ worktree + directory", () => {
  const scope = lookupSessionScope(
    scopeBackend({ project_id: "p1", directory: "/ws", worktree: "/ws" }),
    "ses_a",
  );
  assert.equal(scope.found, true);
  assert.equal(scope.projectWorktree, "/ws");
  assert.equal(scope.sessionDirectory, "/ws");
});

test("scope_lookup_missing: sessão inexistente ⇒ found=false", () => {
  assert.equal(lookupSessionScope(scopeBackend(null), "ses_nope").found, false);
});

test("scope_lookup_db_error: banco ilegível ⇒ found=false (nunca lança)", () => {
  const bad: SqliteBackend = {
    query: () => {
      throw new Error("SQLITE_BUSY");
    },
    close: () => {},
  };
  assert.equal(lookupSessionScope(bad, "ses_a").found, false);
});

test("scope_lookup_time_created: projeta time_created no escopo", () => {
  const b = fakeBackend((sql: string): DbRow[] => {
    if (sql.includes("FROM session")) {
      return [
        {
          project_id: "p1",
          directory: "/ws",
          worktree: "/ws",
          time_created: 7,
        },
      ];
    }
    return [];
  });
  assert.equal(lookupSessionScope(b, "ses_a").timeCreated, 7);
});

test("scope_lookup_time_missing: sem time_created ⇒ 0", () => {
  const b = fakeBackend((sql: string): DbRow[] => {
    if (sql.includes("FROM session")) {
      return [{ project_id: "p1", directory: "/ws", worktree: "/ws" }];
    }
    return [];
  });
  assert.equal(lookupSessionScope(b, "ses_a").timeCreated, 0);
});

test("scope_belongs_pure: decisão de pertencimento sem backend", () => {
  const base = {
    found: true,
    projectWorktree: "/ws",
    sessionDirectory: "/ws",
    extraDirectories: [],
    timeCreated: 0,
  };
  assert.equal(scopeBelongsToWorkspace(base, "/ws"), true);
  assert.equal(
    scopeBelongsToWorkspace({ ...base, projectWorktree: "/other", sessionDirectory: "/other" }, "/ws"),
    false,
  );
  // Caso órfão: `found` mas nenhuma âncora não-vazia ⇒ false. Nenhum backend
  // é tocado (a função é pura).
  assert.equal(
    scopeBelongsToWorkspace(
      { ...base, projectWorktree: "", sessionDirectory: "", extraDirectories: [] },
      "/ws",
    ),
    false,
  );
});

test("scope_belongs_blank_anchor: âncora só de espaço não conta", () => {
  // Um branco resolvido contra o cwd não pode virar "pertence" (o `kilo.db`
  // grava caminho absoluto ou `""`).
  const scope = {
    found: true,
    projectWorktree: "",
    sessionDirectory: "   ",
    extraDirectories: [" "],
    timeCreated: 0,
  };
  assert.equal(scopeBelongsToWorkspace(scope, process.cwd()), false);
});

test("scope_belongs_same: vínculo dentro do workspace ⇒ true", () => {
  const b = scopeBackend({ project_id: "p1", directory: "/ws", worktree: "/ws" });
  assert.equal(sessionBelongsToWorkspace(b, "ses_a", "/ws"), true);
});

test("scope_belongs_nested: sessão em subdir do workspace ⇒ true", () => {
  const b = scopeBackend({ project_id: "p1", directory: "/ws/sub", worktree: "/ws" });
  assert.equal(sessionBelongsToWorkspace(b, "ses_a", "/ws"), true);
});

test("scope_belongs_extra_dir: worktree secundária dentro do workspace ⇒ true", () => {
  const b = scopeBackend(
    { project_id: "p1", directory: "/elsewhere", worktree: "/elsewhere" },
    ["/ws/wt-1"],
  );
  assert.equal(sessionBelongsToWorkspace(b, "ses_a", "/ws"), true);
});

test("scope_rejects_other: sessão de OUTRO workspace ⇒ false", () => {
  const b = scopeBackend({
    project_id: "p2",
    directory: "/other/repo",
    worktree: "/other/repo",
  });
  assert.equal(sessionBelongsToWorkspace(b, "ses_x", "/ws"), false);
});

test("scope_rejects_prefix: /ws-evil NÃO casa /ws (sem prefixo ingênuo)", () => {
  const b = scopeBackend({
    project_id: "pe",
    directory: "/ws-evil",
    worktree: "/ws-evil",
  });
  assert.equal(sessionBelongsToWorkspace(b, "ses_evil", "/ws"), false);
});

test("scope_rejects_missing: sessão inexistente ⇒ false (fail-closed)", () => {
  assert.equal(sessionBelongsToWorkspace(scopeBackend(null), "ses_nope", "/ws"), false);
});

// ---------------------------------------------------------------------------
// Listagem do workspace (`--ingest --all`: mais antiga primeiro)
// ---------------------------------------------------------------------------

/**
 * Fake para `listWorkspaceSessions`: a query principal é `FROM session` (com
 * subquery `FROM project_directory` embutida — por isso `session` é checado
 * primeiro) e a dedicada de secundárias é `FROM project_directory` com LIKE.
 */
function listBackend(
  sessions: Array<{
    id: string;
    project_id: string;
    directory: string;
    worktree: string;
    time_created: number;
  }>,
  inWsProjectIds: string[] = [],
): SqliteBackend {
  return fakeBackend((sql: string): DbRow[] => {
    if (sql.includes("FROM session")) return sessions.map((s) => ({ ...s }));
    if (sql.includes("FROM project_directory")) {
      return inWsProjectIds.map((project_id) => ({ project_id }));
    }
    return [];
  });
}

test("list_oldest_first: ordena por time_created ASC (desempate por id)", () => {
  const b = listBackend([
    { id: "ses_new", project_id: "p", directory: "/ws", worktree: "/ws", time_created: 300 },
    { id: "ses_old", project_id: "p", directory: "/ws", worktree: "/ws", time_created: 100 },
    { id: "ses_mid", project_id: "p", directory: "/ws", worktree: "/ws", time_created: 200 },
  ]);
  assert.deepEqual(
    listWorkspaceSessions(b, "/ws").map((s) => s.id),
    ["ses_old", "ses_mid", "ses_new"],
  );
});

test("list_time_created_numeric_string: string numérica ordena como número", () => {
  // Paridade de coerção (§11): "7" vale 7 no caminho de `--all`/`recent`,
  // igual ao caminho de ids (`scope_lookup_time_created`).
  const b = fakeBackend((sql: string): DbRow[] => {
    if (sql.includes("FROM session")) {
      return [
        { id: "ses_str", project_id: "p", directory: "/ws", worktree: "/ws", time_created: "7" },
        { id: "ses_num", project_id: "p", directory: "/ws", worktree: "/ws", time_created: 3 },
      ];
    }
    return [];
  });
  assert.deepEqual(
    listWorkspaceSessions(b, "/ws").map((s) => [s.id, s.timeCreated]),
    [
      ["ses_num", 3],
      ["ses_str", 7],
    ],
  );
});

test("list_excludes_other_workspace: sessão alheia nunca entra", () => {
  const b = listBackend([
    { id: "ses_own", project_id: "p", directory: "/ws", worktree: "/ws", time_created: 1 },
    {
      id: "ses_out",
      project_id: "q",
      directory: "/other/repo",
      worktree: "/other/repo",
      time_created: 0,
    },
  ]);
  assert.deepEqual(
    listWorkspaceSessions(b, "/ws").map((s) => s.id),
    ["ses_own"],
  );
});

test("list_rejects_prefix: /ws-evil não entra em /ws", () => {
  const b = listBackend([
    {
      id: "ses_evil",
      project_id: "pe",
      directory: "/ws-evil",
      worktree: "/ws-evil",
      time_created: 1,
    },
  ]);
  assert.deepEqual(listWorkspaceSessions(b, "/ws"), []);
});

test("list_includes_nested: subdir do workspace entra", () => {
  const b = listBackend([
    { id: "ses_sub", project_id: "p", directory: "/ws/sub", worktree: "/ws", time_created: 1 },
  ]);
  assert.deepEqual(
    listWorkspaceSessions(b, "/ws").map((s) => s.id),
    ["ses_sub"],
  );
});

test("list_secondary_dir_js_verifies: LIKE é pré-filtro; isPathInside decide", () => {
  // A query dedicada devolve candidatas "que casam no LIKE"; a decisão final é
  // em JS. `/ws/../evil` resolve para `/evil` ⇒ fora. `/ws/wt-1` ⇒ dentro.
  const sessions = [
    { id: "ses_evil", project_id: "p-evil", directory: "/elsewhere", worktree: "/elsewhere", time_created: 1 },
    { id: "ses_ok", project_id: "p-ok", directory: "/elsewhere", worktree: "/elsewhere", time_created: 2 },
  ];
  const b = fakeBackend((sql: string): DbRow[] => {
    if (sql.includes("FROM session")) return sessions.map((s) => ({ ...s }));
    if (sql.includes("FROM project_directory")) {
      return [
        { project_id: "p-evil", directory: "/ws/../evil" },
        { project_id: "p-ok", directory: "/ws/wt-1" },
      ];
    }
    return [];
  });
  assert.deepEqual(
    listWorkspaceSessions(b, "/ws").map((s) => s.id),
    ["ses_ok"],
    "só a secundária realmente dentro entra",
  );
});

test("list_db_error: banco ilegível ⇒ [] (nunca lança)", () => {
  const bad: SqliteBackend = {
    query: () => {
      throw new Error("SQLITE_BUSY");
    },
    close: () => {},
  };
  assert.deepEqual(listWorkspaceSessions(bad, "/ws"), []);
});

// ---------------------------------------------------------------------------

/** Espera uma condição virar verdadeira (para efeitos em background). */
async function waitFor(pred: () => boolean, timeoutMs = 1000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor: timeout");
    await new Promise((r) => setTimeout(r, 5));
  }
}
