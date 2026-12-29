/**
 * E4-S1 — E2E real da ingestão assíncrona (gated `E2E=1`).
 *
 * Roda contra a stack REAL do memtier (`127.0.0.1:8400`, de pé), sem mock de
 * infra. Prova o efeito ponta a ponta exigido pela E4-S1 ("1 lote real sai do
 * banco e é aceito pelo memtier; o episódio aparece no grafo"):
 *
 *   1. Um `kilo.db` temporário e REAL (`node:sqlite`) com 20 mensagens
 *      (user+assistant) numa sessão.
 *   2. O plugin **boota** de verdade (`server(ctx, options)`) com
 *      `ingest.enabled=true`; o `dir` do banco vem do **runtime** pelo fake de
 *      `client.path.get()` (o estado do workspace); não há mais env var/config.
 *   3. O hook `event` recebe um `message.updated` REAL — a rotina lê o banco e
 *      envia 1 lote. O **efeito do outro lado** não é o retorno local: é o
 *      marcador do episódio aparecendo no `/v1/recall` real (o worker processou).
 *   4. Um caso dedicado intercepta o tráfego HTTP real via proxy local e exige
 *      que o `POST /v1/ingest` recebido pelo destino contenha `saga` igual ao
 *      `sessionID` do evento. Se a rota de episódios expuser saga, o teste também
 *      resolve o episódio e exige saga/nome equivalente.
 *
 * Pré-requisito do bearer: `/v1/ingest` é rota PROTEGIDA (401 sem token) e o
 * token é escopado ao workspace/program. Usa `E2E_INGEST_TOKEN` (fallback
 * `E2E_TOKEN`, escopo `alfa`/`default` no runbook). Em `E2E=1` sem token a
 * suíte **FALHA** (nunca skippa em silêncio — a lição D-1/D-2 do E3b).
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { MemtierClient } from "../../src/client.ts";
import pluginModule from "../../src/index.ts";
import { INGEST_STATE_REL_PATH, loadState, saveState } from "../../src/ingest/state.ts";
import { workspaceName } from "../../src/workspace.ts";

const E2E = process.env.E2E === "1";
const MEMTIER_URL = process.env.KILOCODE_GRAPH_URL ?? "http://127.0.0.1:8400";
/** Token dedicado da ingestão (fallback `E2E_TOKEN`, escopo `alfa`). */
const TOKEN =
  process.env.E2E_INGEST_TOKEN ??
  process.env.E2E_TOKEN ??
  process.env.KILOCODE_GRAPH_TOKEN ??
  "";
const WS = process.env.E2E_INGEST_WS ?? process.env.E2E_WS ?? "alfa";
const PROGRAM = process.env.E2E_INGEST_PROGRAM ?? process.env.E2E_PROGRAM ?? "default";

/** Teto de mensagens de CONTEÚDO por episódio (E4-S7c). */
const BATCH = 60;
/**
 * Tempo máximo esperando o worker do memtier processar. O worker é **serial** e
 * COMPARTILHADO (`add_episode` ~70–115s/job; medido 2026-10-15): a suíte enfileira
 * vários jobs que se somam, então o teto é generoso.
 */
const WORKER_TIMEOUT_MS = Number(process.env.E2E_INGEST_WORKER_MS ?? 480000);

/**
 * Fake do runtime do Kilo: `client.path.get` devolve o shape REAL do SDK
 * (`{state, config, worktree, directory}` — não há `data`). O plugin **não** usa
 * este caminho para o `kilo.db`: a fonte é a regra do runtime (`Path.data` +
 * `KILO_DB`), então o teste aponta o banco via `process.env.KILO_DB` (ver o
 * `server(...)` de cada caso). O fake existe só para o boot não quebrar quando
 * consulta `path.get`.
 */
function runtimeClient(stateDir: string) {
  return {
    path: {
      get: async (_opts: { query: { directory: string } }) => ({
        data: { state: stateDir, config: stateDir, worktree: null, directory: stateDir },
      }),
    },
  };
}

/**
 * Cria um `kilo.db` real (node:sqlite) com `count` mensagens de **um turno**
 * (E4-S7e): a 1ª é o `user` abridor (ou a `markerAt`), o resto é `assistant`.
 * O `marker` entra na mensagem de índice `markerAt` (default 0) — a E4-S3 o põe
 * no **resto** (última) para provar que o resto foi de fato ingerido.
 *
 * Antes alternava 1:1, o que criava `count/2` turnos: no regime por turno a
 * leitura pararia na 1ª fronteira e a fixture testaria um mundo que não existe
 * (o banco real tem razão 8,6:1).
 */
