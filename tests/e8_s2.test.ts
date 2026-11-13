/**
 * E8-S2 — instrução de sistema derivada do estado (`system.transform`).
 *
 * Cobre a tabela da spec §E8-S2: presença/ausência por config, derivação de
 * tools (pull ≠ push), append sem substituir, idempotência, never-throws, teto
 * de custo e o registro do hook no plugin.
 *
 * Nenhum teste abre socket: o hook é puro (só config efetiva, ADR-004).
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  INSTRUCTION_MAX_CHARS,
  appendInstruction,
  buildInstruction,
  systemHook,
  systemRuntimeFrom,
  type SystemRuntime,
} from "../src/hooks/system.ts";
import { DEFAULTS, loadConfig } from "../src/config.ts";
import pluginModule from "../src/index.ts";

function rt(over: Partial<SystemRuntime> = {}): SystemRuntime {
  return {
    enabled: true,
    instructionEnabled: true,
    mcpEnabled: true,
    codeIndexEnabled: true,
    ...over,
  };
}

function instruction(over: Partial<SystemRuntime> = {}): string {
  const text = buildInstruction(rt(over));
  assert.ok(text, "instrução deveria existir");
  return text;
}

// --- presença e derivação de tools -----------------------------------------

test("system_instruction_present: inject+mcp+code_index ⇒ 1 elemento com as 6 tools", () => {
  const out = { system: ["prompt do host"] };
  appendInstruction(rt(), out);
  assert.equal(out.system.length, 2);
  const text = out.system[1]!;
  for (const tool of [
    "recall",
    "memory_episodes",
    "memory_episode_facts",
    "memory_neighbors",
    "code_search",
    "code_neighbors",
  ]) {
    assert.ok(text.includes(tool), `falta a tool ${tool}`);
  }
});

test("system_instruction_pull_only: code_index ligado, inject.code_enabled desligado ⇒ cita código", () => {
  // `SystemRuntime` não tem `code_enabled` por design: a tool é PULL e depende
  // do CONTEÚDO (`code_index.enabled`), nunca do push (`inject.code_enabled`).
  // A derivação passa pela CONFIG de verdade (não só pelo tipo): o runtime é
  // montado do objeto cru, que carrega `code_enabled: false`.
  const runtime = systemRuntimeFrom({
    inject: { enabled: true, instruction_enabled: true, code_enabled: false } as never,
    mcp: { enabled: true },
    code_index: { enabled: true },
  });
  assert.equal(runtime.codeIndexEnabled, true);
  const text = instruction(runtime);
  assert.ok(text.includes("code_search"));
  assert.ok(text.includes("code_neighbors"));
});

test("system_runtime_ignores_code_enabled: push desligado não remove tools de código", () => {
  const on = systemRuntimeFrom({
    inject: { enabled: true, instruction_enabled: true },
    mcp: { enabled: true },
    code_index: { enabled: true },
  });
  const off = systemRuntimeFrom({
    inject: { enabled: true, instruction_enabled: true, code_enabled: false } as never,
    mcp: { enabled: true },
    code_index: { enabled: true },
  });
  assert.deepEqual(off, on, "inject.code_enabled não participa da derivação");
});

test("system_instruction_no_code: code_index desligado ⇒ memória, sem tools de código", () => {
  const text = instruction({ codeIndexEnabled: false });
  for (const tool of [
    "memory_neighbors",
    "memory_episode_facts",
    "memory_episodes",
    "recall",
  ]) {
    assert.ok(text.includes(tool), `falta a tool de memória ${tool}`);
  }
  assert.ok(!text.includes("code_search"));
  assert.ok(!text.includes("code_neighbors"));
  assert.ok(!text.includes("code_sync"));
  assert.ok(!/\bingest\b/.test(text));
});

// --- E9-S1: contrato de uso das tools (P1 + P2) -----------------------------

/** Linha da instrução que anuncia a tool; exige UMA ocorrência (sem mascarar). */
function toolLine(text: string, tool: string): string {
  const matches = text.split("\n").filter((l) => l.includes(`${tool} (`));
  assert.equal(matches.length, 1, `esperava 1 linha de ${tool}, achei ${matches.length}`);
  return matches[0]!;
}

