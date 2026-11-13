/**
 * E4-S6b — resolução de alvos da ingestão manual (`ingest/targets.ts`).
 *
 * Fase **tudo-ou-nada**: a seleção vira uma lista ordenada de sessões elegíveis
 * do workspace ou um conjunto completo de erros — nunca um lote parcial. Usa os
 * fakes de `ingest/db.ts` (nenhum banco real).
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  compareSessionsOldestFirst,
  fakeBackend,
  type DbRow,
  type SqliteBackend,
} from "../src/ingest/db.ts";
import {
  resolveIngestTargets,
  type IngestSelection,
} from "../src/ingest/targets.ts";

interface Row {
  id: string;
  project_id: string;
  directory: string;
  worktree: string;
  time_created: number | string;
}

/**
 * Backend fake para `targets.ts`: responde ao lookup por id (`WHERE s.id = ?`,
 * com `time_created` projetado), à listagem (`FROM session`) e à busca de
 * diretórios secundários do projeto (`FROM project_directory WHERE project_id`).
 * A subquery de `project_directory` com LIKE (listagem) responde `[]`.
 */
function targetsBackend(
  rows: Row[],
  extraDirs: Record<string, string[]> = {},
): SqliteBackend {
  const byId = new Map(rows.map((r) => [r.id, r]));
  return fakeBackend((sql: string, params: unknown[]): DbRow[] => {
    if (sql.includes("FROM session")) {
      if (sql.includes("s.id = ?")) {
        const r = byId.get(params[0] as string);
        return r ? [{ ...r }] : [];
      }
      return rows.map((r) => ({ ...r }));
    }
    if (sql.includes("FROM project_directory")) {
      if (!sql.includes("LIKE") && typeof params[0] === "string") {
        return (extraDirs[params[0]] ?? []).map((directory) => ({ directory }));
      }
      return [];
    }
    return [];
  });
}

function row(
  id: string,
  time_created: number | string,
  directory = "/ws",
  project_id = "p",
): Row {
  return { id, project_id, directory, worktree: directory, time_created };
}

const ids = (r: { targets: Array<{ id: string }> }): string[] =>
  r.targets.map((t) => t.id);

/** Abort deve ser `{ ok:false, errors }` — sem alvos e SEM notes (§6). */
function assertAbort(r: unknown, re: RegExp): string[] {
  assert.equal((r as { ok: boolean }).ok, false);
  assert.equal("targets" in (r as object), false, "sem alvos no abort");
  assert.equal("notes" in (r as object), false, "sem notes no abort");
  const errors = (r as { errors: string[] }).errors;
  assert.ok(errors.length > 0);
  assert.match(errors[0]!, re);
  return errors;
}

// --- comparador -------------------------------------------------------------

test("compare_sessions_oldest_first: sinal correto e 0 no empate total", () => {
  const a = { id: "ses_a", timeCreated: 100 };
  const b = { id: "ses_b", timeCreated: 200 };
  assert.ok(compareSessionsOldestFirst(a, b) < 0, "menor ts primeiro");
  assert.ok(compareSessionsOldestFirst(b, a) > 0, "maior ts depois");
  // Desempate por id.
  const c = { id: "ses_c", timeCreated: 100 };
  assert.ok(compareSessionsOldestFirst(a, c) < 0, "id ASC no empate de ts");
  // Empate TOTAL ⇒ 0 (comparador próprio, §4).
  assert.equal(
    compareSessionsOldestFirst({ ...a }, { ...a }),
    0,
    "ts e id iguais ⇒ 0",
  );
});

// --- all --------------------------------------------------------------------

test("targets_all_sorted: 3 sessões fora de ordem ⇒ ascendente", () => {
  const b = targetsBackend([row("ses_new", 300), row("ses_old", 100), row("ses_mid", 200)]);
  const r = resolveIngestTargets(b, "/ws", { kind: "all" });
  assert.equal(r.ok, true);
  assert.deepEqual(ids(r as { targets: Array<{ id: string }> }), [
    "ses_old",
    "ses_mid",
    "ses_new",
  ]);
});

test("targets_all_empty: nenhuma sessão ⇒ ok:false, um erro", () => {
  const r = resolveIngestTargets(targetsBackend([]), "/ws", { kind: "all" });
  const e = assertAbort(r, /nenhuma sessão do workspace \/ws/);
  assert.equal(e.length, 1);
});

// --- recent -----------------------------------------------------------------