async function createKiloDb(
  path: string,
  sessionId: string,
  marker: string,
  count = BATCH,
  markerAt = 0,
  markerSentence?: string,
): Promise<void> {
  const spec = "node:sqlite";
  const mod = (await import(spec)) as {
    DatabaseSync: new (p: string) => {
      exec: (sql: string) => void;
      prepare: (sql: string) => { run: (...a: unknown[]) => void };
      close: () => void;
    };
  };
  const db = new mod.DatabaseSync(path);
  db.exec(
    "CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);",
  );
  db.exec(
    "CREATE TABLE part (id TEXT, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);",
  );
  const insMsg = db.prepare(
    "INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?,?,?,?,?)",
  );
  const insPart = db.prepare(
    "INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?,?,?,?,?,?)",
  );
  const base = Date.now() - count * 1000;
  // O marcador nomeia um projeto ÚNICO por execução: sem isso, o fato "código
  // secreto do projeto Orion" contradiz os de execuções anteriores e a
  // supersessão do Graphiti o esconde do recall (o workspace `alfa` é
  // compartilhado e acumula execuções).
  const markerText =
    markerSentence ?? `O codigo secreto do projeto ${marker} e ${marker}_42, decidido por Ana.`;
  for (let i = 0; i < count; i++) {
    const id = `msg_e2e_${String(i).padStart(3, "0")}`;
    const ts = base + i * 1000;
    const role = i === 0 || i === markerAt ? "user" : "assistant";
    const text =
      i === markerAt
        ? markerText
        : `Mensagem ${i} da conversa de teste sobre o projeto Orion e seus servicos.`;
    insMsg.run(id, sessionId, ts, ts, JSON.stringify({ role, mode: "code" }));
    insPart.run(
      `prt_${i}`,
      id,
      sessionId,
      ts,
      ts,
      JSON.stringify({ type: "text", text }),
    );
  }
  db.close();
}

interface CapturedIngest {
  url: string;
  method: string;
  body: Record<string, unknown>;
}

interface SagaProxy {
  url: string;
  captured: CapturedIngest[];
  close: () => Promise<void>;
}

/**
 * Proxy HTTP local REAL: recebe o request do plugin e encaminha para o memtier
 * destino. A captura é feita no corpo JSON antes do forward; a resposta volta
 * sem alteração.
 */
async function startSagaProxy(targetUrl: string): Promise<SagaProxy> {
  const captured: CapturedIngest[] = [];
  const target = new URL(targetUrl);
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array));
    const raw = Buffer.concat(chunks).toString("utf8");
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      parsed = {};
    }
    const path = req.url ?? "/";
    if (path === "/v1/ingest") {
      captured.push({ url: path, method: req.method ?? "", body: parsed });
    }
    try {
      const upstream = await fetch(new URL(path, target), {
        method: req.method,
        headers: req.headers as Record<string, string>,
        body: req.method === "GET" || req.method === "HEAD" ? undefined : raw || undefined,
      });
      res.writeHead(upstream.status, {
        "Content-Type": upstream.headers.get("content-type") ?? "application/json",
      });
      res.end(await upstream.text());
    } catch (err) {
      res.writeHead(502, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ detail: `saga proxy upstream failed: ${String(err)}` }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object", "proxy sem endereço");
  return {
    url: `http://127.0.0.1:${(address as { port: number }).port}`,
    captured,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function postJson(
  url: string,
  path: string,
  token: string,
  body: Record<string, unknown>,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${url}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, json };
}

/** Poll do `/v1/recall` real até o marcador aparecer (efeito do outro lado). */
async function waitForFact(marker: string): Promise<boolean> {
  const client = new MemtierClient({ url: MEMTIER_URL, workspace: WS, program: PROGRAM, token: TOKEN });
  const start = Date.now();
  while (Date.now() - start < WORKER_TIMEOUT_MS) {
    try {
      const res = await client.recall(marker, { limit: 10 });
      if (res.facts.some((f) => f.fact.includes(marker))) return true;
    } catch {
      // memtier momentaneamente fora — tenta de novo.
    }
    await new Promise((r) => setTimeout(r, 15000));
  }
  return false;
}

test(
  "e2e: lote real do banco ⇒ /v1/ingest 202 e episódio aparece no grafo",
  { skip: !E2E },
  async () => {
    assert.ok(
      TOKEN,
      "E2E_INGEST_TOKEN (ou E2E_TOKEN) é obrigatório em E2E=1 — nunca fabricar credencial",
    );

    const base = mkdtempSync(join(tmpdir(), "graph-e2e-e4-"));
    const dir = join(base, WS);
    const kiloDir = join(dir, ".kilo");
    mkdirSync(kiloDir, { recursive: true });
    const dbPath = join(kiloDir, "kilo.db");
    const tokenFile = join(kiloDir, "graph-key.json");
    writeFileSync(
      tokenFile,
      JSON.stringify({ token: TOKEN, workspace: WS, program: PROGRAM }),
    );
    const sessionId = `ses_e2e_${Date.now().toString(36)}`;
    const marker = `ORION_${Date.now().toString(36)}`;
    process.env.KILO_DB = dbPath;
    await createKiloDb(dbPath, sessionId, marker);

    // Derivado = `<stem>-<sha1 8>`; o token legado é escopado ao nome EXATO, então
    // o boot PINA a identidade via `daemon.workspace`.
    assert.match(workspaceName(dir), new RegExp(`^${WS}-[0-9a-f]{8}$`));

    const hooks = await pluginModule.server(
      { project: { worktree: dir }, client: runtimeClient(kiloDir) },
      {
        daemon: { url: MEMTIER_URL, token_file: tokenFile, program: PROGRAM, workspace: WS, health_timeout_ms: 3000 },
        ingest: { enabled: true, batch_size: BATCH },
        debug: true,
      },
    );

    try {
      const event = hooks.event;
      assert.ok(event, "o hook `event` deve estar registrado");

      const start = Date.now();
      await event({
        event: { type: "message.updated", properties: { info: { sessionID: sessionId } } },
      });
      const hookMs = Date.now() - start;
      // FR-203: o hook não bloqueia — resolve antes de a ingestão terminar.
      assert.ok(hookMs < 1000, `hook bloqueou o turno: ${hookMs}ms`);

      // Efeito LADO PLUGIN: o estado foi persistido (lote aceito) e o cursor
      // avançou sobre o último rolê lido.
      const statePath = join(dir, INGEST_STATE_REL_PATH);
      const deadline = Date.now() + 20000;
      let st = loadState(statePath);
      while (st.sentBatchHashes.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 100));
        st = loadState(statePath);
      }
      assert.equal(st.sentBatchHashes.length, 1, "um hash de lote deve ser gravado");
      assert.ok(st.sessions[sessionId], "o cursor da sessão deve ser persistido");

      // Efeito DO OUTRO LADO: o worker do memtier processou e o fato aparece.
      const found = await waitForFact(marker);
      assert.ok(found, `episódio não apareceu no grafo (marcador ${marker})`);
    } finally {
      await hooks.dispose?.();
      delete process.env.KILO_DB;
      rmSync(base, { recursive: true, force: true });
    }
  },
);

