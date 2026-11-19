/**
 * E3a-S6a — CLI standalone + decisões de delta: sentinela (`graph-ready`),
 * guarda de ancestralidade, removidos no incremental, paridade de config (§7) e
 * trava cross-process.
 *
 * Unit: git/runner/client/estado stubados (sem spawn real nem rede). A única
 * exceção é `cli_lock_serializes_two_procs`, que usa spawn REAL de dois processos
 * (o `O_EXCL` é o comportamento sob teste).
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { main, parseArgs, runCli } from "../src/cli.ts";
import { fakeBackend } from "../src/ingest/db.ts";
import type { CollectRuntime, CollectState } from "../src/hooks/collect.ts";
import { collectCode } from "../src/hooks/collect.ts";
import { CONFIG_STATE_REL_PATH, READY_REL_PATH } from "../src/config.ts";
import type { GitPort } from "../src/index/git.ts";
import type { IndexerEvent, SyncResult } from "../src/types.ts";

const dirs: string[] = [];
function tmpDir(prefix = "graph-cli-"): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const EMPTY_SYNC: SyncResult = { upserted: 1, deleted: 0, changed: 1, skipped: 0 };

function chunkEvent(file: string, symbol: string): IndexerEvent {
  return {
    event: "chunk_emitted",
    payload: {
      chunk_id: `${file}#${symbol}`,
      chunk_kind: "Symbol",
      file,
      language: "rust",
      symbol_id: symbol,
      start_line: 1,
      end_line: 2,
      chunk_md5: `md5-${file}-${symbol}`,
      text: "fn x() {}",
    },
  };
}

/** Git fake (sem spawn): repo, head e ancestralidade controlados. */
function fakeGit(over: Partial<GitPort> = {}): GitPort {
  return {
    isRepo: () => true,
    head: () => "HEAD_SHA",
    isAncestor: () => true,
    deletedFiles: () => [],
    hooksDir: () => "/repo/.git/hooks",
    ...over,
  };
}

/** Estado em memória (manifest). */
function memState(initial: {
  files: string[];
  last_git_head?: string | null;
}): CollectState & { saved: Array<{ files: string[]; head: string | null }> } {
  const saved: Array<{ files: string[]; head: string | null }> = [];
  return {
    saved,
    load: () => ({
      files: initial.files,
      last_git_head: initial.last_git_head ?? null,
    }),
    save: (files, head) => void saved.push({ files, head }),
  };
}

/** Runtime de coleta com fakes; captura o que for preciso. */
function runtime(over: Partial<CollectRuntime> = {}): CollectRuntime {
  return {
    cfg: { enabled: true, indexer_bin: "/fake/indexer" },
    repoRoot: "/repo",
    identity: { workspace: "ws", program: "default" },
    client: { syncCode: async () => EMPTY_SYNC },
    run: async () => ({
      events: [chunkEvent("src/a.rs", "a1")],
      skipped: false,
    }),
    ...over,
  };
}

// --- parseArgs -------------------------------------------------------------

test("parseArgs_workspace_required: sem --workspace ⇒ erro", () => {
  const p = parseArgs([]);
  assert.ok("error" in p);
});

test("parseArgs_defaults_auto: modo default = auto", () => {
  const p = parseArgs(["--workspace", "/w"]);
  assert.ok(!("error" in p));
  assert.equal((p as { mode: string }).mode, "auto");
});

test("parseArgs_invalid_mode: --mode xyz ⇒ erro", () => {
  const p = parseArgs(["--workspace", "/w", "--mode", "xyz"]);
  assert.ok("error" in p);
});

test("parseArgs_source: --source post-merge é lido", () => {
  const p = parseArgs(["--workspace", "/w", "--source", "post-merge"]);
  assert.equal((p as { source?: string }).source, "post-merge");
});

test("parseArgs_ingest_single: --ingest lê um session_id", () => {
  const p = parseArgs(["--workspace", "/w", "--ingest", "ses_abc123"]);
  assert.ok(!("error" in p));
  assert.deepEqual((p as { ingest?: unknown }).ingest, {
    kind: "ids",
    ids: ["ses_abc123"],
  });
});

test("parseArgs_ingest_multi: --ingest repetido acumula ids", () => {
  const p = parseArgs([
    "--workspace",
    "/w",
    "--ingest",
    "ses_a",
    "--ingest",
    "ses_b",
  ]);
  assert.ok(!("error" in p));
  assert.deepEqual((p as { ingest?: unknown }).ingest, {
    kind: "ids",
    ids: ["ses_a", "ses_b"],
  });
});

test("parseArgs_ingest_all: --ingest --all marca lote total", () => {
  const p = parseArgs(["--workspace", "/w", "--ingest", "--all"]);
  assert.ok(!("error" in p));
  assert.deepEqual((p as { ingest?: unknown }).ingest, { kind: "all" });
  // `--all` duplicado é erro (§5) — o segundo caso do teste antigo migra.
  const q = parseArgs(["--workspace", "/w", "--all", "--ingest", "--all"]);
  assert.ok("error" in q);
  assert.match((q as { error: string }).error, /apenas um --all/);
});

test("parseArgs_ingest_list: --ingest consome todos os tokens até o próximo --*", () => {
  const p = parseArgs(["--workspace", "/w", "--ingest", "a", "b", "c"]);
  assert.ok(!("error" in p));
  assert.deepEqual((p as { ingest?: unknown }).ingest, {
    kind: "ids",
    ids: ["a", "b", "c"],
  });
});

test("parseArgs_ingest_list_stops_at_flag: lista para no próximo --*", () => {
  const p = parseArgs([
    "--workspace",
    "/w",
    "--ingest",
    "a",
    "b",
    "--mode",
    "full",
  ]);
  assert.ok(!("error" in p));
  assert.deepEqual((p as { ingest?: unknown }).ingest, {
    kind: "ids",
    ids: ["a", "b"],
  });
  assert.equal((p as { mode: string }).mode, "full");
});

test("parseArgs_ingest_list_repeated: flag repetida acumula a lista", () => {
  const p = parseArgs([
    "--workspace",
    "/w",
    "--ingest",
    "a",
    "b",
    "--ingest",
    "c",
  ]);
  assert.ok(!("error" in p));
  assert.deepEqual((p as { ingest?: unknown }).ingest, {
    kind: "ids",
    ids: ["a", "b", "c"],
  });
});

test("parseArgs_ingest_recent: recent e recent~N (N = TOTAL de sessões)", () => {
  const cases: Array<[string, number]> = [
    ["recent", 1],
    ["recent~1", 1],
    ["recent~3", 3],
    ["recent~01", 1],
    ["recent~007", 7],
  ];
  for (const [tok, count] of cases) {
    const p = parseArgs(["--workspace", "/w", "--ingest", tok]);
    assert.ok(!("error" in p), tok);
    assert.deepEqual((p as { ingest?: unknown }).ingest, {
      kind: "recent",
      count,
    });
  }
});

test("parseArgs_ingest_recent_zero_invalid: recent~0 é erro (n ≥ 1)", () => {
  const p = parseArgs(["--workspace", "/w", "--ingest", "recent~0"]);
  assert.ok("error" in p);
  assert.match((p as { error: string }).error, /recent~N inválido/);
});

test("parseArgs_ingest_recent_invalid: formas recent~ inválidas são erro", () => {
  for (const tok of [
    "recent~",
    "recent~abc",
    "recent~-1",
    "recent~3x",
    "recent~99999999999999999999",
  ]) {
    const p = parseArgs(["--workspace", "/w", "--ingest", tok]);
    assert.ok("error" in p, tok);
    assert.match((p as { error: string }).error, /recent~N inválido/, tok);
  }
});

test("parseArgs_ingest_recent_twice: dois recent[~N] ⇒ erro", () => {
  for (const args of [
    ["--ingest", "recent~2", "recent~3"],
    ["--ingest", "recent", "recent"],
  ]) {
    const p = parseArgs(["--workspace", "/w", ...args]);
    assert.ok("error" in p, args.join(" "));
    assert.match(
      (p as { error: string }).error,
      /apenas um recent\[~N\]/,
      args.join(" "),
    );
  }
});

test("parseArgs_ingest_all_twice: --all duplicado ⇒ erro", () => {
  for (const args of [
    ["--ingest", "--all", "--all"],
    ["--all", "--ingest", "--all"],
  ]) {
    const p = parseArgs(["--workspace", "/w", ...args]);
    assert.ok("error" in p, args.join(" "));
    assert.match((p as { error: string }).error, /apenas um --all/);
  }
});