test("instruction_no_depth_in_code_neighbors: `depth` saiu da linha de code_neighbors", () => {
  const text = instruction({ codeIndexEnabled: true });
  assert.ok(!toolLine(text, "code_neighbors").includes("depth"));
});

test("instruction_recall_keeps_depth: `depth` continua na linha de recall", () => {
  const text = instruction({ codeIndexEnabled: true });
  assert.ok(toolLine(text, "recall").includes("depth"));
});

test("instruction_lists_episode_facts: anuncia memory_episode_facts", () => {
  const text = instruction({ codeIndexEnabled: true });
  assert.ok(text.includes("memory_episode_facts"));
  assert.ok(toolLine(text, "memory_episode_facts").includes("[ep=…]"));
});

test("instruction_episodes_batch_cap: declara o lote máximo de 5", () => {
  const text = instruction({ codeIndexEnabled: true });
  assert.ok(toolLine(text, "memory_episodes").includes("até 5"));
});

test("instruction_mentions_next_cursor: a linha da tool cita next_cursor (paginação)", () => {
  const text = instruction({ codeIndexEnabled: true });
  // O parágrafo 3 também cita `next_cursor`; a asserção tem de ser na LINHA da
  // tool, senão remover o parâmetro de `memory_neighbors` passa despercebido.
  assert.ok(toolLine(text, "memory_neighbors").includes("next_cursor"));
});

test("instruction_mentions_full_uuid: cita o uuid completo de 36 chars", () => {
  const text = instruction({ codeIndexEnabled: true });
  // `includes("36")` casaria "360"; o pin é a expressão do vocabulário.
  assert.match(text, /uuid completo \(36 chars\)/);
});

test("instruction_tool_lines_pin_params: cada linha cita os campos do contrato", () => {
  const text = instruction({ codeIndexEnabled: true });
  const expected: Array<[string, string[]]> = [
    ["memory_neighbors", ["[id=…]", "limit ≤25", "cursor de next_cursor"]],
    ["memory_episode_facts", ["[ep=…]"]],
    ["memory_episodes", ["uuids", "até 5"]],
    ["recall", ["query", "as_of", "depth", "entity_types"]],
    ["code_neighbors", ["[id=…]", "direction", "edge_kind"]],
    ["code_search", ["query", "labels", "min_score"]],
  ];
  for (const [tool, fields] of expected) {
    const line = toolLine(text, tool);
    for (const field of fields) {
      assert.ok(line.includes(field), `a linha de ${tool} não cita \`${field}\``);
    }
  }
});

// --- RFC-005 §5.3: gatilho de expansão (decisão de 2026-11-13) --------------

test("instruction_expansion_trigger: declara QUANDO expandir, não só como", () => {
  // O texto antigo ("Expanda pelas tools, com o id como chave") dizia como.
  // Sem o critério, a expansão vira reflexo e `memory_episodes` (o caminho de
  // ~5.000 tokens) é escolhido por ser o mais óbvio. RFC-005 §5.3.
  const para2 = instruction({ codeIndexEnabled: true }).split("\n\n")[1]!;
  assert.ok(para2.includes("load-bearing"), para2);
  assert.ok(para2.includes("senão use o bloco"), para2);
  // O gatilho vem ANTES das linhas de tool: é condição, não rodapé.
  const triggerAt = para2.indexOf("load-bearing");
  const firstToolAt = para2.indexOf("- memory_episode_facts");
  assert.ok(triggerAt >= 0 && triggerAt < firstToolAt, "gatilho deve preceder a 1ª tool");
});

test("instruction_expansion_order: episode_facts antes de neighbors e de episodes", () => {
  // A ordem das linhas É a ordem de uso (RFC-005 §5.2): `episode-facts` é o
  // mais barato (~250 tokens) e o mais preciso (~94% de fatos de domínio);
  // `neighbors` traz ~80% de domínio; `episodes` custa ~5.000 tokens.
  const para2 = instruction({ codeIndexEnabled: true }).split("\n\n")[1]!;
  const at = (tool: string) => para2.indexOf(`- ${tool} (`);
  assert.ok(at("memory_episode_facts") < at("memory_neighbors"), para2);
  assert.ok(at("memory_neighbors") < at("memory_episodes"), para2);
  assert.ok(at("memory_episodes") < at("recall"), para2);
});

