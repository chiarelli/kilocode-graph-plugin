/**
 * E3b-S3 — E2E real do registro do MCP (gated `E2E=1`).
 *
 * Roda contra a stack REAL do memtier (`127.0.0.1:8400`, de pé). Prova o efeito
 * ponta a ponta exigido pela E3b ("tools listáveis/chamáveis via cliente MCP"):
 *
 *   1. O plugin **boota** de verdade (`server(ctx, options)`) num workspace sem
 *      `kilo.jsonc` definindo o MCP (registro **implícito**). Um espião de
 *      `client.mcp` captura o `McpRemoteConfig` que o plugin registraria.
 *   2. O config capturado aponta para o `/v1/mcp` real com o bearer do workspace.
 *   3. Um cliente MCP real (JSON-RPC sobre Streamable HTTP) **conecta** nesse
 *      `/v1/mcp` e prova o efeito do outro lado: as **8 tools**
 *      (`recall`/`ingest`/`code_search`/`code_sync`) listam, e `recall` e
 *      `code_search` são **chamáveis** (`isError:false`).
 *
 * Pré-requisito do bearer: `/v1/mcp` é rota PROTEGIDA (401 sem token, medido).
 *
 * Token (D-1/D-2 corrigidos): vem de `E2E_MCP_TOKEN` (dedicado) ou de
 * `KILOCODE_GRAPH_TOKEN`. **Não** usa `E2E_TOKEN` — esse é escopado ao workspace
 * `alfa` e, passado globalmente, derruba este teste (D-1). E **não** cai em
 * `.kilo/graph-key.json` (fallback silencioso que produzia verde falso — D-2):
 * em `E2E=1` a ausência do token é **falha**, não skip.
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import pluginModule from "../../src/index.ts";
import type {
  KiloLikeClient,
  KiloMcpClient,
  McpRemoteConfig,
} from "../../src/mcp/register.ts";
import { isValidUuid } from "../../src/inject/uuid.ts";
import { workspaceName } from "../../src/workspace.ts";

const E2E = process.env.E2E === "1";
const MEMTIER_URL = process.env.KILOCODE_GRAPH_URL ?? "http://127.0.0.1:8400";
/**
 * Workspace do bearer real. O token de `graph-key.json` é escopado ao nome
 * EXATO (que carrega o hash do caminho — `kilocode-graph-plugin-b3527df0` numa
 * máquina), então o nome é configurável como nas outras suítes: sem o override
 * o teste falha por escopo, não por contrato.
 */
const WS = process.env.E2E_MCP_WS ?? "kilocode-graph-plugin";
/** Programa do escopo do bearer (o `graph-key.json` real usa `graphplugin`). */
const PROGRAM = process.env.E2E_PROGRAM ?? "graphplugin";

/**
 * Token do workspace REAL do MCP. **Nunca** cai em fallback silencioso (D-2):
 * env `E2E_MCP_TOKEN` (dedicado) > `KILOCODE_GRAPH_TOKEN`. O `graph-key.json`
 * **não** é fonte aqui — se o teste dependesse dele, `E2E=1` sem secret nenhum
 * passaria, mascarando a falta de injeção de credencial. O `E2E_TOKEN` global
 * (escopo `alfa`) é deliberadamente ignorado: era a causa do vermelho (D-1).
 */
const TOKEN = process.env.E2E_MCP_TOKEN ?? process.env.KILOCODE_GRAPH_TOKEN ?? "";