test(
  "e2e: segundo message.updated com o cursor já avançado NÃO reenvia",
  { skip: !E2E },
  async () => {
    assert.ok(TOKEN, "E2E_INGEST_TOKEN (ou E2E_TOKEN) é obrigatório em E2E=1");

    const base = mkdtempSync(join(tmpdir(), "graph-e2e-e4b-"));
    const dir = join(base, WS);
    const kiloDir = join(dir, ".kilo");
    mkdirSync(kiloDir, { recursive: true });
    const dbPath = join(kiloDir, "kilo.db");
    const tokenFile = join(kiloDir, "graph-key.json");
    writeFileSync(
      tokenFile,
      JSON.stringify({ token: TOKEN, workspace: WS, program: PROGRAM }),
    );
    const sessionId = `ses_e2e_${Date.now().toString(36)}`;
    process.env.KILO_DB = dbPath;
    await createKiloDb(dbPath, sessionId, `ORION_${Date.now().toString(36)}`);

    const hooks = await pluginModule.server(
      { project: { worktree: dir }, client: runtimeClient(kiloDir) },
      {
        daemon: { url: MEMTIER_URL, token_file: tokenFile, program: PROGRAM, workspace: WS, health_timeout_ms: 3000 },
        ingest: { enabled: true, batch_size: BATCH },
        debug: true,
      },
    );

    try {
      const event = hooks.event!;
      await event({
        event: { type: "message.updated", properties: { info: { sessionID: sessionId } } },
      });
      const statePath = join(dir, INGEST_STATE_REL_PATH);
      const deadline = Date.now() + 20000;
      while (loadState(statePath).sentBatchHashes.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 100));
      }
      const after1 = loadState(statePath);
      assert.equal(after1.sentBatchHashes.length, 1);

      // Segundo gatilho: as mensagens já foram lidas (cursor avançado) e não há
      // pendentes ⇒ nenhum novo hash.
      await event({
        event: { type: "message.updated", properties: { info: { sessionID: sessionId } } },
      });
      await new Promise((r) => setTimeout(r, 500));
      const after2 = readFileSync(statePath, "utf-8");
      assert.equal(JSON.parse(after2).sentBatchHashes.length, 1, "não deve reenviar");
    } finally {
      await hooks.dispose?.();
      delete process.env.KILO_DB;
      rmSync(base, { recursive: true, force: true });
    }
  },
);

/**
 * E4-S3/S7 — `session.idle` fecha um turno **aberto** jovem.
 *
 * Um turno de 3 mensagens não fecha por fronteira nem por teto; o
 * `message.updated` não o envia (decisão 1 da E4-S7: sem limiar, turno aberto
 * espera). O `session.idle` **afirma** que o turno acabou (`closedByAge`) e o
 * drena. Prova o efeito do outro lado: o marcador aparece no grafo.
 */
/**
 * `true` quando algum episódio contém fatos de AMBAS as consultas — prova de que
 * os dois trechos foram para o mesmo episódio (o cabeçalho e o corpo). Sem isso,
 * a asserção de "pedido no topo" só olharia que o turno foi ingerido.
 */