test("parseArgs_ingest_exclusive: combinações de seletores ⇒ erro", () => {
  const cases = [
    ["--ingest", "ses_a", "--ingest", "recent"],
    ["--ingest", "ses_a", "--ingest", "--all"],
    ["--ingest", "recent", "--ingest", "--all"],
    ["--ingest", "ses_a", "recent", "--all"],
  ];
  for (const args of cases) {
    const p = parseArgs(["--workspace", "/w", ...args]);
    assert.ok("error" in p, args.join(" "));
    assert.match((p as { error: string }).error, /apenas um seletor/);
  }
});

test("parseArgs_ingest_cross_flag_accumulation: --ingest a --ingest recent ⇒ erro", () => {
  const p = parseArgs([
    "--workspace",
    "/w",
    "--ingest",
    "a",
    "--ingest",
    "recent",
  ]);
  assert.ok("error" in p);
  assert.match((p as { error: string }).error, /apenas um seletor/);
});

test("parseArgs_ingest_equals_form: --ingest=<valor> é erro explícito", () => {
  for (const args of [
    ["--ingest=ses_a"],
    ["--workspace", "/w", "--ingest=ses_a"],
    ["--workspace", "/w", "--mode", "auto", "--ingest=ses_a"],
  ]) {
    const p = parseArgs(args);
    assert.ok("error" in p, args.join(" "));
    assert.match(
      (p as { error: string }).error,
      /não aceita a forma --ingest=/,
      args.join(" "),
    );
  }
});

test("parseArgs_ingest_prefix_collision: recent-like inválido precede a busca por id", () => {
  for (const tok of ["recently", "recent_x"]) {
    const p = parseArgs(["--workspace", "/w", "--ingest", tok]);
    assert.ok("error" in p, tok);
    assert.match((p as { error: string }).error, /recent~N inválido/, tok);
  }
});

test("parseArgs_ingest_all_with_trailing_id: token após --all ⇒ erro", () => {
  const p = parseArgs(["--workspace", "/w", "--ingest", "--all", "ses_x"]);
  assert.ok("error" in p);
  assert.match((p as { error: string }).error, /token inesperado após --all: ses_x/);
});

test("parseArgs_ingest_blank_in_window: token branco na janela ⇒ erro", () => {
  const p = parseArgs(["--workspace", "/w", "--ingest", "a", "  "]);
  assert.ok("error" in p);
  assert.match((p as { error: string }).error, /session_id vazio/);
});

test("parseArgs_ingest_blank_outside_ignored: token branco fora da janela ⇒ ignorado", () => {
  const p = parseArgs(["--workspace", "/w", "  ", "--mode", "auto"]);
  assert.ok(!("error" in p));
  assert.equal((p as { workspace: string }).workspace, "/w");
});

test("parseArgs_ingest_lone_dashdash: -- encerra a janela; resto é ignorado", () => {
  const p = parseArgs(["--workspace", "/w", "--ingest", "a", "--", "b"]);
  assert.ok(!("error" in p));
  assert.deepEqual((p as { ingest?: unknown }).ingest, {
    kind: "ids",
    ids: ["a"],
  });
});

test("parseArgs_ingest_single_dash_is_id: -a é id dentro da janela", () => {
  const p = parseArgs(["--workspace", "/w", "--ingest", "-a"]);
  assert.ok(!("error" in p));
  assert.deepEqual((p as { ingest?: unknown }).ingest, {
    kind: "ids",
    ids: ["-a"],
  });
});

test("parseArgs_ingest_workspace_error_wins: erro de fim de parse perde para !workspace", () => {
  // `--ingest a --all` ⇒ exclusividade é erro de FIM de parse.
  const p = parseArgs(["--ingest", "a", "--all"]);
  assert.ok("error" in p);
  assert.match((p as { error: string }).error, /--workspace é obrigatório/);
});

test("parseArgs_ingest_inline_error_beats_workspace: erro inline vence !workspace", () => {
  const cases = [
    ["--ingest", ""],
    ["--ingest", "recent~0"],
    ["--ingest", "recent", "recent"],
    ["--all", "--all", "--ingest", "a"],
  ];
  for (const args of cases) {
    const p = parseArgs(args);
    assert.ok("error" in p, args.join(" "));
    assert.doesNotMatch(
      (p as { error: string }).error,
      /--workspace é obrigatório/,
      args.join(" "),
    );
  }
});

test("parseArgs_ingest_all_needs_ingest: --all sozinho ⇒ erro", () => {
  assert.ok("error" in parseArgs(["--workspace", "/w", "--all"]));
});

test("parseArgs_ingest_empty: valor vazio ⇒ erro", () => {
  assert.ok("error" in parseArgs(["--workspace", "/w", "--ingest", ""]));
  assert.ok("error" in parseArgs(["--workspace", "/w", "--ingest", "--mode"]));
});

// --- Sentinela (§3) --------------------------------------------------------

test("cli_sentinel_missing_falls_back_to_full: incremental sem graph-ready ⇒ full, auto-reparo", async () => {
  const modes: string[] = [];
  let readyCalls = 0;
  const st = memState({ files: ["src/a.rs"], last_git_head: "abc" });
  const rt = runtime({
    run: async (opts) => {
      modes.push(opts.mode);
      return { events: [chunkEvent("src/a.rs", "a1")], skipped: false };
    },
    state: st,
    git: fakeGit(),
    ready: () => false,
    onFullComplete: () => void (readyCalls += 1),
  });
  const result = await collectCode(rt);
  assert.ok(result, "o auto-reparo sincroniza (não retorna null)");
  assert.deepEqual(modes, ["full"], "cai para full em vez de abortar");
  assert.equal(readyCalls, 1, "o full de reparo rearma o sentinela");
  assert.equal(st.saved.length, 1, "manifest reescrito no mesmo ciclo");
});

test("cli_sentinel_missing_no_git_range: full de reparo não manda git_range", async () => {
  let gitRange: unknown = "unset";
  const rt = runtime({
    run: async (opts) => {
      gitRange = opts.gitRange;
      return { events: [chunkEvent("src/a.rs", "a1")], skipped: false };
    },
    state: memState({ files: ["src/a.rs"], last_git_head: "abc" }),
    git: fakeGit(),
    ready: () => false,
  });
  await collectCode(rt);
  assert.equal(gitRange, undefined, "index_path não aceita range de incremental");
});

test("cli_incremental_runs_when_ready: incremental com graph-ready ⇒ roda", async () => {
  let mode = "";
  const rt = runtime({
    run: async (opts) => {
      mode = opts.mode;
      return { events: [chunkEvent("src/a.rs", "a1")], skipped: false };
    },
    state: memState({ files: ["src/a.rs"], last_git_head: "abc" }),
    git: fakeGit(),
    ready: () => true,
  });
  assert.ok(await collectCode(rt));
  assert.equal(mode, "incremental");
});

test("cli_boot_writes_ready: full inicial conclui ⇒ onFullComplete dispara", async () => {
  let readyCalls = 0;
  const rt = runtime({
    state: memState({ files: [] }), // 1º uso ⇒ full
    git: fakeGit(),
    onFullComplete: () => void (readyCalls += 1),
  });
  await collectCode(rt);
  assert.equal(readyCalls, 1, "full inicial arma o incremental");
});

test("cli_ready_not_written_on_incremental: incremental NÃO chama onFullComplete", async () => {
  let readyCalls = 0;
  const rt = runtime({
    state: memState({ files: ["src/a.rs"], last_git_head: "abc" }),
    git: fakeGit(),
    ready: () => true,
    onFullComplete: () => void (readyCalls += 1),
  });
  await collectCode(rt);
  assert.equal(readyCalls, 0);
});

test("cli_empty_full_arms_ready: full sem chunks (repo vazio) AINDA arma o sentinela", async () => {
  // M3: sem isto o sentinela nunca nasce e todo boot refaz full para sempre.
  let readyCalls = 0;
  const saved: Array<{ files: string[]; head: string | null }> = [];
  const rt = runtime({
    run: async () => ({ events: [], skipped: false }), // full vazio
    state: {
      load: () => ({ files: [], last_git_head: null }),
      save: (files, head) => void saved.push({ files, head }),
    },
    git: fakeGit({ head: () => "EMPTY_SHA" }),
    onFullComplete: () => void (readyCalls += 1),
  });
  await collectCode(rt);
  assert.equal(readyCalls, 1, "full vazio ainda arma o incremental");
  assert.deepEqual(saved[0], { files: [], head: "EMPTY_SHA" }, "HEAD gravado");
});