/** Cliente MCP mínimo: JSON-RPC 2.0 sobre Streamable HTTP (POST). */
async function mcpRequest(
  config: McpRemoteConfig,
  method: string,
  params: Record<string, unknown>,
  id: number,
): Promise<{ result?: unknown; error?: unknown }> {
  const res = await fetch(config.url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(config.headers ?? {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  assert.ok(res.ok, `MCP HTTP ${res.status} em ${method}`);
  return (await res.json()) as { result?: unknown; error?: unknown };
}

/** Lista as tools do MCP (initialize + tools/list) e devolve os nomes. */
async function listTools(config: McpRemoteConfig): Promise<string[]> {
  const init = await mcpRequest(
    config,
    "initialize",
    {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "e3b-e2e", version: "1" },
    },
    1,
  );
  assert.ok(init.result, `initialize falhou: ${JSON.stringify(init.error)}`);

  const list = await mcpRequest(config, "tools/list", {}, 2);
  const tools = (list.result as { tools?: Array<{ name: string }> } | undefined)?.tools;
  assert.ok(Array.isArray(tools), `tools/list sem tools: ${JSON.stringify(list)}`);
  return tools.map((t) => t.name);
}

/** Chama uma tool e devolve o resultado bruto do JSON-RPC. */
async function callTool(
  config: McpRemoteConfig,
  name: string,
  args: Record<string, unknown>,
): Promise<{ content?: Array<{ text?: string }>; isError?: boolean }> {
  const res = await mcpRequest(config, "tools/call", { name, arguments: args }, 3);
  assert.ok(res.result, `tools/call ${name} falhou: ${JSON.stringify(res.error)}`);
  return res.result as { content?: Array<{ text?: string }>; isError?: boolean };
}

/** Espião de `client.mcp`: captura o `McpRemoteConfig` do `add`. */
function spyMcp(): { client: KiloLikeClient; registered: () => McpRemoteConfig | undefined } {
  let config: McpRemoteConfig | undefined;
  const mcp: KiloMcpClient = {
    status: async () => ({ data: {} }),
    add: async (opts) => {
      config = opts.body.config;
      return { data: {} };
    },
    connect: async () => ({ data: {} }),
    disconnect: async () => ({ data: {} }),
  };
  return { client: { mcp }, registered: () => config };
}

test("e2e: registro implícito do MCP + 8 tools reais listáveis/chamáveis", {
  // Só `E2E=1` decide o skip. Sem token, o corpo FALHA (D-2) — nunca verde por
  // fallback silencioso.
  skip: !E2E,
}, async () => {
  assert.ok(
    TOKEN,
    "E2E_MCP_TOKEN/KILOCODE_GRAPH_TOKEN ausente: o E2E do MCP exige o bearer " +
      "do workspace real (não há fallback para graph-key.json)",
  );

  const base = mkdtempSync(join(tmpdir(), "graph-e2e-e3b-"));
  const dir = join(base, WS);
  const kiloDir = join(dir, ".kilo");
  mkdirSync(kiloDir, { recursive: true });
  const tokenFile = join(kiloDir, "graph-key.json");
  writeFileSync(
    tokenFile,
    JSON.stringify({ token: TOKEN, workspace: WS, program: PROGRAM }),
  );

  try {
    // Derivado = `<stem>-<sha1 8>`; o bearer real é escopado ao nome EXATO, então
    // o boot PINA a identidade via `daemon.workspace`.
    assert.match(workspaceName(dir), new RegExp(`^${WS}-[0-9a-f]{8}$`));

    const { client, registered } = spyMcp();
    const hooks = await pluginModule.server(
      { directory: dir, worktree: null, client },
      {
        daemon: {
          url: MEMTIER_URL,
          token_file: tokenFile,
          program: PROGRAM,
          workspace: WS,
          health_timeout_ms: 3000,
        },
        mcp: { enabled: true, name: "memtier" },
        debug: true,
      },
    );
    await hooks.dispose?.();

    // O registro é background; espera curta pelo `add` do espião (registro
    // implícito: nenhum kilo.jsonc definiu o MCP).
    const deadline = Date.now() + 3000;
    while (!registered() && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const config = registered();
    assert.ok(config, "o plugin deve registrar o MCP implicitamente no boot");
    assert.equal(config.type, "remote");
    assert.equal(config.url, `${MEMTIER_URL}/v1/mcp`);
    assert.equal(config.headers?.Authorization, `Bearer ${TOKEN}`);
    // D-13: timeout/enabled do corpo do `add`.
    assert.equal(config.timeout, 15000, "timeout do add = mcp.timeout_ms default");
    assert.equal(config.enabled, true, "enabled do add = true");

    // Efeito do outro lado: o config que o plugin registrou conecta no memtier
    // MCP real e as 8 tools respondem. Conjunto EXATO (não `includes` de 4
    // nomes): `includes` era satisfeito por qualquer superset e passaria mesmo
    // se uma tool sumisse (RFC-001 §7).
    const tools = await listTools(config);
    const esperadas = [
      "recall",
      "ingest",
      "code_search",
      "code_sync",
      "code_neighbors",
      "memory_episodes",
      "memory_neighbors",
      "memory_episode_facts",
    ];
    assert.deepEqual(
      [...tools].sort(),
      [...esperadas].sort(),
      `tools do MCP divergem do contrato v1.2.0: ${tools.join(",")}`,
    );

    const recall = await callTool(config, "recall", {
      workspace: WS,
      program: PROGRAM,
      query: "plugin",
      limit: 3,
    });
    assert.equal(recall.isError, false, "recall deve responder sem erro");

    const search = await callTool(config, "code_search", {
      workspace: WS,
      program: PROGRAM,
      query: "registerMemtierMcp",
      limit: 3,
    });
    assert.equal(search.isError, false, "code_search deve responder sem erro");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

/** Conteúdo textual de um `tools/call` (o JSON que a tool devolve). */
function toolJson(result: { content?: Array<{ text?: string }> }): Record<string, unknown> {
  const text = result.content?.[0]?.text ?? "{}";
  return JSON.parse(text) as Record<string, unknown>;
}

/**
 * Propriedades publicadas no `inputSchema` de cada tool (`tools/list` real).
 * Serve para separar "o campo existe e o valor passa" de "servidor ignora
 * campo desconhecido": sem esta perna, um campo inventado passaria verde.
 */
async function listToolSchemas(
  config: McpRemoteConfig,
): Promise<Map<string, Map<string, Record<string, unknown>>>> {
  await mcpRequest(
    config,
    "initialize",
    {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "e9s1-schema", version: "1" },
    },
    1,
  );
  const list = await mcpRequest(config, "tools/list", {}, 2);
  const tools = (list.result as
    | {
        tools?: Array<{
          name: string;
          inputSchema?: { properties?: Record<string, Record<string, unknown>> };
        }>;
      }
    | undefined)?.tools;
  assert.ok(Array.isArray(tools), `tools/list sem tools: ${JSON.stringify(list)}`);
  const out = new Map<string, Map<string, Record<string, unknown>>>();
  for (const tool of tools) {
    out.set(tool.name, new Map(Object.entries(tool.inputSchema?.properties ?? {})));
  }
  return out;
}

/**
 * E9-S1 — cada parâmetro CITADO na instrução é aceito pelo servidor real.
 *
 * Escopo fechado (spec §E9-S1): só os parâmetros chamáveis com valor concreto
 * (`limit`, `depth`, `uuids`, `as_of`, `entity_types`, `direction`, `edge_kind`,
 * `labels`, `min_score`) + a tool nova (`memory_episode_facts`) + a paginação
 * (`cursor`). `truncated`, `36 chars` e `até 5` são provados por asserção de
 * texto no unit.
 *
 * **O que este teste prova e o que NÃO prova.** Medido no v1.2.0: o servidor
 * IGNORA em silêncio um campo desconhecido (`bogus_param_xyz` ⇒ `isError:false`).
 * Logo `isError:false` sozinho não falsifica "parâmetro aceito". A prova aqui é
 * em três pernas: (a) o campo EXISTE no schema de `tools/list`; (b) o valor do
 * domínio é aceito (`isError:false`); (c) um valor fora do domínio é RECUSADO
 * (`depth:2` em `code_neighbors` ⇒ `isError:true`) — prova que o servidor valida
 * de verdade e que os `isError:false` acima não são vacuidade. Honra semântica
 * do filtro (`min_score` filtra) fica fora: a decisão 2 da spec separa
 * "aceito" de "honrado".
 */
test("e2e: instruction params accepted by server", {
  skip: !E2E,
}, async (t) => {
  assert.ok(
    TOKEN,
    "E2E_MCP_TOKEN/KILOCODE_GRAPH_TOKEN ausente: o E2E do MCP exige o bearer " +
      "do workspace real (não há fallback para graph-key.json)",
  );
  const config: McpRemoteConfig = {
    type: "remote",
    url: `${MEMTIER_URL}/v1/mcp`,
    enabled: true,
    headers: { Authorization: `Bearer ${TOKEN}` },
    timeout: 15000,
  };
  const base = { workspace: WS, program: PROGRAM };

  // (a) O parâmetro citado tem de EXISTIR no schema publicado. Sem isto, um
  // servidor que ignora campos desconhecidos faria a perna (b) passar à toa.
  const listed = await listToolSchemas(config);
  const expectProps: Array<[string, string[]]> = [
    ["memory_neighbors", ["uuid", "limit", "cursor"]],
    ["memory_episode_facts", ["uuid"]],
    ["memory_episodes", ["uuids"]],
    ["recall", ["query", "depth", "as_of", "entity_types"]],
    ["code_search", ["query", "limit", "labels", "min_score"]],
    ["code_neighbors", ["uuid", "direction", "edge_kind", "limit"]],
  ];
  for (const [name, fields] of expectProps) {
    for (const field of fields) {
      assert.ok(
        listed.get(name)?.has(field),
        `${name} não publica o campo \`${field}\` que a instrução cita`,
      );
    }
  }
  // `depth` existe em `code_neighbors` mas é travado em 1 (medido: `2` ⇒
  // `less_than_equal`). Um parâmetro de valor único não é parâmetro: por isso a
  // instrução o omite lá e o cita em `recall` (1..3). A asserção pina a RAZÃO,
  // não a ausência do campo.
  assert.equal(listed.get("code_neighbors")?.get("depth")?.maximum, 1);
  assert.equal(listed.get("recall")?.get("depth")?.maximum, 3);

  // Descobre uuid/episódio/chunk REAIS. Sem eles o teste é SKIP explícito: usar
  // um uuid canônico inexistente faria as 6 chamadas "passarem" sem exercitar
  // nenhuma identidade real, e um grafo vazio (token/workspace errados) passaria
  // em silêncio.
  const recallAny = await callTool(config, "recall", {
    ...base,
    query: "plugin",
    limit: 25,
  });
  assert.equal(recallAny.isError, false);
  const facts = (toolJson(recallAny).facts ?? []) as Array<{
    uuid?: string;
    episodes?: string[];
  }>;
  const fact = facts.find((f) => isValidUuid(f.uuid));
  if (!fact) {
    t.skip("grafo sem fato com uuid: sem identidade real, a aceitação não é exercitada");
    return;
  }
  const factUuid = fact.uuid!;
  const episodeUuid = (fact.episodes ?? []).find((e) => isValidUuid(e)) ?? factUuid;

  // Chunk de código REAL para `code_neighbors`: o campo `uuid` tem `pattern` de
  // uuid, mas a tool é de CÓDIGO — honesto é usar um uuid de chunk, não um de
  // fato de memória (que só passaria por validar forma).
  const searchAny = await callTool(config, "code_search", {
    ...base,
    query: "plugin",
    limit: 5,
  });
  assert.equal(searchAny.isError, false);
  const chunks = (toolJson(searchAny).chunks ?? []) as Array<{ uuid?: string }>;
  const chunkUuid = chunks.find((c) => isValidUuid(c.uuid))?.uuid ?? null;
  if (!chunkUuid) {
    t.skip("grafo sem chunk com uuid: code_neighbors não é exercitada com identidade real");
    return;
  }

  // (b) Uma chamada por parâmetro — isolar para que a falha NOMEIE o parâmetro
  // culpado em vez de culpar o pacote de filtros do `recall`.
  const calls: Array<[string, Record<string, unknown>]> = [
    ["memory_neighbors", { ...base, uuid: factUuid, limit: 5 }],
    ["memory_episode_facts", { ...base, uuid: episodeUuid }],
    ["memory_episodes", { ...base, uuids: [episodeUuid] }],
    ["recall", { ...base, query: "plugin", depth: 2 }],
    ["recall", { ...base, query: "plugin", as_of: "2026-11-04T00:00:00Z" }],
    ["recall", { ...base, query: "plugin", entity_types: ["Entity"] }],
    ["code_search", { ...base, query: "plugin", limit: 5 }],
    ["code_search", { ...base, query: "plugin", labels: ["CodeSymbol"] }],
    ["code_search", { ...base, query: "plugin", min_score: 0.5 }],
    ["code_neighbors", { ...base, uuid: chunkUuid, limit: 5 }],
    ["code_neighbors", { ...base, uuid: chunkUuid, direction: "both" }],
    ["code_neighbors", { ...base, uuid: chunkUuid, edge_kind: "all" }],
  ];
  for (const [name, args] of calls) {
    const result = await callTool(config, name, args);
    assert.equal(
      result.isError,
      false,
      `${name} recusou um parâmetro da instrução: ${JSON.stringify(args).slice(0, 200)}`,
    );
  }

  // Paginação: a instrução ensina `cursor de next_cursor`. Página 1 com limit 1
  // devolve `next_cursor`; a página 2 com `cursor: <next_cursor>` tem de responder
  // e avançar (sem cursor o servidor repetiria a primeira página — a inversão
  // `next_cursor` como entrada era justamente o defeito).
  const page1 = await callTool(config, "memory_neighbors", {
    ...base,
    uuid: factUuid,
    limit: 1,
  });
  assert.equal(page1.isError, false);
  const page1Json = toolJson(page1);
  const nextCursor = page1Json.next_cursor;
  if (typeof nextCursor === "string" && nextCursor.length > 0) {
    const page2 = await callTool(config, "memory_neighbors", {
      ...base,
      uuid: factUuid,
      limit: 1,
      cursor: nextCursor,
    });
    assert.equal(page2.isError, false, "cursor de next_cursor tem de ser aceito");
    const first = ((page1Json.neighbors ?? []) as Array<{ uuid?: string }>)[0]?.uuid;
    const second = ((toolJson(page2).neighbors ?? []) as Array<{ uuid?: string }>)[0]?.uuid;
    assert.notEqual(
      first,
      second,
      "a 2ª página tem de AVANÇAR (sem cursor o servidor repete a 1ª)",
    );
  }

  // (c) Controle negativo: o servidor VALIDA o que declara. `depth` é fixo em 1
  // em `code_neighbors` (a razão de a instrução não citá-lo). Se este caso
  // começar a passar com `isError:false`, ou o servidor deixou de validar (e a
  // perna (b) perde o dente) ou passou a aceitar `depth` (e a instrução deve
  // voltar a citá-lo).
  const negative = await callTool(config, "code_neighbors", {
    ...base,
    uuid: chunkUuid,
    depth: 2,
  });
  assert.equal(
    negative.isError,
    true,
    "code_neighbors deve RECUSAR depth:2; se aceitar, reavalie a instrução",
  );
});

/**
 * D-12 — caso NEGATIVO ponta-a-ponta (ponta a ponta do boot): com
 * `mcp.memtier` definido no `kilo.jsonc` do workspace, o plugin **não** registra
 * (FR-602). O unit cobre o predicado; este prova pelo boot real + espião.
 */
test("e2e: mcp.memtier definido no kilo.jsonc ⇒ plugin NÃO registra (FR-602)", {
  skip: !E2E,
}, async () => {
  const base = mkdtempSync(join(tmpdir(), "graph-e2e-e3b-neg-"));
  const dir = join(base, WS);
  const kiloDir = join(dir, ".kilo");
  mkdirSync(kiloDir, { recursive: true });
  // O usuário definiu o MCP: o plugin deve respeitar.
  writeFileSync(
    join(kiloDir, "kilo.jsonc"),
    `{ "mcp": { "memtier": { "type": "remote", "url": "http://user:1/v1/mcp" } } }`,
  );

  try {
    assert.match(workspaceName(dir), new RegExp(`^${WS}-[0-9a-f]{8}$`));
    const { client, registered } = spyMcp();
    const hooks = await pluginModule.server(
      { directory: dir, worktree: null, client },
      { mcp: { enabled: true, name: "memtier" }, debug: true },
    );
    await hooks.dispose?.();
    // Dá tempo para o registro background (se houvesse) aparecer.
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(
      registered(),
      undefined,
      "com mcp.memtier definido pelo usuário, o plugin não pode registrar",
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("e2e: MCP remoto sem token ⇒ 401 (rota protegida)", { skip: !E2E }, async () => {
  const config: McpRemoteConfig = {
    type: "remote",
    url: `${MEMTIER_URL}/v1/mcp`,
    enabled: true,
    timeout: 5000,
  };
  const res = await fetch(config.url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  assert.equal(res.status, 401);
});