async function episodesForBoth(
  url: string,
  workspace: string,
  program: string,
  token: string,
  qa: string,
  qb: string,
): Promise<boolean> {
  const client = new MemtierClient({ url, workspace, program, token });
  const idsFor = async (q: string): Promise<Set<string>> => {
    const ids = new Set<string>();
    for (let i = 0; i < 6; i++) {
      try {
        const res = await client.recall(q, { limit: 20 });
        for (const f of res.facts as Array<{ episodes?: string[] }>) {
          for (const e of f.episodes ?? []) ids.add(e);
        }
      } catch {
        // memtier momentaneamente fora — tenta de novo.
      }
      if (ids.size > 0) break;
      await new Promise((r) => setTimeout(r, 15000));
    }
    return ids;
  };
  const a = await idsFor(qa);
  const b = await idsFor(qb);
  return [...a].some((e) => b.has(e));
}

/** Cria um `kilo.db` com `turns` turnos; cada turno tem 1 `user` + N assistants. */
async function createTurnDb(
  path: string,
  sessionId: string,
  turnSizes: number[],
  prefix: string,
): Promise<void> {
  const spec = "node:sqlite";
  const mod = (await import(spec)) as {
    DatabaseSync: new (p: string) => {
      exec: (sql: string) => void;
      prepare: (s: string) => { run: (...a: unknown[]) => void };
      close: () => void;
    };
  };
  const db = new mod.DatabaseSync(path);
  db.exec(
    "CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);",
  );
  db.exec(
    "CREATE TABLE part (id TEXT, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);",
  );
  const insMsg = db.prepare(
    "INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?,?,?,?,?)",
  );
  const insPart = db.prepare(
    "INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?,?,?,?,?,?)",
  );
  const base = Date.now() - turnSizes.reduce((a, b) => a + b, 0) * 1000;
  let n = 0;
  let ts = base;
  for (let t = 0; t < turnSizes.length; t++) {
    for (let i = 0; i < turnSizes[t]!; i++, n++, ts += 1000) {
      const id = `msg_e2e_${String(n).padStart(3, "0")}`;
      const role = i === 0 ? "user" : "assistant";
      const text =
        i === 0
          ? `${prefix} pedido do turno ${t}: codigo ${prefix}_T${t}, decidido por Ana.`
          : `${prefix}_T${t} resposta ${i} sobre o projeto e seus servicos.`;
      insMsg.run(id, sessionId, ts, ts, JSON.stringify({ role, mode: "code" }));
      insPart.run(`prt_${n}`, id, sessionId, ts, ts, JSON.stringify({ type: "text", text }));
    }
  }
  db.close();
}

test(
  "e2e: session.idle fecha e envia o turno aberto",
  { skip: !E2E },
  async () => {
    assert.ok(TOKEN, "E2E_INGEST_TOKEN (ou E2E_TOKEN) é obrigatório em E2E=1");

    const base = mkdtempSync(join(tmpdir(), "graph-e2e-e4d-"));
    const dir = join(base, WS);
    const kiloDir = join(dir, ".kilo");
    mkdirSync(kiloDir, { recursive: true });
    const dbPath = join(kiloDir, "kilo.db");
    const tokenFile = join(kiloDir, "graph-key.json");
    writeFileSync(
      tokenFile,
      JSON.stringify({ token: TOKEN, workspace: WS, program: PROGRAM }),
    );
    const sessionId = `ses_e2e_${Date.now().toString(36)}`;
    const marker = `VEGA_${Date.now().toString(36)}`;
    // UM turno de 3 mensagens (nada fecha por teto nem por fronteira).
    process.env.KILO_DB = dbPath;
    await createTurnDb(dbPath, sessionId, [3], marker);

    const hooks = await pluginModule.server(
      { project: { worktree: dir }, client: runtimeClient(kiloDir) },
      {
        daemon: { url: MEMTIER_URL, token_file: tokenFile, program: PROGRAM, workspace: WS, health_timeout_ms: 3000 },
        ingest: { enabled: true, batch_size: BATCH },
        debug: true,
      },
    );

    try {
      const event = hooks.event!;
      const statePath = join(dir, INGEST_STATE_REL_PATH);

      // `message.updated` primeiro: turno ABERTO ⇒ nada sai (decisão 1).
      await event({
        event: { type: "message.updated", properties: { info: { sessionID: sessionId } } },
      });
      await new Promise((r) => setTimeout(r, 500));
      assert.equal(
        loadState(statePath).sentBatchHashes.length,
        0,
        "turno aberto não é enviado por message.updated",
      );

      // `session.idle` afirma o fim do turno ⇒ envia e o cursor cobre as 3.
      await event({
        event: { type: "session.idle", properties: { sessionID: sessionId } },
      });
      const deadline2 = Date.now() + 20000;
      while (loadState(statePath).sentBatchHashes.length < 1 && Date.now() < deadline2) {
        await new Promise((r) => setTimeout(r, 100));
      }
      const st = loadState(statePath);
      assert.equal(st.sentBatchHashes.length, 1, "o turno aberto é enviado no idle");
      assert.equal(st.sessions[sessionId]!.last_id, "msg_e2e_002", "cursor cobre as 3");
      assert.ok(await waitForFact(`${marker}_T0`), "o turno deve aparecer no grafo");
    } finally {
      await hooks.dispose?.();
      delete process.env.KILO_DB;
      rmSync(base, { recursive: true, force: true });
    }
  },
);