test("targets_recent_one: count 1 ⇒ só a mais nova", () => {
  const b = targetsBackend([
    row("ses_1", 100),
    row("ses_2", 200),
    row("ses_3", 300),
    row("ses_4", 400),
    row("ses_5", 500),
  ]);
  const r = resolveIngestTargets(b, "/ws", { kind: "recent", count: 1 });
  assert.equal(r.ok, true);
  assert.deepEqual(ids(r as { targets: Array<{ id: string }> }), ["ses_5"]);
});

test("targets_recent_window: count 3 ⇒ exatamente as 3 mais novas, ascendente", () => {
  const b = targetsBackend([
    row("ses_1", 100),
    row("ses_2", 200),
    row("ses_3", 300),
    row("ses_4", 400),
    row("ses_5", 500),
  ]);
  const r = resolveIngestTargets(b, "/ws", { kind: "recent", count: 3 });
  assert.equal(r.ok, true);
  assert.deepEqual(
    ids(r as { targets: Array<{ id: string }> }),
    ["ses_3", "ses_4", "ses_5"],
    "janela mais nova (slice(-count)), não slice(0,count)",
  );
});

test("targets_recent_clamp: count 9 com 2 sessões ⇒ 2 alvos + note", () => {
  const b = targetsBackend([row("ses_1", 100), row("ses_2", 200)]);
  const r = resolveIngestTargets(b, "/ws", { kind: "recent", count: 9 });
  assert.equal(r.ok, true);
  const ok = r as { targets: Array<{ id: string }>; notes: string[] };
  assert.deepEqual(ok.targets.map((t) => t.id), ["ses_1", "ses_2"]);
  assert.equal(ok.notes.length, 1);
  assert.match(ok.notes[0]!, /recent~9 ajustado para 2 sessão\(ões\) disponível\(is\)/);
});

test("targets_recent_empty: nenhuma sessão ⇒ ok:false", () => {
  const r = resolveIngestTargets(targetsBackend([]), "/ws", { kind: "recent", count: 2 });
  const e = assertAbort(r, /nenhuma sessão do workspace \/ws/);
  assert.equal(e.length, 1);
});

// --- ids --------------------------------------------------------------------

test("targets_ids_sorted_oldest_first: permutação de 3 ⇒ cronológica", () => {
  const b = targetsBackend([row("new", 300), row("old", 100), row("mid", 200)]);
  const r = resolveIngestTargets(b, "/ws", {
    kind: "ids",
    ids: ["new", "old", "mid"],
  });
  assert.equal(r.ok, true);
  assert.deepEqual(ids(r as { targets: Array<{ id: string }> }), [
    "old",
    "mid",
    "new",
  ]);
});

test("targets_ids_tie_breaks_by_id: ts igual ⇒ id ASC", () => {
  const b = targetsBackend([row("ses_b", 100), row("ses_a", 100)]);
  const r = resolveIngestTargets(b, "/ws", {
    kind: "ids",
    ids: ["ses_b", "ses_a"],
  });
  assert.equal(r.ok, true);
  assert.deepEqual(ids(r as { targets: Array<{ id: string }> }), ["ses_a", "ses_b"]);
});

test("targets_ids_dedup: [a, a, b] ⇒ 2 alvos", () => {
  const b = targetsBackend([row("ses_a", 1), row("ses_b", 2)]);
  const r = resolveIngestTargets(b, "/ws", {
    kind: "ids",
    ids: ["ses_a", "ses_a", "ses_b"],
  });
  assert.equal(r.ok, true);
  assert.deepEqual(ids(r as { targets: Array<{ id: string }> }), ["ses_a", "ses_b"]);
});

test("targets_ids_dedup_invalid_once: duplicado inválido emite um erro", () => {
  const r = resolveIngestTargets(targetsBackend([]), "/ws", {
    kind: "ids",
    ids: ["nope", "nope"],
  });
  assert.equal(r.ok, false);
  const e = (r as { errors: string[] }).errors;
  assert.equal(e.length, 1);
  assert.match(e[0]!, /sessão nope não existe/);
});

test("targets_ids_missing_fails_all: [ok, nope] ⇒ sem alvos", () => {
  const b = targetsBackend([row("ses_ok", 1)]);
  const r = resolveIngestTargets(b, "/ws", {
    kind: "ids",
    ids: ["ses_ok", "nope"],
  });
  assertAbort(r, /sessão nope não existe/);
});