// --- Guarda de ancestralidade (§4) -----------------------------------------

test("cli_ancestor_incremental: last é ancestral de HEAD ⇒ incremental + git_range", async () => {
  let seen: { mode: string; gitRange?: { from: string; to: string } } | null = null;
  const calls: Array<[string, string, string]> = [];
  const rt = runtime({
    run: async (opts) => {
      seen = { mode: opts.mode, gitRange: opts.gitRange };
      return { events: [chunkEvent("src/a.rs", "a1")], skipped: false };
    },
    state: memState({ files: ["src/a.rs"], last_git_head: "old123" }),
    // F5: captura os ARGS para provar que a guarda recebe (repoRoot, from, HEAD
    // resolvido) — um fake `()=>true` esconderia args trocados.
    git: fakeGit({
      head: () => "HEAD_SHA",
      isAncestor: (root, a, b) => {
        calls.push([root, a, b]);
        return true;
      },
    }),
    ready: () => true,
  });
  await collectCode(rt);
  assert.equal(seen!.mode, "incremental");
  // H2: o `to` do range é o SHA resolvido, não o literal "HEAD".
  assert.deepEqual(seen!.gitRange, { from: "old123", to: "HEAD_SHA" });
  assert.deepEqual(calls, [["/repo", "old123", "HEAD_SHA"]]);
});

test("cli_non_ancestor_full: checkout para trás ⇒ full", async () => {
  let mode = "";
  const rt = runtime({
    run: async (opts) => {
      mode = opts.mode;
      return { events: [chunkEvent("src/a.rs", "a1")], skipped: false };
    },
    state: memState({ files: ["src/a.rs"], last_git_head: "diverged" }),
    git: fakeGit({ isAncestor: () => false }),
    ready: () => true,
  });
  await collectCode(rt);
  assert.equal(mode, "full", "range inválido nunca vira incremental (§4)");
});

// --- Removidos no incremental (§5) -----------------------------------------

test("cli_removed_files: deleção no range ⇒ removed com chunks: []", async () => {
  let sentFiles: Array<{ file_path: string; chunks: unknown[] }> = [];
  const delCalls: Array<[string, string, string]> = [];
  const rt = runtime({
    run: async () => ({ events: [chunkEvent("src/keep.rs", "k1")], skipped: false }),
    state: memState({ files: ["src/keep.rs", "src/gone.rs"], last_git_head: "old" }),
    git: fakeGit({
      head: () => "NEW_SHA",
      // Captura os args: prova que o range é (repoRoot, from, HEAD resolvido).
      deletedFiles: (root, from, to) => {
        delCalls.push([root, from, to]);
        return ["src/gone.rs"];
      },
    }),
    ready: () => true,
    client: {
      syncCode: async (f) => {
        sentFiles = f as never;
        return EMPTY_SYNC;
      },
    },
  });
  await collectCode(rt);
  const gone = sentFiles.find((f) => f.file_path === "src/gone.rs");
  assert.ok(gone, "arquivo deletado deve entrar no body como removido");
  assert.deepEqual(gone?.chunks, []);
  assert.deepEqual(delCalls, [["/repo", "old", "NEW_SHA"]]);
});

test("cli_removed_wins_over_ghost_chunk: chunk do indexer p/ arquivo deletado não vence o git", async () => {
  // M2: o indexer emite um `chunk_emitted` para um arquivo que o git reporta
  // deletado (nó fantasma "medido"). O git é a verdade: o arquivo tem de sair
  // (`chunks: []`), não virar upsert.
  let sentFiles: Array<{ file_path: string; chunks: unknown[] }> = [];
  const rt = runtime({
    run: async () => ({
      events: [
        chunkEvent("src/gone.rs", "ghost"), // fantasma do indexer
        chunkEvent("src/keep.rs", "k1"),
      ],
      skipped: false,
    }),
    state: memState({ files: ["src/keep.rs", "src/gone.rs"], last_git_head: "old" }),
    git: fakeGit({ deletedFiles: () => ["src/gone.rs"] }),
    ready: () => true,
    client: {
      syncCode: async (f) => {
        sentFiles = f as never;
        return EMPTY_SYNC;
      },
    },
  });
  await collectCode(rt);
  const gone = sentFiles.find((f) => f.file_path === "src/gone.rs");
  assert.ok(gone, "o deletado deve estar no body");
  assert.deepEqual(gone?.chunks, [], "o fantasma não pode ressuscitar o arquivo");
});

test("cli_workspace_identity_change_forces_full: manifest de outro workspace ⇒ full", async () => {
  let mode = "";
  const rt = runtime({
    identity: { workspace: "new-ws", program: "default" },
    run: async (opts) => {
      mode = opts.mode;
      return { events: [chunkEvent("src/a.rs", "a1")], skipped: false };
    },
    // O manifest é de OUTRO workspace (mesmo com head): incremental reusaria um
    // manifest alheio e o grafo novo ficaria incompleto ⇒ força full.
    state: {
      load: () => ({ files: ["src/a.rs"], last_git_head: "abc", workspace: "old-ws" }),
      save: () => {},
    },
    git: fakeGit(),
    ready: () => true,
  });
  await collectCode(rt);
  assert.equal(mode, "full");
});

// --- S6b: degradações ------------------------------------------------------

test("cli_corrupt_manifest_forces_full: manifest corrompido ⇒ full (nunca incremental)", async () => {
  // `loadManifest` devolve vazio num JSON corrompido ⇒ o trigger cai em full.
  const dir = tmpDir();
  mkdirSync(join(dir, ".kilo"), { recursive: true });
  writeFileSync(join(dir, ".kilo", "graph-manifest.json"), "{not json");
  const { loadManifest } = await import("../src/index/manifest.ts");
  const loaded = loadManifest(join(dir, ".kilo", "graph-manifest.json"), "ws");
  let mode = "";
  const rt = runtime({
    run: async (opts) => {
      mode = opts.mode;
      return { events: [chunkEvent("src/a.rs", "a1")], skipped: false };
    },
    // O estado real (arquivo corrompido) vira vazio; o trigger decide full.
    state: {
      load: () => ({ files: loaded.files, last_git_head: loaded.last_git_head }),
      save: () => {},
    },
    git: fakeGit(),
    ready: () => true,
  });
  await collectCode(rt);
  assert.equal(mode, "full", "sem head confiável ⇒ full (reindexa)");
});

test("cli_indexer_bin_empty_no_spawn: indexer_bin vazio ⇒ skipped, sem sync", async () => {
  // Regressão FR-306: coletor ligado mas binário vazio ⇒ o runner pula; nada é
  // sincronizado e o manifest não é tocado.
  let synced = false;
  let saved = false;
  const rt = runtime({
    cfg: { enabled: true, indexer_bin: "" },
    // Sem `run` stub: usa o `runIndexer` real, que curto-circuita com bin vazio.
    run: undefined,
    state: {
      load: () => ({ files: [], last_git_head: null }),
      save: () => void (saved = true),
    },
    git: fakeGit(),
    client: {
      syncCode: async () => {
        synced = true;
        return EMPTY_SYNC;
      },
    },
  });
  assert.equal(await collectCode(rt), null);
  assert.equal(synced, false, "bin vazio nunca chama o sync");
  assert.equal(saved, false, "bin vazio não grava manifest");
});

test("cli_non_committed_stays_out: working tree sujo não entra (só o range do git)", async () => {
  // FR-507: o delta é POR COMMIT. Um arquivo modificado não-commitado não aparece
  // no stream do indexer incremental (o modo git não o pega) — o body só tem o
  // que o range cobre.
  let sentFiles: Array<{ file_path: string }> = [];
  const rt = runtime({
    run: async (opts) => {
      assert.equal(opts.mode, "incremental");
      assert.deepEqual(opts.gitRange, { from: "old", to: "NEW" });
      // O indexer devolve SÓ o commitado no range; o arquivo sujo não vem.
      return { events: [chunkEvent("src/committed.rs", "c1")], skipped: false };
    },
    state: memState({ files: ["src/committed.rs"], last_git_head: "old" }),
    git: fakeGit({ head: () => "NEW" }),
    ready: () => true,
    client: {
      syncCode: async (f) => {
        sentFiles = f as never;
        return EMPTY_SYNC;
      },
    },
  });
  await collectCode(rt);
  assert.deepEqual(
    sentFiles.map((f) => f.file_path),
    ["src/committed.rs"],
    "só o que o range cobre entra; o sujo fica fora",
  );
});