/**
 * E4-S2 — PoE do ADR-008: **reprocessar o mesmo lote NÃO gera um novo episódio**.
 *
 * Escopo honesto desta prova: o memtier **não** deduplica arestas (medido no
 * ADR-008: `RELATES_TO` 9→11 ao ingerir 2×; episódios 1→2 sempre crescem). A
 * garantia do plugin (`sentBatchHashes`) impede o **reenvio**, então nenhuma
 * aresta nova pode nascer — a ausência de reenvio é o invariante provado aqui.
 *
 * O teste força o cenário do L-3 (cursor ao início com o hash **preservado**): o
 * lote é relido do banco, o hash barra o envio, e o **conjunto de UUIDs de
 * episódio** do `/v1/recall` fica estável. Comparar o conjunto de episódios
 * detecta a duplicação (um reenvio criaria episódio NOVO — 1→2); não medimos a
 * contagem de arestas diretamente (o `/v1/recall` não as expõe), mas um reenvio
 * seria visível como episódio novo. É a discriminação que o contrato do memtier
 * permite.
 */
test(
  "e2e: reprocessar o mesmo lote NÃO duplica o grafo (sentBatchHashes barra)",
  { skip: !E2E },
  async () => {
    assert.ok(TOKEN, "E2E_INGEST_TOKEN (ou E2E_TOKEN) é obrigatório em E2E=1");

    const base = mkdtempSync(join(tmpdir(), "graph-e2e-e4c-"));
    const dir = join(base, WS);
    const kiloDir = join(dir, ".kilo");
    mkdirSync(kiloDir, { recursive: true });
    const dbPath = join(kiloDir, "kilo.db");
    const tokenFile = join(kiloDir, "graph-key.json");
    writeFileSync(
      tokenFile,
      JSON.stringify({ token: TOKEN, workspace: WS, program: PROGRAM }),
    );
    const sessionId = `ses_e2e_${Date.now().toString(36)}`;
    const marker = `ZENITH_${Date.now().toString(36)}`;
    process.env.KILO_DB = dbPath;
    await createKiloDb(dbPath, sessionId, marker);

    const hooks = await pluginModule.server(
      { project: { worktree: dir }, client: runtimeClient(kiloDir) },
      {
        daemon: { url: MEMTIER_URL, token_file: tokenFile, program: PROGRAM, workspace: WS, health_timeout_ms: 3000 },
        ingest: { enabled: true, batch_size: BATCH },
        debug: true,
      },
    );

    try {
      const event = hooks.event!;
      const statePath = join(dir, INGEST_STATE_REL_PATH);
      const waitHash = async () => {
        const deadline = Date.now() + 20000;
        while (loadState(statePath).sentBatchHashes.length === 0 && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 100));
        }
      };

      // 1º envio (aceito). Espera o worker processar (efeito do outro lado).
      await event({
        event: { type: "message.updated", properties: { info: { sessionID: sessionId } } },
      });
      await waitHash();
      const st1 = loadState(statePath);
      assert.equal(st1.sentBatchHashes.length, 1);
      const hash = st1.sentBatchHashes[0]!;
      assert.ok(await waitForFact(marker), "o episódio deve aparecer no grafo");

      const client = new MemtierClient({
        url: MEMTIER_URL,
        workspace: WS,
        program: PROGRAM,
        token: TOKEN,
      });
      // Identidade do episódio (UUIDs): reingestão das mesmas mensagens cria um
      // episódio NOVO (ADR-008: episódios 1→2). Comparar o CONJUNTO de UUIDs é
      // robusto a extração ainda em voo (a mesma mensagem reusa o mesmo
      // episódio); uma duplicação introduz um UUID novo.
      const episodeSet = async (): Promise<string[]> => {
        const res = await client.recall(marker, { limit: 20 });
        const ids = new Set<string>();
        for (const f of res.facts as Array<{ episodes?: string[] }>) {
          for (const e of f.episodes ?? []) ids.add(e);
        }
        return [...ids].sort();
      };
      // Estabiliza: o worker forma o episódio/arestas de forma assíncrona.
      let before = await episodeSet();
      for (let i = 0; i < 6 && before.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 10000));
        before = await episodeSet();
      }
      let stable = before;
      for (let i = 0; i < 3; i++) {
        await new Promise((r) => setTimeout(r, 10000));
        const s = await episodeSet();
        if (JSON.stringify(s) === JSON.stringify(stable)) break;
        stable = s;
      }
      before = stable;
      assert.ok(before.length >= 1, "o episódio deve existir antes da releitura");

      // Simula L-3 parcial: o CURSOR volta ao início (estado "perdido"), mas o
      // `sentBatchHashes` sobrevive — é a prova de idempotência. O lote é
      // relido; o hash barra o reenvio.
      saveState(statePath, { strategy: "turn-v1", sessions: {}, sentBatchHashes: [hash] });

      await event({
        event: { type: "message.updated", properties: { info: { sessionID: sessionId } } },
      });
      // Espera a rotina terminar (cursor volta a avançar sobre o lote).
      const deadline = Date.now() + 20000;
      while (!loadState(statePath).sessions[sessionId] && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 100));
      }
      const st2 = loadState(statePath);
      assert.equal(
        st2.sentBatchHashes.length,
        1,
        "o hash já conhecido NÃO deve gerar novo envio",
      );

      // O grafo não cresceu: o mesmo conjunto de episódios (nenhum UUID novo).
      const after = await episodeSet();
      assert.deepEqual(
        after,
        before,
        `episódios mudaram: [${before}] → [${after}] (duplicou)`,
      );
    } finally {
      await hooks.dispose?.();
      delete process.env.KILO_DB;
      rmSync(base, { recursive: true, force: true });
    }
  },
);