test("instruction_expansion_qualifiers: episodes e neighbors restritos ao seu caso", () => {
  // Sem a qualificação o modelo trata as três tools como equivalentes e
  // escolhe a mais óbvia. "só p/ citação" e "só p/ dependência" são contrato.
  const text = instruction({ codeIndexEnabled: true });
  assert.ok(toolLine(text, "memory_episodes").includes("citação"));
  assert.ok(toolLine(text, "memory_neighbors").includes("dependência"));
  assert.ok(toolLine(text, "memory_episode_facts").includes("1º passo"));
});

test("instruction_episodes_budget_422: avisa o teto de 5 antes de o modelo errar", () => {
  // Verificado no servidor vivo (2026-11-13): 5 uuids ⇒ 200, 6 ⇒ 422. A rota
  // de memória NÃO trunca (RFC-005 §2), então o 422 aborta a expansão inteira.
  const para2 = instruction({ codeIndexEnabled: true }).split("\n\n")[1]!;
  assert.ok(para2.includes("até 5 uuids"), para2);
  assert.ok(para2.includes("422"), para2);
});

test("instruction_cursor_mapping: ensina `cursor` como a entrada de next_cursor", () => {
  const text = instruction({ codeIndexEnabled: true });
  // Medido no v1.2.0: `next_cursor` como ARGUMENTO é ignorado em silêncio; o
  // modelo precisa da tradução explícita.
  const line = toolLine(text, "memory_neighbors");
  assert.ok(line.includes("cursor de next_cursor"), line);
  const para3 = text.split("\n\n")[2]!;
  assert.ok(para3.includes("`next_cursor` como `cursor`"), para3);
});