test("cli_lock_serializes_two_runs: duas coletas concorrentes ⇒ uma espera, manifest íntegro", async () => {
  // CLI × CLI no MESMO processo: a trava `O_EXCL` serializa; a 2ª só roda após a
  // 1ª liberar. O manifest termina com os arquivos da última execução completa.
  const ws = tmpDir("graph-lock-two-");
  const lockPath = join(ws, "graph.lock");
  const saved: string[][] = [];
  let inCritical = 0;
  let maxConcurrent = 0;
  const mk = (name: string): CollectRuntime =>
    runtime({
      repoRoot: ws,
      lockPath,
      state: {
        load: () => ({ files: [], last_git_head: null }),
        save: (files) => void saved.push(files),
      },
      run: async () => {
        inCritical += 1;
        maxConcurrent = Math.max(maxConcurrent, inCritical);
        await new Promise((r) => setTimeout(r, 60));
        inCritical -= 1;
        return { events: [chunkEvent(name, "s")], skipped: false };
      },
      git: fakeGit(),
    });
  await Promise.all([collectCode(mk("src/a.rs")), collectCode(mk("src/b.rs"))]);
  assert.equal(maxConcurrent, 1, "nunca dois na seção crítica");
  assert.equal(saved.length, 2, "ambas gravaram (serializadas)");
});

test("cli_forceMode_incremental_non_ancestor_full: incremental forçado sem range válido ⇒ full", async () => {
  let mode = "";
  const rt = runtime({
    forceMode: "incremental",
    run: async (opts) => {
      mode = opts.mode;
      return { events: [chunkEvent("src/a.rs", "a1")], skipped: false };
    },
    state: memState({ files: ["src/a.rs"], last_git_head: "diverged" }),
    git: fakeGit({ isAncestor: () => false }),
    ready: () => true,
  });
  await collectCode(rt);
  assert.equal(mode, "full", "nunca roda incremental com range inválido (§4)");
});

test("cli_incremental_no_deletes: sem deleções ⇒ nenhum removed", async () => {
  let sentFiles: Array<{ file_path: string; chunks: unknown[] }> = [];
  const rt = runtime({
    run: async () => ({ events: [chunkEvent("src/keep.rs", "k1")], skipped: false }),
    state: memState({ files: ["src/keep.rs", "src/other.rs"], last_git_head: "old" }),
    git: fakeGit({ deletedFiles: () => [] }),
    ready: () => true,
    client: {
      syncCode: async (f) => {
        sentFiles = f as never;
        return EMPTY_SYNC;
      },
    },
  });
  await collectCode(rt);
  // `src/other.rs` não está no stream mas NÃO pode virar removido (o stream do
  // incremental não é um estado completo — só as deleções do git contam).
  assert.equal(sentFiles.find((f) => f.file_path === "src/other.rs"), undefined);
});

// --- runCli: workspace/config (§2/§7) --------------------------------------

test("cli_workspace_from_arg: lê a config do --workspace, não o cwd", async () => {
  const ws = tmpDir();
  mkdirSync(join(ws, ".kilo"), { recursive: true });
  writeFileSync(
    join(ws, CONFIG_STATE_REL_PATH),
    JSON.stringify({
      daemon: { workspace: "pinned", program: "default" },
      code_index: { enabled: true, indexer_bin: "/bin/from-ws" },
    }),
  );
  let captured: CollectRuntime | null = null;
  const code = await runCli(
    { workspace: ws, mode: "auto", source: "post-commit" },
    {
      git: fakeGit(),
      collectCode: async (rt) => {
        captured = rt;
        return null;
      },
    },
  );
  assert.equal(code, 0);
  assert.equal(captured!.repoRoot, ws, "usa o --workspace, não o cwd");
  assert.equal((captured!.cfg as { indexer_bin: string }).indexer_bin, "/bin/from-ws");
  assert.equal(captured!.identity.workspace, "pinned");
});

test("cli_config_parity: config persistida (§7) vence o default do CLI", async () => {
  const ws = tmpDir();
  mkdirSync(join(ws, ".kilo"), { recursive: true });
  writeFileSync(
    join(ws, CONFIG_STATE_REL_PATH),
    JSON.stringify({ code_index: { enabled: true, load_ignores: true } }),
  );
  let seen = false;
  await runCli(
    { workspace: ws, mode: "auto" },
    {
      git: fakeGit(),
      collectCode: async (rt) => {
        seen = (rt.cfg as { load_ignores?: boolean }).load_ignores === true;
        return null;
      },
    },
  );
  assert.equal(seen, true, "o CLI usa a MESMA config persistida pelo boot");
});

test("cli_source_threaded: --source chega ao runtime do coletor (S6c)", async () => {
  const ws = tmpDir();
  mkdirSync(join(ws, ".kilo"), { recursive: true });
  writeFileSync(
    join(ws, CONFIG_STATE_REL_PATH),
    JSON.stringify({ code_index: { enabled: true } }),
  );
  let seenSource: string | undefined;
  await runCli(
    { workspace: ws, mode: "auto", source: "post-commit" },
    {
      git: fakeGit(),
      collectCode: async (rt) => {
        seenSource = rt.source;
        return null;
      },
    },
  );
  assert.equal(seenSource, "post-commit");
});

test("cli_disabled_is_noop: code_index.enabled=false ⇒ exit 0, sem erro", async () => {
  const ws = tmpDir();
  mkdirSync(join(ws, ".kilo"), { recursive: true });
  writeFileSync(
    join(ws, CONFIG_STATE_REL_PATH),
    JSON.stringify({ code_index: { enabled: false } }),
  );
  let called = false;
  const code = await runCli(
    { workspace: ws, mode: "auto" },
    {
      git: fakeGit(),
      collectCode: async () => {
        called = true;
        return null;
      },
    },
  );
  assert.equal(code, 0);
  // O CLI invoca `collectCode`; é ele quem decide desligar (enabled=false).
  assert.equal(called, true);
});

test("cli_boot_writes_ready_file: full inicial grava graph-ready no disco", async () => {
  const ws = tmpDir();
  const code = await runCli(
    {
      workspace: ws,
      mode: "full",
      source: "boot",
    },
    {
      git: fakeGit(),
      // `collectCode` real traria o runner real; aqui exercitamos o wiring do
      // `onFullComplete` invocando-o via um stub que simula o full concluído.
      collectCode: async (rt) => {
        rt.onFullComplete?.();
        return EMPTY_SYNC;
      },
    },
  );
  assert.equal(code, 0);
  assert.equal(existsSync(join(ws, READY_REL_PATH)), true, "graph-ready criado");
});

test("cli_main_returns_2_on_bad_args: sem --workspace ⇒ exit 2", async () => {
  assert.equal(await main([]), 2);
});

// --- --ingest (guarda de workspace, fail-closed) ---------------------