test("targets_ids_missing_fails_all_invalid_first: [nope, ok] ⇒ sem alvos", () => {
  const b = targetsBackend([row("ses_ok", 1)]);
  const r = resolveIngestTargets(b, "/ws", {
    kind: "ids",
    ids: ["nope", "ses_ok"],
  });
  const e = assertAbort(r, /sessão nope não existe/);
  assert.equal(e.length, 1, "o erro cita o inválido primeiro");
});

test("targets_ids_empty_selection: ids vazio ⇒ ok:false (nenhum alvo elegível)", () => {
  const r = resolveIngestTargets(targetsBackend([row("ses_1", 1)]), "/ws", {
    kind: "ids",
    ids: [],
  });
  assertAbort(r, /nenhuma sessão/);
});

test("targets_recent_invalid_count: count < 1 nunca devolve a lista inteira", () => {
  const b = targetsBackend([row("ses_1", 100), row("ses_2", 200)]);
  for (const count of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    const r = resolveIngestTargets(b, "/ws", { kind: "recent", count });
    assertAbort(r, /recent~.* inválido/);
  }
});

test("targets_ids_foreign_fails_all: [ok, alheia] ⇒ sem alvos", () => {
  const b = targetsBackend([
    row("ses_ok", 1),
    row("ses_out", 2, "/other/repo", "proj-other"),
  ]);
  const r = resolveIngestTargets(b, "/ws", {
    kind: "ids",
    ids: ["ses_ok", "ses_out"],
  });
  const e = assertAbort(r, /ses_out não pertence ao workspace \/ws/);
  assert.equal(e.length, 1);
});

test("targets_ids_reports_all_errors: 2 inválidos ⇒ 2 erros na ordem do argv", () => {
  const r = resolveIngestTargets(targetsBackend([]), "/ws", {
    kind: "ids",
    ids: ["zeta", "alfa"],
  });
  const e = assertAbort(r, /sessão zeta não existe/);
  assert.equal(e.length, 2);
  assert.deepEqual(
    e.map((m) => m.match(/sessão (\S+) /)?.[1]),
    ["zeta", "alfa"],
  );
});

test("targets_ids_db_error: backend lança ⇒ ok:false (nunca lança)", () => {
  const bad: SqliteBackend = {
    query: () => {
      throw new Error("SQLITE_BUSY");
    },
    close: () => {},
  };
  const r = resolveIngestTargets(bad, "/ws", { kind: "ids", ids: ["ses_a"] });
  assertAbort(r, /sessão ses_a não existe/);
});

test("targets_ids_numeric_time_created_string: \"7\" ⇒ timeCreated 7 (e ordena como número)", () => {
  // Valor E ordem: com coerção ausente o `"7"` viraria `0` e iria primeiro;
  // com comparação lexicográfica `"7"` viria depois de `10`. O esperado é 3, 7.
  const b = targetsBackend([row("ses_a", "7"), row("ses_b", 3)]);
  const r = resolveIngestTargets(b, "/ws", {
    kind: "ids",
    ids: ["ses_a", "ses_b"],
  });
  assert.equal(r.ok, true);
  const targets = (r as { targets: Array<{ id: string; timeCreated: number }> })
    .targets;
  assert.deepEqual(
    targets.map((t) => [t.id, t.timeCreated]),
    [
      ["ses_b", 3],
      ["ses_a", 7],
    ],
  );
});

// --- pertencimento ----------------------------------------------------------

test("targets_membership_secondary_dir: âncora só em extraDirectories ⇒ pertence", () => {
  const b = targetsBackend(
    [{ id: "ses_a", project_id: "p1", directory: "/elsewhere", worktree: "/elsewhere", time_created: 1 }],
    { p1: ["/ws/wt-1"] },
  );
  const r = resolveIngestTargets(b, "/ws", { kind: "ids", ids: ["ses_a"] });
  assert.equal(r.ok, true);
  assert.deepEqual(ids(r as { targets: Array<{ id: string }> }), ["ses_a"]);
});

test("targets_membership_empty_scope: found sem âncoras ⇒ não pertence", () => {
  const b = targetsBackend([
    { id: "ses_a", project_id: "", directory: "", worktree: "", time_created: 1 },
  ]);
  const r = resolveIngestTargets(b, "/ws", { kind: "ids", ids: ["ses_a"] });
  assertAbort(r, /não pertence/);
});

// Type-level guard: `resolveIngestTargets` aceita as três formas da união.
const _selectionTypes: IngestSelection[] = [
  { kind: "ids", ids: ["a"] },
  { kind: "recent", count: 1 },
  { kind: "all" },
];
void _selectionTypes;