// ---------------------------------------------------------------------------
// E4-S7e — o que só o servidor prova: turno inteiro, continuação, flush por idade
// ---------------------------------------------------------------------------

test(
  "e2e: turno inteiro vira um episódio com o pedido no topo",
  { skip: !E2E },
  async () => {
    assert.ok(TOKEN, "E2E_INGEST_TOKEN (ou E2E_TOKEN) é obrigatório em E2E=1");
    const base = mkdtempSync(join(tmpdir(), "graph-e2e-e4s7a-"));
    const dir = join(base, WS);
    const kiloDir = join(dir, ".kilo");
    mkdirSync(kiloDir, { recursive: true });
    const dbPath = join(kiloDir, "kilo.db");
    const tokenFile = join(kiloDir, "graph-key.json");
    writeFileSync(tokenFile, JSON.stringify({ token: TOKEN, workspace: WS, program: PROGRAM }));
    const sessionId = `ses_e2e_${Date.now().toString(36)}`;
    const marker = `SIRIUS_${Date.now().toString(36)}`;
    process.env.KILO_DB = dbPath;
    // 3 turnos de 3 mensagens de conteúdo cada.
    await createTurnDb(dbPath, sessionId, [3, 3, 3], marker);

    const hooks = await pluginModule.server(
      { project: { worktree: dir }, client: runtimeClient(kiloDir) },
      {
        daemon: { url: MEMTIER_URL, token_file: tokenFile, program: PROGRAM, workspace: WS, health_timeout_ms: 3000 },
        ingest: { enabled: true, batch_size: BATCH },
        debug: true,
      },
    );
    try {
      const statePath = join(dir, INGEST_STATE_REL_PATH);
      // `message.updated` no turno 2: o TURNO 1 (fechado pela fronteira) sai, e
      // o laço para no turno 2 (aberto). Marca o 1º fato ANTES de asserir a
      // ausência do 3º (o worker é serial, ~70-115 s/job).
      await hooks.event!({
        event: { type: "message.updated", properties: { info: { sessionID: sessionId } } },
      });
      // Só o TURNO 1 (fechado pela fronteira) foi enviado; o turno 2 ficou
      // aberto. `waitForFact` no marcador do turno 1 antes de assertar o estado
      // (o worker é serial: o 1º fato marca o processamento).
      assert.ok(await waitForFact(`${marker}_T0`), "o turno 1 deve aparecer");
      const st = loadState(statePath);
      assert.equal(st.sentBatches?.length ?? 0, 1, "só o turno 1 foi enviado");
      assert.equal(st.sessions[sessionId]?.last_id, "msg_e2e_002", "cursor no fim do turno 1");

      // O corpo do 1º envio começa no PEDIDO: um episódio tem de conter o
      // texto exclusivo da `user` abridora E o da resposta do turno 0.
      const sameEpisode = await episodesForBoth(
        MEMTIER_URL, WS, PROGRAM, TOKEN, "pedido do turno 0", `${marker}_T0 resposta 1`,
      );
      assert.ok(sameEpisode, "o episódio do turno 1 deve conter o pedido e as respostas");
    } finally {
      await hooks.dispose?.();
      delete process.env.KILO_DB;
      rmSync(base, { recursive: true, force: true });
    }
  },
);