// Fake de mapa de sessões (por id) para o `--ingest`: responde ao escopo
// (`WHERE s.id = ?`) e à listagem (`--all`, linhas completas — o filtro/ordem
// é da função real, que opera sobre o `query`). A subquery de
// `project_directory` com LIKE responde `[]` (fixtures sem extras, salvo
// `extraDirs`, que ancora o escopo).
function sessionsBackend(
  sessions: Array<{
    id: string;
    project_id: string;
    directory: string;
    worktree: string;
    time_created: number;
  }>,
  extraDirs: Record<string, string[]> = {},
): ReturnType<typeof fakeBackend> {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  return fakeBackend((sql: string, params: unknown[]) => {
    // Ordem importa: a listagem principal é `FROM session` com subquery
    // `FROM project_directory` embutida — checar `session` primeiro, senão a
    // listagem cai no ramo da subquery dedicada e volta vazia.
    if (sql.includes("FROM session")) {
      // Escopo por id (lookup): `WHERE s.id = ?`.
      if (sql.includes("s.id = ?")) {
        const s = byId.get(params[0] as string);
        return s ? [{ ...s }] : [];
      }
      // Listagem (`--all`): linhas completas; o filtro/ordem é da função real.
      return sessions.map((s) => ({ ...s }));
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

function ingestDeps(
  over: Record<string, unknown> = {},
  scope: { project_id: string; directory: string; worktree: string } | null = {
    project_id: "proj-ws",
    directory: "/ws",
    worktree: "/ws",
  },
) {
  const calls: Array<{ sessionId: string; drainAll: boolean }> = [];
  return {
    calls,
    deps: {
      git: fakeGit(),
      ingestBackend: sessionsBackend(
        scope
          ? [
              {
                id: "ses_a",
                time_created: 1,
                ...scope,
              },
            ]
          : [],
      ),
      runIngestFn: (async (
        _rt: unknown,
        _backend: unknown,
        sessionId: string,
        drainAll: boolean,
      ) => {
        calls.push({ sessionId, drainAll });
        return [{ sent: true, rows: 1, jobId: "job_stub" }];
      }) as never,
      ...over,
    },
  };
}

test("cli_ingest_repassa_turn_max_age: o `--ingest` leva a idade do turno ao runtime", async () => {
  const ws = tmpDir("graph-ingest-cli-");
  mkdirSync(join(ws, ".kilo"), { recursive: true });
  writeFileSync(
    join(ws, CONFIG_STATE_REL_PATH),
    JSON.stringify({ ingest: { enabled: true, turn_max_age_ms: 900000 } }),
  );
  const scope = { project_id: "proj-ws", directory: ws, worktree: ws };
  let seenAge = -1;
  const { deps } = ingestDeps({}, scope);
  const base = deps.runIngestFn as unknown as (...a: unknown[]) => Promise<unknown>;
  deps.runIngestFn = (async (rt: { cfg: { turn_max_age_ms: number } }, ...rest: unknown[]) => {
    seenAge = rt.cfg.turn_max_age_ms;
    return base(rt, ...rest);
  }) as never;
  const code = await runCli(
    { workspace: ws, mode: "auto", ingest: { kind: "ids", ids: ["ses_a"] } },
    deps,
  );
  assert.equal(code, 0);
  assert.equal(seenAge, 900_000, "o CLI repassa `turn_max_age_ms` (E4-S7d)");
});

test("cli_ingest_repassa_batch_size: o `--ingest` leva o teto configurado ao runtime", async () => {
  const ws = tmpDir("graph-ingest-cli-");
  mkdirSync(join(ws, ".kilo"), { recursive: true });
  writeFileSync(
    join(ws, CONFIG_STATE_REL_PATH),
    JSON.stringify({ ingest: { enabled: true, batch_size: 42 } }),
  );
  const scope = { project_id: "proj-ws", directory: ws, worktree: ws };
  let seenBatch = -1;
  const { deps } = ingestDeps({}, scope);
  const base = deps.runIngestFn as unknown as (...a: unknown[]) => Promise<unknown>;
  deps.runIngestFn = (async (rt: { cfg: { batch_size: number } }, ...rest: unknown[]) => {
    seenBatch = rt.cfg.batch_size;
    return base(rt, ...rest);
  }) as never;
  const code = await runCli(
    { workspace: ws, mode: "auto", ingest: { kind: "ids", ids: ["ses_a"] } },
    deps,
  );
  assert.equal(code, 0);
  assert.equal(seenBatch, 42, "o CLI repassa `batch_size` da config (E4-S7c)");
});

test("cli_ingest_same_workspace: sessão do workspace ⇒ drena (exit 0)", async () => {
  const ws = tmpDir("graph-ingest-cli-");
  mkdirSync(join(ws, ".kilo"), { recursive: true });
  writeFileSync(
    join(ws, CONFIG_STATE_REL_PATH),
    JSON.stringify({ ingest: { enabled: true } }),
  );
  // O backend fake espelha o vínculo real: a sessão pertence a ESTE `ws`.
  const { calls, deps } = ingestDeps({}, { project_id: "proj-ws", directory: ws, worktree: ws });
  const code = await runCli(
    { workspace: ws, mode: "auto", ingest: { kind: "ids", ids: ["ses_a"] } },
    deps,
  );
  assert.equal(code, 0);
  assert.deepEqual(calls, [{ sessionId: "ses_a", drainAll: true }]);
});

test("cli_ingest_multi_oldest_first: argv [a(ts2), b(ts1)] ⇒ chamadas [b, a]", async () => {
  const ws = tmpDir("graph-ingest-cli-");
  mkdirSync(join(ws, ".kilo"), { recursive: true });
  writeFileSync(
    join(ws, CONFIG_STATE_REL_PATH),
    JSON.stringify({ ingest: { enabled: true } }),
  );
  const { calls, deps } = ingestDeps({
    ingestBackend: sessionsBackend([
      { id: "ses_a", project_id: "p", directory: ws, worktree: ws, time_created: 2 },
      { id: "ses_b", project_id: "p", directory: ws, worktree: ws, time_created: 1 },
    ]),
  });
  const code = await runCli(
    { workspace: ws, mode: "auto", ingest: { kind: "ids", ids: ["ses_a", "ses_b"] } },
    deps,
  );
  assert.equal(code, 0);
  assert.deepEqual(calls.map((c) => c.sessionId), ["ses_b", "ses_a"]);
});

test("cli_ingest_multi_dedup_call_level: argv [a, b, a] ⇒ exatamente 2 chamadas", async () => {
  const ws = tmpDir("graph-ingest-cli-");
  mkdirSync(join(ws, ".kilo"), { recursive: true });
  writeFileSync(
    join(ws, CONFIG_STATE_REL_PATH),
    JSON.stringify({ ingest: { enabled: true } }),
  );
  // `ses_a` é a MAIS NOVA: a ordem cronológica é [b, a], diferente da ordem do
  // argv [a, b] — sem isso a asserção de ordem seria vácuo para o dedupe.
  const { calls, deps } = ingestDeps({
    ingestBackend: sessionsBackend([
      { id: "ses_a", project_id: "p", directory: ws, worktree: ws, time_created: 2 },
      { id: "ses_b", project_id: "p", directory: ws, worktree: ws, time_created: 1 },
    ]),
  });
  const code = await runCli(
    {
      workspace: ws,
      mode: "auto",
      ingest: { kind: "ids", ids: ["ses_a", "ses_b", "ses_a"] },
    },
    deps,
  );
  assert.equal(code, 0);
  assert.deepEqual(calls.map((c) => c.sessionId), ["ses_b", "ses_a"], "exatamente 2 chamadas");
});

test("cli_ingest_three_ids_chronological: 3 ids fora de ordem ⇒ sequência cronológica", async () => {
  const ws = tmpDir("graph-ingest-cli-");
  mkdirSync(join(ws, ".kilo"), { recursive: true });
  writeFileSync(
    join(ws, CONFIG_STATE_REL_PATH),
    JSON.stringify({ ingest: { enabled: true } }),
  );
  const { calls, deps } = ingestDeps({
    ingestBackend: sessionsBackend([
      { id: "ses_new", project_id: "p", directory: ws, worktree: ws, time_created: 300 },
      { id: "ses_old", project_id: "p", directory: ws, worktree: ws, time_created: 100 },
      { id: "ses_mid", project_id: "p", directory: ws, worktree: ws, time_created: 200 },
    ]),
  });
  const code = await runCli(
    {
      workspace: ws,
      mode: "auto",
      ingest: { kind: "ids", ids: ["ses_new", "ses_old", "ses_mid"] },
    },
    deps,
  );
  assert.equal(code, 0);
  assert.deepEqual(calls.map((c) => c.sessionId), ["ses_old", "ses_mid", "ses_new"]);
});

test("cli_ingest_mixed_aborts_all: [própria, alheia] ⇒ exit 2, zero chamadas", async () => {
  const ws = tmpDir("graph-ingest-cli-");
  mkdirSync(join(ws, ".kilo"), { recursive: true });
  writeFileSync(
    join(ws, CONFIG_STATE_REL_PATH),
    JSON.stringify({ ingest: { enabled: true } }),
  );
  const { calls, deps } = ingestDeps({
    ingestBackend: sessionsBackend([
      { id: "ses_a", project_id: "p", directory: ws, worktree: ws, time_created: 1 },
      {
        id: "ses_x",
        project_id: "proj-other",
        directory: "/other/repo",
        worktree: "/other/repo",
        time_created: 2,
      },
    ]),
  });
  const cap = captureConsole();
  try {
    const code = await runCli(
      { workspace: ws, mode: "auto", ingest: { kind: "ids", ids: ["ses_a", "ses_x"] } },
      deps,
    );
    assert.equal(code, 2, "tudo-ou-nada: nada é drenado");
    assert.equal(calls.length, 0);
    assert.equal(cap.out(), "", "abort não escreve nada no stdout (§7)");
    assert.match(cap.err(), /ses_x não pertence ao workspace/);
    assert.doesNotMatch(cap.err(), /drenada|concluído/, "nenhuma linha de sucesso/resumo");
  } finally {
    cap.restore();
  }
});

test("cli_ingest_mixed_aborts_all_invalid_first: [alheia, própria] ⇒ exit 2, zero chamadas", async () => {
  const ws = tmpDir("graph-ingest-cli-");
  mkdirSync(join(ws, ".kilo"), { recursive: true });
  writeFileSync(
    join(ws, CONFIG_STATE_REL_PATH),
    JSON.stringify({ ingest: { enabled: true } }),
  );
  const { calls, deps } = ingestDeps({
    ingestBackend: sessionsBackend([
      { id: "ses_a", project_id: "p", directory: ws, worktree: ws, time_created: 1 },
      {
        id: "ses_x",
        project_id: "proj-other",
        directory: "/other/repo",
        worktree: "/other/repo",
        time_created: 2,
      },
    ]),
  });
  const cap = captureConsole();
  try {
    const code = await runCli(
      { workspace: ws, mode: "auto", ingest: { kind: "ids", ids: ["ses_x", "ses_a"] } },
      deps,
    );
    assert.equal(code, 2, "inválido PRIMEIRO também aborta antes de agir");
    assert.equal(calls.length, 0);
    assert.equal(cap.out(), "", "nada no stdout");
    assert.match(cap.err(), /ses_x não pertence/);
  } finally {
    cap.restore();
  }
});

test("cli_ingest_all: --all drena da mais antiga para a mais nova", async () => {
  const ws = tmpDir("graph-ingest-cli-");
  mkdirSync(join(ws, ".kilo"), { recursive: true });
  writeFileSync(
    join(ws, CONFIG_STATE_REL_PATH),
    JSON.stringify({ ingest: { enabled: true } }),
  );
  const { calls, deps } = ingestDeps({
    ingestBackend: sessionsBackend([
      { id: "ses_new", project_id: "p", directory: ws, worktree: ws, time_created: 300 },
      { id: "ses_old", project_id: "p", directory: ws, worktree: ws, time_created: 100 },
      { id: "ses_mid", project_id: "p", directory: ws, worktree: ws, time_created: 200 },
      {
        id: "ses_out",
        project_id: "proj-other",
        directory: "/other/repo",
        worktree: "/other/repo",
        time_created: 50,
      },
    ]),
  });
  const code = await runCli(
    { workspace: ws, mode: "auto", ingest: { kind: "all" } },
    deps,
  );
  assert.equal(code, 0);
  assert.deepEqual(
    calls.map((c) => c.sessionId),
    ["ses_old", "ses_mid", "ses_new"],
    "mais antiga primeiro; a alheia nem é listada",
  );
});

test("cli_ingest_all_empty: --all sem sessões no workspace ⇒ exit 2", async () => {
  const ws = tmpDir("graph-ingest-cli-");
  mkdirSync(join(ws, ".kilo"), { recursive: true });
  writeFileSync(
    join(ws, CONFIG_STATE_REL_PATH),
    JSON.stringify({ ingest: { enabled: true } }),
  );
  const { calls, deps } = ingestDeps({ ingestBackend: sessionsBackend([]) });
  const cap = captureConsole();
  try {
    const code = await runCli(
      { workspace: ws, mode: "auto", ingest: { kind: "all" } },
      deps,
    );
    assert.equal(code, 2);
    assert.equal(calls.length, 0);
    assert.equal(cap.out(), "", "nada no stdout");
    assert.match(cap.err(), /nenhuma sessão do workspace/);
  } finally {
    cap.restore();
  }
});

test("cli_ingest_unknown_aborts_all: sessão inexistente ⇒ exit 2, zero chamadas", async () => {
  const ws = tmpDir("graph-ingest-cli-");
  mkdirSync(join(ws, ".kilo"), { recursive: true });
  writeFileSync(
    join(ws, CONFIG_STATE_REL_PATH),
    JSON.stringify({ ingest: { enabled: true } }),
  );
  const { calls, deps } = ingestDeps({
    ingestBackend: fakeBackend(() => []),
  });
  const cap = captureConsole();
  try {
    const code = await runCli(
      { workspace: ws, mode: "auto", ingest: { kind: "ids", ids: ["ses_nope"] } },
      deps,
    );
    assert.equal(code, 2, "id inexistente aborta o lote inteiro");
    assert.equal(calls.length, 0);
    assert.equal(cap.out(), "", "nada no stdout");
    assert.match(cap.err(), /sessão ses_nope não existe no kilo\.db/);
    assert.doesNotMatch(cap.err(), /pulada/, "a recusa por item não existe mais");
  } finally {
    cap.restore();
  }
});

test("cli_ingest_prefix_aborts_all: /ws-evil não casa /ws ⇒ exit 2, zero chamadas", async () => {
  const ws = "/ws";
  const { calls, deps } = ingestDeps({
    ingestBackend: fakeBackend((sql: string) => {
      if (sql.includes("FROM session")) {
        return [
          {
            project_id: "proj-evil",
            directory: "/ws-evil",
            worktree: "/ws-evil",
          },
        ];
      }
      return [];
    }),
  });
  const cap = captureConsole();
  try {
    const code = await runCli(
      { workspace: ws, mode: "auto", ingest: { kind: "ids", ids: ["ses_evil"] } },
      { ...deps, loadConfigState: () => ({}) } as never,
    );
    assert.equal(code, 2, "prefixo ingênuo não pode vazar sessão alheia");
    assert.equal(calls.length, 0);
    assert.equal(cap.out(), "", "nada no stdout");
    assert.match(cap.err(), /ses_evil não pertence ao workspace \/ws/);
  } finally {
    cap.restore();
  }
});

test("cli_ingest_recent: recent com 3 sessões ⇒ 1 chamada, a mais nova", async () => {
  const ws = tmpDir("graph-ingest-cli-");
  mkdirSync(join(ws, ".kilo"), { recursive: true });
  writeFileSync(
    join(ws, CONFIG_STATE_REL_PATH),
    JSON.stringify({ ingest: { enabled: true } }),
  );
  const { calls, deps } = ingestDeps({
    ingestBackend: sessionsBackend([
      { id: "ses_1", project_id: "p", directory: ws, worktree: ws, time_created: 100 },
      { id: "ses_2", project_id: "p", directory: ws, worktree: ws, time_created: 200 },
      { id: "ses_3", project_id: "p", directory: ws, worktree: ws, time_created: 300 },
    ]),
  });
  const code = await runCli(
    { workspace: ws, mode: "auto", ingest: { kind: "recent", count: 1 } },
    deps,
  );
  assert.equal(code, 0);
  assert.deepEqual(calls.map((c) => c.sessionId), ["ses_3"]);
});

test("cli_ingest_recent_window: recent~3 com 5 sessões ⇒ ids exatos da janela mais nova", async () => {
  const ws = tmpDir("graph-ingest-cli-");
  mkdirSync(join(ws, ".kilo"), { recursive: true });
  writeFileSync(
    join(ws, CONFIG_STATE_REL_PATH),
    JSON.stringify({ ingest: { enabled: true } }),
  );
  const { calls, deps } = ingestDeps({
    ingestBackend: sessionsBackend([
      { id: "ses_1", project_id: "p", directory: ws, worktree: ws, time_created: 100 },
      { id: "ses_2", project_id: "p", directory: ws, worktree: ws, time_created: 200 },
      { id: "ses_3", project_id: "p", directory: ws, worktree: ws, time_created: 300 },
      { id: "ses_4", project_id: "p", directory: ws, worktree: ws, time_created: 400 },
      { id: "ses_5", project_id: "p", directory: ws, worktree: ws, time_created: 500 },
    ]),
  });
  const cap = captureConsole();
  try {
    const code = await runCli(
      { workspace: ws, mode: "auto", ingest: { kind: "recent", count: 3 } },
      deps,
    );
    assert.equal(code, 0);
    // `slice(0,count)` daria [1,2,3]; a janela é a MAIS NOVA (slice(-count)).
    assert.deepEqual(calls.map((c) => c.sessionId), ["ses_3", "ses_4", "ses_5"]);
    assert.match(cap.out(), /seleção=recent~3 /, "rótulo canônico no resumo");
    assert.match(cap.out(), /sessões=3 /);
    assert.doesNotMatch(cap.out(), /ajustado/, "sem clamp: 3 de 5 disponíveis");
    assert.equal(cap.err(), "", "nenhum erro no stderr");
  } finally {
    cap.restore();
  }
});

test("cli_ingest_recent_clamp: recent~9 com 2 sessões ⇒ exit 0, 2 chamadas, aviso no stdout", async () => {
  const ws = tmpDir("graph-ingest-cli-");
  mkdirSync(join(ws, ".kilo"), { recursive: true });
  writeFileSync(
    join(ws, CONFIG_STATE_REL_PATH),
    JSON.stringify({ ingest: { enabled: true } }),
  );
  const { calls, deps } = ingestDeps({
    ingestBackend: sessionsBackend([
      { id: "ses_1", project_id: "p", directory: ws, worktree: ws, time_created: 100 },
      { id: "ses_2", project_id: "p", directory: ws, worktree: ws, time_created: 200 },
    ]),
  });
  const cap = captureConsole();
  try {
    const code = await runCli(
      { workspace: ws, mode: "auto", ingest: { kind: "recent", count: 9 } },
      deps,
    );
    assert.equal(code, 0);
    assert.deepEqual(calls.map((c) => c.sessionId), ["ses_1", "ses_2"]);
    assert.match(
      cap.out(),
      /recent~9 ajustado para 2 sessão\(ões\) disponível\(is\)/,
      "clamp avisa no stdout",
    );
    assert.equal(cap.err(), "", "clamp não é erro (nada no stderr)");
  } finally {
    cap.restore();
  }
});

test("cli_ingest_recent_empty: recent em workspace sem sessões ⇒ exit 2", async () => {
  const ws = tmpDir("graph-ingest-cli-");
  mkdirSync(join(ws, ".kilo"), { recursive: true });
  writeFileSync(
    join(ws, CONFIG_STATE_REL_PATH),
    JSON.stringify({ ingest: { enabled: true } }),
  );
  const { calls, deps } = ingestDeps({ ingestBackend: sessionsBackend([]) });
  const cap = captureConsole();
  try {
    const code = await runCli(
      { workspace: ws, mode: "auto", ingest: { kind: "recent", count: 1 } },
      deps,
    );
    assert.equal(code, 2);
    assert.equal(calls.length, 0);
    assert.equal(cap.out(), "", "nada no stdout");
    assert.match(cap.err(), /nenhuma sessão do workspace/);
  } finally {
    cap.restore();
  }
});

// Stub que GRAVA um marcador em `rt.statePath` quando chamado: só assim o
// teste de "não escreveu estado" deixa de ser vácuo (se o arquivo estivesse
// ausente por qualquer outro motivo, o controle positivo falharia).
function writingIngestStub(calls: Array<{ sessionId: string; drainAll: boolean }>) {
  return (async (
    rt: { statePath: string },
    _backend: unknown,
    sessionId: string,
    drainAll: boolean,
  ) => {
    calls.push({ sessionId, drainAll });
    const prev = existsSync(rt.statePath) ? readFileSync(rt.statePath, "utf-8") : "";
    writeFileSync(rt.statePath, `${prev}STUB_CALLED ${sessionId}\n`);
    return [{ sent: true, rows: 1, jobId: "job_stub" }];
  }) as never;
}

test("cli_ingest_rejected_writes_no_state: estado byte-idêntico no abort (não-vacuum)", async () => {
  const ws = tmpDir("graph-ingest-cli-");
  mkdirSync(join(ws, ".kilo"), { recursive: true });
  writeFileSync(
    join(ws, CONFIG_STATE_REL_PATH),
    JSON.stringify({ ingest: { enabled: true } }),
  );
  const statePath = join(ws, ".kilo", "graph-ingest.json");
  const sentinel = '{"sessions":{"ses_keep":{"last_ts":1,"last_id":"x"}},"sentBatchHashes":[]}\n';
  writeFileSync(statePath, sentinel);
  const before = statSync(statePath);
  const calls: Array<{ sessionId: string; drainAll: boolean }> = [];
  const { deps } = ingestDeps({
    ingestBackend: sessionsBackend([
      { id: "ses_ok", project_id: "p", directory: ws, worktree: ws, time_created: 1 },
    ]),
    runIngestFn: writingIngestStub(calls),
  });
  const cap = captureConsole();
  let code: number;
  try {
    code = await runCli(
      { workspace: ws, mode: "auto", ingest: { kind: "ids", ids: ["ses_ok", "nope"] } },
      deps,
    );
    assert.equal(cap.out(), "", "§7: nada no stdout (sem linha de sucesso/resumo)");
    assert.match(cap.err(), /sessão nope não existe/);
  } finally {
    cap.restore();
  }
  assert.equal(code, 2);
  assert.equal(calls.length, 0, "nenhuma chamada a runIngest");
  assert.equal(readFileSync(statePath, "utf-8"), sentinel, "conteúdo intacto");
  const after = statSync(statePath);
  assert.equal(after.mtimeMs, before.mtimeMs, "mtime intacto (nada reescrito)");
});

test("cli_ingest_accepted_writes_state: controle positivo do stub que grava", async () => {
  const ws = tmpDir("graph-ingest-cli-");
  mkdirSync(join(ws, ".kilo"), { recursive: true });
  writeFileSync(
    join(ws, CONFIG_STATE_REL_PATH),
    JSON.stringify({ ingest: { enabled: true } }),
  );
  const statePath = join(ws, ".kilo", "graph-ingest.json");
  const sentinel = '{"sessions":{},"sentBatchHashes":[]}\n';
  writeFileSync(statePath, sentinel);
  const calls: Array<{ sessionId: string; drainAll: boolean }> = [];
  const { deps } = ingestDeps({
    ingestBackend: sessionsBackend([
      { id: "ses_ok", project_id: "p", directory: ws, worktree: ws, time_created: 1 },
    ]),
    runIngestFn: writingIngestStub(calls),
  });
  const code = await runCli(
    { workspace: ws, mode: "auto", ingest: { kind: "ids", ids: ["ses_ok"] } },
    deps,
  );
  assert.equal(code, 0);
  assert.equal(calls.length, 1, "seleção válida chama o stub");
  assert.match(
    readFileSync(statePath, "utf-8"),
    /STUB_CALLED ses_ok/,
    "o MESMO stub grava quando chamado — o teste acima detectaria a escrita",
  );
});

test("cli_ingest_close_called_on_abort: backend é fechado após seleção rejeitada", async () => {
  const ws = tmpDir("graph-ingest-cli-");
  mkdirSync(join(ws, ".kilo"), { recursive: true });
  writeFileSync(
    join(ws, CONFIG_STATE_REL_PATH),
    JSON.stringify({ ingest: { enabled: true } }),
  );
  let closed = 0;
  const base = sessionsBackend([]);
  const backend = {
    query: (sql: string, params: unknown[]) => base.query(sql, params),
    close: () => {
      closed += 1;
    },
  };
  const { calls, deps } = ingestDeps({ ingestBackend: backend });
  const cap = captureConsole();
  let code: number;
  try {
    code = await runCli(
      { workspace: ws, mode: "auto", ingest: { kind: "ids", ids: ["ses_nope"] } },
      deps,
    );
    assert.equal(cap.out(), "", "nada no stdout");
  } finally {
    cap.restore();
  }
  assert.equal(code, 2);
  assert.equal(calls.length, 0);
  assert.equal(closed, 1, "provider.close() delegado ao backend injetado (§8)");
});

test("cli_ingest_close_throwing_does_not_mask_exit: close que lança mantém exit 2", async () => {
  const ws = tmpDir("graph-ingest-cli-");
  mkdirSync(join(ws, ".kilo"), { recursive: true });
  writeFileSync(
    join(ws, CONFIG_STATE_REL_PATH),
    JSON.stringify({ ingest: { enabled: true } }),
  );
  const base = sessionsBackend([]);
  const backend = {
    query: (sql: string, params: unknown[]) => base.query(sql, params),
    close: () => {
      throw new Error("close boom");
    },
  };
  const { deps } = ingestDeps({ ingestBackend: backend });
  const cap = captureConsole();
  let code: number;
  try {
    code = await runCli(
      { workspace: ws, mode: "auto", ingest: { kind: "ids", ids: ["ses_nope"] } },
      deps,
    );
  } finally {
    cap.restore();
  }
  assert.equal(code, 2, "o exit code do abort não é mascarado pelo close");
});

test("cli_ingest_open_failure_exit_1: kilo.db inexistente ⇒ exit 1, nada no stdout", async () => {
  const ws = tmpDir("graph-ingest-cli-");
  mkdirSync(join(ws, ".kilo"), { recursive: true });
  writeFileSync(
    join(ws, CONFIG_STATE_REL_PATH),
    JSON.stringify({ ingest: { enabled: true } }),
  );
  const calls: Array<{ sessionId: string; drainAll: boolean }> = [];
  const cap = captureConsole();
  try {
    const code = await runCli(
      { workspace: ws, mode: "auto", ingest: { kind: "ids", ids: ["ses_a"] } },
      {
        git: fakeGit(),
        dbPath: join(ws, "missing", "kilo.db"),
        runIngestFn: writingIngestStub(calls),
      } as never,
    );
    assert.equal(code, 1, "falha de abertura do banco mantém o exit 1");
    assert.equal(cap.out(), "", "nada no stdout");
    assert.equal(calls.length, 0, "nenhum runIngest no caminho de abertura falha");
    // A falha de abertura é reportada pelo `logFatal` do `onError` (comportamento
    // existente, §6/§8): não é linha de sucesso nem resumo.
    assert.doesNotMatch(cap.out(), /drenada|concluído/);
  } finally {
    cap.restore();
  }
});

test("cli_ingest_empty_session_success: sessão com 0 mensagens é SUCESSO (rows=0)", async () => {
  const ws = tmpDir("graph-ingest-cli-");
  mkdirSync(join(ws, ".kilo"), { recursive: true });
  writeFileSync(
    join(ws, CONFIG_STATE_REL_PATH),
    JSON.stringify({ ingest: { enabled: true } }),
  );
  const calls: Array<{ sessionId: string; drainAll: boolean }> = [];
  const { deps } = ingestDeps({
    ingestBackend: sessionsBackend([
      { id: "ses_vazia", project_id: "p", directory: ws, worktree: ws, time_created: 1 },
    ]),
    runIngestFn: (async (
      _rt: unknown,
      _backend: unknown,
      sessionId: string,
      drainAll: boolean,
    ) => {
      calls.push({ sessionId, drainAll });
      return [];
    }) as never,
  });
  const cap = captureConsole();
  try {
    const code = await runCli(
      { workspace: ws, mode: "auto", ingest: { kind: "ids", ids: ["ses_vazia"] } },
      deps,
    );
    assert.equal(code, 0, "sessão vazia NÃO é 'zero elegível'");
    assert.deepEqual(calls.map((c) => c.sessionId), ["ses_vazia"], "é drenada");
    assert.match(
      cap.out(),
      /sessão ses_vazia drenada \(lotes_enviados=0 rows=0\)/,
      "linha de sucesso com rows=0",
    );
    assert.match(cap.out(), /sessões=1 .*rows=0/, "contada no resumo com rows=0");
  } finally {
    cap.restore();
  }
});

test("cli_ingest_exclusive_exit_2: exclusividade via main ⇒ exit 2 no stderr", async () => {
  const cap = captureConsole();
  try {
    const code = await main([
      "--workspace",
      "/w",
      "--ingest",
      "a",
      "--ingest",
      "recent",
    ]);
    assert.equal(code, 2);
    assert.match(cap.err(), /apenas um seletor/, "mensagem visível no stderr");
    assert.equal(cap.out(), "", "nada no stdout (§7)");
  } finally {
    cap.restore();
  }
});

test("cli_ingest_summary_label: rótulo canônico da seleção no resumo", async () => {
  const ws = tmpDir("graph-ingest-cli-");
  mkdirSync(join(ws, ".kilo"), { recursive: true });
  writeFileSync(
    join(ws, CONFIG_STATE_REL_PATH),
    JSON.stringify({ ingest: { enabled: true } }),
  );
  const { deps } = ingestDeps({
    ingestBackend: sessionsBackend([
      { id: "ses_1", project_id: "p", directory: ws, worktree: ws, time_created: 100 },
      { id: "ses_2", project_id: "p", directory: ws, worktree: ws, time_created: 200 },
    ]),
  });
  const cases: Array<[string[], RegExp]> = [
    [["--ingest", "ses_1", "ses_2"], /seleção=ids=2 /],
    // Dedupe: `ids=<n>` é a contagem RESOLVIDA, coerente com `sessões=`.
    [["--ingest", "ses_1", "ses_2", "ses_1"], /seleção=ids=2 /],
    [["--ingest", "recent"], /seleção=recent /],
    [["--ingest", "recent~1"], /seleção=recent /],
    [["--ingest", "recent~01"], /seleção=recent /],
    [["--ingest", "recent~007"], /seleção=recent~7 /],
    [["--ingest", "--all"], /seleção=all /],
  ];
  for (const [argv, re] of cases) {
    const parsed = parseArgs(["--workspace", ws, ...argv]);
    assert.ok(!("error" in parsed), argv.join(" "));
    const cap = captureConsole();
    try {
      const code = await runCli(parsed as never, deps);
      assert.equal(code, 0);
      assert.match(cap.out(), re, argv.join(" "));
    } finally {
      cap.restore();
    }
  }
});

// Captura separada de stdout/stderr (o padrão de `reportLine`/`reportError`).
function captureConsole(): { out: () => string; err: () => string; restore: () => void } {
  const out: string[] = [];
  const err: string[] = [];
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  (process.stdout as unknown as { write: (c: string) => boolean }).write = (c: string) => {
    out.push(c);
    return true;
  };
  (process.stderr as unknown as { write: (c: string) => boolean }).write = (c: string) => {
    err.push(c);
    return true;
  };
  return {
    out: () => out.join(""),
    err: () => err.join(""),
    restore: () => {
      (process.stdout as unknown as { write: unknown }).write = origOut;
      (process.stderr as unknown as { write: unknown }).write = origErr;
    },
  };
}

test("cli_main_error_visible: erro de args aparece no console (não só no arquivo)", async () => {
  // Regressão: `log()` vai só para `/tmp/kilocode-graph-plugin.log` — o usuário
  // via exit 2 sem nenhuma mensagem no terminal.
  const err: string[] = [];
  const origErr = process.stderr.write.bind(process.stderr);
  (process.stderr as unknown as { write: (c: string) => boolean }).write = (c: string) => {
    err.push(c);
    return true;
  };
  try {
    const code = await main([]);
    assert.equal(code, 2);
    assert.match(err.join(""), /--workspace é obrigatório/, "mensagem de uso no stderr");
  } finally {
    (process.stderr as unknown as { write: unknown }).write = origErr;
  }
});

// --- Trava cross-process (§3b) — spawn REAL --------------------------------

test("cli_lock_serializes_two_procs", async () => {
  // Dois processos REAIS disputam `<ws>/.kilo/graph.lock` via `acquireLock` (§3b).
  // Cada um, sob a trava, escreve "begin" → espera → "end" num arquivo. Se a
  // trava for eficaz, os blocos NÃO se intercalam (begin,end begin,end).
  const ws = tmpDir("graph-lock-procs-");
  const logFile = join(ws, "order.log");
  const lockPath = join(ws, "graph.lock");
  const lockModuleUrl = new URL("../src/index/lock.ts", import.meta.url).href;

  const child = `
import { appendFileSync } from "node:fs";
import { acquireLock } from ${JSON.stringify(lockModuleUrl)};
const lock = await acquireLock({ path: ${JSON.stringify(lockPath)}, timeoutMs: 10000, retryMs: 5 });
appendFileSync(${JSON.stringify(logFile)}, "begin\\n");
await new Promise((r) => setTimeout(r, 120));
appendFileSync(${JSON.stringify(logFile)}, "end\\n");
lock.release();
`;
  const spawnChild = (): Promise<void> =>
    new Promise((resolve, reject) => {
      const p = spawn(process.execPath, ["--input-type=module", "-e", child], {
        stdio: "ignore",
      });
      p.on("error", reject);
      p.on("close", (code) =>
        code === 0 ? resolve() : reject(new Error(`child exit=${code}`)),
      );
    });

  await Promise.all([spawnChild(), spawnChild()]);

  const lines = readFileSync(logFile, "utf-8").trim().split("\n");
  assert.deepEqual(
    lines,
    ["begin", "end", "begin", "end"],
    "blocos serializados (sem interleave)",
  );
});

test("cli_lock_stale_reclaimed: lock órfão dentro do CLI ⇒ retoma", async () => {
  // Um lock stale (mtime antigo) não pode travar o CLI para sempre: a coleta o
  // reclama e prossegue.
  const ws = tmpDir("graph-lock-stale-");
  mkdirSync(join(ws, ".kilo"), { recursive: true });
  const lockPath = join(ws, ".kilo", "graph.lock");
  writeFileSync(lockPath, "999999");
  const old = (Date.now() - 120_000) / 1000;
  const { utimesSync } = await import("node:fs");
  utimesSync(lockPath, old, old);

  let ran = false;
  const rt = runtime({
    repoRoot: ws,
    lockPath,
    run: async () => {
      ran = true;
      return { events: [chunkEvent("src/a.rs", "a1")], skipped: false };
    },
    git: fakeGit(),
    state: memState({ files: [] }),
  });
  await collectCode(rt);
  assert.equal(ran, true, "lock stale é reclamado e a coleta prossegue");
});