test("instruction_paragraph3_names_no_tool: vocabulário não cita tool", () => {
  // A estrutura fixada pela spec exige P3 sem nome de tool — é o que permite a
  // instrução de memória continuar válida sem as tools de código.
  const para3 = instruction({ codeIndexEnabled: true }).split("\n\n")[2]!;
  assert.doesNotMatch(para3, /recall|memory_\w+|code_\w+/);
  assert.match(para3, /\[id=/);
  assert.match(para3, /\[ep=/);
  assert.match(para3, /truncated/);
});

test("system_instruction_off: instruction_enabled=false ⇒ array intacto", () => {
  const out = { system: ["prompt do host"] };
  appendInstruction(rt({ instructionEnabled: false }), out);
  assert.deepEqual(out.system, ["prompt do host"]);
});

test("system_instruction_inject_off: inject.enabled=false ⇒ array intacto", () => {
  const out = { system: ["prompt do host"] };
  appendInstruction(rt({ enabled: false }), out);
  assert.deepEqual(out.system, ["prompt do host"]);
});

test("system_instruction_mcp_off: mcp.enabled=false ⇒ array intacto e nenhuma tool", () => {
  const out = { system: ["prompt do host"] };
  const state = rt({ mcpEnabled: false });
  appendInstruction(state, out);
  assert.deepEqual(out.system, ["prompt do host"]);
  assert.equal(buildInstruction(state), null);
});

test("system_instruction_no_write_tools: nunca cita ingest nem code_sync", () => {
  for (const over of [{}, { codeIndexEnabled: false }] as const) {
    const text = instruction(over);
    assert.ok(!/\bingest\b/.test(text), text);
    assert.ok(!/\bcode_sync\b/.test(text), text);
  }
});

test("system_instruction_mentions_uuids_plural: memory_episodes usa `uuids` (array)", () => {
  const text = instruction();
  assert.match(text, /memory_episodes \(uuids/);
});

// --- append, idempotência, robustez ----------------------------------------

test("system_appends_not_replaces: output com 1 item ⇒ len 2, [0] intacto", () => {
  const out = { system: ["prompt do host"] };
  appendInstruction(rt(), out);
  assert.equal(out.system.length, 2);
  assert.equal(out.system[0], "prompt do host");
  assert.ok(out.system[1]!.includes("memory_neighbors"));
});

test("system_idempotent: hook chamado 2× no mesmo output ⇒ 1 ocorrência", async () => {
  const out = { system: ["prompt do host"] };
  const hook = systemHook(rt());
  const fn = hook["experimental.chat.system.transform"];
  await fn({ model: {} }, out);
  await fn({ model: {} }, out);
  assert.equal(out.system.length, 2);
  assert.equal(out.system.filter((s) => s.includes("memory_neighbors")).length, 1);
});

test("system_never_throws: estado malformado não lança e não escreve", () => {
  const out = { system: ["prompt do host"] };
  assert.doesNotThrow(() =>
    appendInstruction(undefined as unknown as SystemRuntime, out),
  );
  assert.deepEqual(out.system, ["prompt do host"]);
});

test("system_output_not_array: system undefined/string ⇒ não lança, nada escrito", () => {
  assert.doesNotThrow(() => appendInstruction(rt(), {}));
  const asString = { system: "prompt do host" as unknown as string[] };
  assert.doesNotThrow(() => appendInstruction(rt(), asString));
  assert.equal(asString.system, "prompt do host");
  assert.doesNotThrow(() =>
    appendInstruction(rt(), undefined as unknown as { system: string[] }),
  );
});

test("instruction_cost_ceiling: texto ≤ INSTRUCTION_MAX_CHARS nos dois modos", () => {
  const full = instruction({ codeIndexEnabled: true });
  const mem = instruction({ codeIndexEnabled: false });
  assert.ok(
    full.length <= INSTRUCTION_MAX_CHARS,
    `instrução com ${full.length} chars estoura o teto ${INSTRUCTION_MAX_CHARS}`,
  );
  assert.ok(
    mem.length <= INSTRUCTION_MAX_CHARS,
    `instrução sem código com ${mem.length} chars estoura o teto ${INSTRUCTION_MAX_CHARS}`,
  );
  assert.equal(INSTRUCTION_MAX_CHARS, 1200);
});

test("instruction_present_lists_six: com código ⇒ as 6 tools (4 memória + 2 código)", () => {
  const text = instruction({ codeIndexEnabled: true });
  for (const tool of [
    "memory_neighbors",
    "memory_episode_facts",
    "memory_episodes",
    "recall",
    "code_neighbors",
    "code_search",
  ]) {
    assert.ok(toolLine(text, tool), `falta ${tool}`);
  }
});

test("instruction_episode_facts_gated_by_mcp: mcpEnabled=false ⇒ null (nenhuma tool)", () => {
  assert.equal(buildInstruction(rt({ mcpEnabled: false })), null);
  assert.equal(buildInstruction(rt({ mcpEnabled: false, codeIndexEnabled: false })), null);
});

test("instruction_three_paragraphs: estrutura fixada (o quê / como / ids)", () => {
  const text = instruction();
  const paragraphs = text.split("\n\n");
  assert.equal(paragraphs.length, 3, text);
  assert.match(paragraphs[0]!, /AMOSTRA/);
  assert.match(paragraphs[1]!, /memory_neighbors/);
  assert.match(paragraphs[2]!, /\[id=/);
  assert.match(paragraphs[2]!, /\[ep=/);
});

// --- config -----------------------------------------------------------------

test("config_instruction_default_true: sem env/arquivo ⇒ true", () => {
  assert.equal(DEFAULTS.inject.instruction_enabled, true);
  const dir = mkdtempSync(join(tmpdir(), "e8s2-config-"));
  try {
    assert.equal(loadConfig({}, dir).inject.instruction_enabled, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("config_instruction_env_false_wins: env=false vence o default", () => {
  const dir = mkdtempSync(join(tmpdir(), "e8s2-config-"));
  const previous = process.env.KILOCODE_GRAPH_INJECT_INSTRUCTION_ENABLED;
  process.env.KILOCODE_GRAPH_INJECT_INSTRUCTION_ENABLED = "false";
  try {
    assert.equal(loadConfig({}, dir).inject.instruction_enabled, false);
  } finally {
    if (previous === undefined) delete process.env.KILOCODE_GRAPH_INJECT_INSTRUCTION_ENABLED;
    else process.env.KILOCODE_GRAPH_INJECT_INSTRUCTION_ENABLED = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("config_instruction_options_win: options=false vence env=true", () => {
  const dir = mkdtempSync(join(tmpdir(), "e8s2-config-"));
  const previous = process.env.KILOCODE_GRAPH_INJECT_INSTRUCTION_ENABLED;
  process.env.KILOCODE_GRAPH_INJECT_INSTRUCTION_ENABLED = "true";
  try {
    const cfg = loadConfig({ inject: { instruction_enabled: false } }, dir);
    assert.equal(cfg.inject.instruction_enabled, false);
  } finally {
    if (previous === undefined) delete process.env.KILOCODE_GRAPH_INJECT_INSTRUCTION_ENABLED;
    else process.env.KILOCODE_GRAPH_INJECT_INSTRUCTION_ENABLED = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("config_instruction_garbage_falls_back: env=\"talvez\" ⇒ default true", () => {
  const dir = mkdtempSync(join(tmpdir(), "e8s2-config-"));
  const previous = process.env.KILOCODE_GRAPH_INJECT_INSTRUCTION_ENABLED;
  process.env.KILOCODE_GRAPH_INJECT_INSTRUCTION_ENABLED = "talvez";
  try {
    assert.equal(loadConfig({}, dir).inject.instruction_enabled, true);
  } finally {
    if (previous === undefined) delete process.env.KILOCODE_GRAPH_INJECT_INSTRUCTION_ENABLED;
    else process.env.KILOCODE_GRAPH_INJECT_INSTRUCTION_ENABLED = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("config_instruction_not_persisted: configStateFrom não inclui a chave nova", async () => {
  const { configStateFrom } = await import("../src/config.ts");
  const dir = mkdtempSync(join(tmpdir(), "e8s2-config-"));
  try {
    const state = configStateFrom(loadConfig({}, dir));
    const inject = state.inject as Record<string, unknown>;
    assert.ok(!("instruction_enabled" in inject));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- registro no plugin -----------------------------------------------------

test("system_hook_registered: plugin(ctx) devolve os DOIS hooks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "e8s2-boot-"));
  const previousUrl = process.env.KILOCODE_GRAPH_URL;
  // Sem daemon alcançável: o boot não bloqueia no health (background).
  process.env.KILOCODE_GRAPH_URL = "http://127.0.0.1:9";
  try {
    const hooks = await pluginModule.server(
      { project: { worktree: dir } },
      { daemon: { url: "http://127.0.0.1:9", token_file: join(dir, "key.json") } },
    );
    await hooks.dispose?.();
    assert.equal(typeof hooks["experimental.chat.messages.transform"], "function");
    assert.equal(typeof hooks["experimental.chat.system.transform"], "function");
  } finally {
    if (previousUrl === undefined) delete process.env.KILOCODE_GRAPH_URL;
    else process.env.KILOCODE_GRAPH_URL = previousUrl;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("system_plugin_derives_from_config: inject+mcp ligados ⇒ texto no boot", async () => {
  const dir = mkdtempSync(join(tmpdir(), "e8s2-boot-"));
  try {
    const hooks = await pluginModule.server(
      { project: { worktree: dir } },
      {
        daemon: {
          url: "http://127.0.0.1:9",
          token_file: join(dir, "key.json"),
          workspace: "ws",
        },
        inject: { enabled: true },
        mcp: { enabled: true },
        code_index: { enabled: false },
      },
    );
    const out = { system: ["prompt do host"] };
    await hooks["experimental.chat.system.transform"]({ model: {} }, out);
    await hooks.dispose?.();
    assert.equal(out.system.length, 2);
    assert.equal(out.system[0], "prompt do host");
    assert.ok(out.system[1]!.includes("memory_neighbors"));
    assert.ok(!out.system[1]!.includes("code_search"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