test(
  "e2e: turno que excede o cap gera continuação com o cabeçalho",
  { skip: !E2E },
  async () => {
    assert.ok(TOKEN, "E2E_INGEST_TOKEN (ou E2E_TOKEN) é obrigatório em E2E=1");
    const base = mkdtempSync(join(tmpdir(), "graph-e2e-e4s7b-"));
    const dir = join(base, WS);
    const kiloDir = join(dir, ".kilo");
    mkdirSync(kiloDir, { recursive: true });
    const dbPath = join(kiloDir, "kilo.db");
    const tokenFile = join(kiloDir, "graph-key.json");
    writeFileSync(tokenFile, JSON.stringify({ token: TOKEN, workspace: WS, program: PROGRAM }));
    const sessionId = `ses_e2e_${Date.now().toString(36)}`;
    const marker = `TAURUS_${Date.now().toString(36)}`;
    process.env.KILO_DB = dbPath;
    // Um turno de 70 mensagens de conteúdo (teto 60) ⇒ 2 fatias.
    await createTurnDb(dbPath, sessionId, [70], marker);

    const hooks = await pluginModule.server(
      { project: { worktree: dir }, client: runtimeClient(kiloDir) },
      {
        daemon: { url: MEMTIER_URL, token_file: tokenFile, program: PROGRAM, workspace: WS, health_timeout_ms: 3000 },
        ingest: { enabled: true, batch_size: 60 },
        debug: true,
      },
    );
    try {
      const statePath = join(dir, INGEST_STATE_REL_PATH);
      await hooks.event!({
        event: { type: "session.idle", properties: { sessionID: sessionId } },
      });
      const deadline = Date.now() + 20000;
      while ((loadState(statePath).sentBatches?.length ?? 0) < 2 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 100));
      }
      const st = loadState(statePath);
      assert.equal(st.sentBatches?.length, 2, "duas fatias aceitas");
      // A 2ª fatia leva o PEDIDO no topo: conteúdo exclusivo da continuação
      // (`resposta 69`, só na 2ª fatia) tem de coabitar um episódio com o texto
      // exclusivo do abridor (`pedido do turno 0`). Sem o cabeçalho, a 2ª fatia
      // seria só respostas e os dois conjuntos de episódios seriam disjuntos.
      // A 2ª fatia leva o PEDIDO no topo: o texto exclusivo da cauda
      // (`resposta 69`, só na 2ª fatia) tem de coabitar um episódio com o do
      // abridor (`pedido do turno 0`). Sem o cabeçalho, seriam disjuntos.
      const sameEpisode = await episodesForBoth(
        MEMTIER_URL, WS, PROGRAM, TOKEN, "pedido do turno 0", "resposta 69",
      );
      assert.ok(sameEpisode, "a continuação deve carregar o cabeçalho no mesmo episódio");
    } finally {
      await hooks.dispose?.();
      delete process.env.KILO_DB;
      rmSync(base, { recursive: true, force: true });
    }
  },
);

test(
  "e2e: flush por idade envia o turno aberto",
  { skip: !E2E },
  async () => {
    assert.ok(TOKEN, "E2E_INGEST_TOKEN (ou E2E_TOKEN) é obrigatório em E2E=1");
    const base = mkdtempSync(join(tmpdir(), "graph-e2e-e4s7c-"));
    const dir = join(base, WS);
    const kiloDir = join(dir, ".kilo");
    mkdirSync(kiloDir, { recursive: true });
    const dbPath = join(kiloDir, "kilo.db");
    const tokenFile = join(kiloDir, "graph-key.json");
    writeFileSync(tokenFile, JSON.stringify({ token: TOKEN, workspace: WS, program: PROGRAM }));
    const sessionId = `ses_e2e_${Date.now().toString(36)}`;
    const marker = `AURIGA_${Date.now().toString(36)}`;
    process.env.KILO_DB = dbPath;
    await createTurnDb(dbPath, sessionId, [3], marker);

    const hooks = await pluginModule.server(
      { project: { worktree: dir }, client: runtimeClient(kiloDir) },
      {
        daemon: { url: MEMTIER_URL, token_file: tokenFile, program: PROGRAM, workspace: WS, health_timeout_ms: 3000 },
        // Idade curta: o timer do hook dispara em ~1 s (a option não tem schema
        // que rejeite a chave).
        ingest: { enabled: true, batch_size: BATCH, turn_max_age_ms: 1000 },
        debug: true,
      },
    );
    try {
      // Só `message.updated`: o turno fica aberto e o timer de idade o envia.
      await hooks.event!({
        event: { type: "message.updated", properties: { info: { sessionID: sessionId } } },
      });
      assert.ok(
        await waitForFact(marker),
        "o flush por idade deve ingerir o turno aberto",
      );
    } finally {
      await hooks.dispose?.();
      delete process.env.KILO_DB;
      rmSync(base, { recursive: true, force: true });
    }
  },
);

test(
  "e2e: saga chega ao memtier com o sessionID correto da sessão",
  { skip: !E2E },
  async () => {
    assert.ok(TOKEN, "E2E_INGEST_TOKEN (ou E2E_TOKEN) é obrigatório em E2E=1");
    const base = mkdtempSync(join(tmpdir(), "graph-e2e-saga-"));
    const dir = join(base, WS);
    const kiloDir = join(dir, ".kilo");
    mkdirSync(kiloDir, { recursive: true });
    const dbPath = join(kiloDir, "kilo.db");
    const tokenFile = join(kiloDir, "graph-key.json");
    writeFileSync(tokenFile, JSON.stringify({ token: TOKEN, workspace: WS, program: PROGRAM }));
    const sessionId = `ses_e2e_saga_${Date.now().toString(36)}`;
    const otherSessionId = `ses_e2e_other_${Date.now().toString(36)}`;
    const marker = `SAGA_${Date.now().toString(36)}`;
    const proxy = await startSagaProxy(MEMTIER_URL);
    process.env.KILO_DB = dbPath;
    await createKiloDb(dbPath, sessionId, marker, 3);

    let hooks: Awaited<ReturnType<typeof pluginModule.server>> | null = null;
    try {
      hooks = await pluginModule.server(
        { project: { worktree: dir }, client: runtimeClient(kiloDir) },
        {
          daemon: { url: proxy.url, token_file: tokenFile, program: PROGRAM, workspace: WS, health_timeout_ms: 3000 },
          ingest: { enabled: true, batch_size: BATCH },
          debug: true,
        },
      );

      await (hooks.event as NonNullable<typeof hooks.event>)({
        event: { type: "session.idle", properties: { sessionID: sessionId } },
      } as never);

      const statePath = join(dir, INGEST_STATE_REL_PATH);
      const deadline = Date.now() + 20000;
      while (proxy.captured.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(proxy.captured.length, 1, "exatamente um POST /v1/ingest deve ser capturado");
      const sent = proxy.captured[0]!;
      assert.equal(sent.method, "POST");
      assert.equal(sent.url, "/v1/ingest");
      assert.equal(sent.body.workspace, WS);
      assert.equal(sent.body.program, PROGRAM);
      assert.ok(String(sent.body.body ?? "").includes("user:"), "corpo do episódio deve conter user");
      assert.equal(sent.body.saga, sessionId, "`saga` deve ser o sessionID do evento");
      assert.notEqual(sent.body.saga, otherSessionId);

      // Efeito local coerente: esta sessão foi a ingerida.
      let st = loadState(statePath);
      const stateDeadline = Date.now() + 20000;
      while (!st.sessions[sessionId] && Date.now() < stateDeadline) {
        await new Promise((r) => setTimeout(r, 100));
        st = loadState(statePath);
      }
      assert.ok(st.sessions[sessionId], "cursor deve ser persistido para a sessão do saga");
      assert.equal(st.sessions[otherSessionId], undefined);

      // Efeito no memtier: o marcador aparece no recall real. Se a rota de
      // episódios expuser saga (campo direto ou nome equivalente), exige o
      // mesmo sessionId; se não expuser, o teste não inventa contrato.
      assert.ok(await waitForFact(marker), "episódio do saga deve aparecer no grafo");
      const client = new MemtierClient({ url: MEMTIER_URL, workspace: WS, program: PROGRAM, token: TOKEN });
      const recall = await client.recall(marker, { limit: 10 });
      const episodeIds = [
        ...new Set(recall.facts.flatMap((f) => (f.episodes ?? []).filter(Boolean))),
      ].slice(0, 5);
      assert.ok(episodeIds.length > 0, "recall deve trazer episode uuids");
      for (let i = 0; i < episodeIds.length; i += 5) {
        const batch = episodeIds.slice(i, i + 5);
        const resolved = await postJson(MEMTIER_URL, "/v1/memory/episodes", TOKEN, {
          workspace: WS,
          program: PROGRAM,
          uuids: batch,
        });
        assert.equal(resolved.status, 200);
        assert.equal(resolved.json.resolved, batch.length);
        const episodes = (resolved.json.episodes as Array<Record<string, unknown>> | undefined) ?? [];
        assert.equal(episodes.length, batch.length);
        const withMarker = episodes.filter((episode) => String(episode.content ?? "").includes(marker));
        assert.ok(withMarker.length >= 1, "pelo menos um episódio resolvido deve conter o marcador");
        for (const episode of withMarker) {
          const sagaField = episode.saga ?? episode.saga_name ?? episode.sagaName;
          if (typeof sagaField === "string" && sagaField) {
            assert.equal(sagaField, sessionId);
          }
          // `name` é nome do EPISÓDIO (`ep-<job8>` por default no memtier), não
          // saga. Não confundir os dois campos.
          const name = typeof episode.name === "string" ? episode.name : "";
          assert.ok(name.startsWith("ep-") || name === sessionId || name.includes(sessionId), `nome de episódio inesperado: ${name}`);
        }
      }
    } finally {
      await hooks?.dispose?.();
      await proxy.close();
      delete process.env.KILO_DB;
      rmSync(base, { recursive: true, force: true });
    }
  },
);
