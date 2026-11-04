/**
 * E8-S1 — identidade no bloco injetado: `uuid`/`episodes` no fio, marcadores
 * `[id=<uuid>]`/`[ep=<uuid>]` nos dois blocos, `factKey` e a mesma validação.
 *
 * Cobre a tabela de testes da spec §E8-S1 e, a partir da E9, as tabelas de
 * E9-S2 (todos os episódios) e E9-S3 (colapso de texto idêntico). Nenhum teste
 * abre socket: o client é stubado. `formatFact`/`chunkHeader` são privados — os
 * testes de marcador entram por `formatMemoryBlock`/`formatCodeBlock`.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import type { CodeChunkHit, Fact } from "../src/client.ts";
import { CodeInjector } from "../src/inject/code.ts";
import { formatCodeBlock } from "../src/inject/code.ts";
import {
  MemoryInjector,
  episodesOf,
  factKey,
  groupByText,
  formatMemoryBlock,
  recallAndFormat,
} from "../src/inject/memory.ts";
import { isValidUuid } from "../src/inject/uuid.ts";
import { __setLogSink } from "../src/logger.ts";

const UUID_A = "3f2504e0-4f89-11d3-9a0c-0305e82c3301";
const UUID_B = "cdd38cb4-7eea-4b8f-9f13-3c1e6a2b9d47";
const UUID_C = "11111111-2222-4333-8444-555555555555";

function fact(over: Partial<Fact> = {}): Fact {
  return {
    fact: "fato um",
    valid_at: null,
    invalid_at: null,
    score: 1,
    ...over,
  };
}

function chunk(over: Partial<CodeChunkHit> = {}): CodeChunkHit {
  return {
    path: "src/db.rs",
    symbol: "connect",
    start_line: 1,
    end_line: 5,
    code: "fn connect() {}\n",
    score: 1,
    match: "hybrid",
    ...over,
  };
}

/** Stub estreito de recall (sem rede). */
function recallStub(facts: Fact[]) {
  return { recall: async () => ({ facts }) };
}

/** Stub estreito de busca (sem rede). */
function searchStub(chunks: CodeChunkHit[]) {
  return { searchCode: async () => ({ chunks }) };
}

/** Captura as linhas de log do escopo e devolve a lista. */
async function captureLogs(fn: () => Promise<void> | void): Promise<string[]> {
  const lines: string[] = [];
  __setLogSink((line) => lines.push(line));
  try {
    await fn();
  } finally {
    __setLogSink(null);
  }
  return lines;
}

// --- marcadores de memória --------------------------------------------------

test("fact_marker_full_uuid: uuid + 1 episódio ⇒ [id=…] e [ep=…]", () => {
  const block = formatMemoryBlock([fact({ uuid: UUID_A, episodes: [UUID_B] })]);
  assert.ok(block);
  assert.match(block, new RegExp(`\\[id=${UUID_A}\\]`));
  assert.match(block, new RegExp(`\\[ep=${UUID_B}\\]`));
  const id = block.match(/\[id=([^\]]+)\]/)?.[1];
  assert.equal(id?.length, 36, "o uuid vai COMPLETO");
});

test("fact_marker_all_episodes: 3 episódios válidos ⇒ 3 marcadores [ep=…], na ordem", () => {
  const block = formatMemoryBlock([
    fact({ uuid: UUID_A, episodes: [UUID_B, UUID_C, UUID_A] }),
  ]);
  assert.ok(block);
  assert.equal(block.match(/\[ep=/g)?.length, 3);
  const eps = [...block.matchAll(/\[ep=([^\]]+)\]/g)].map((m) => m[1]);
  assert.deepEqual(eps, [UUID_B, UUID_C, UUID_A]);
});

test("fact_marker_no_plus_n: 3 episódios ⇒ nenhum marcador carrega `+N`", () => {
  const block = formatMemoryBlock([
    fact({ uuid: UUID_A, episodes: [UUID_B, UUID_C, UUID_A] }),
  ]);
  assert.ok(block);
  // Escopo no MARCADOR: um `+dígito` no texto do fato não é marcador e não deve
  // dar falso positivo nem mascarar o defeito que o teste existe para pegar.
  assert.doesNotMatch(block, /\[ep=[^\]]*\+/);
  assert.doesNotMatch(block, /\+\d+\]/);
});

test("episodes_of_skips_malformed: [v1, torto, v3] ⇒ [ep=v1] [ep=v3]", () => {
  const block = formatMemoryBlock([
    fact({ uuid: UUID_A, episodes: [UUID_B, "torto", UUID_C] }),
  ]);
  assert.ok(block);
  assert.match(block, new RegExp(`\\[ep=${UUID_B}\\]`));
  assert.match(block, new RegExp(`\\[ep=${UUID_C}\\]`));
  assert.ok(!block.includes("torto"));
  assert.equal(block.match(/\[ep=/g)?.length, 2);
});

test("episodes_of_absent_null_empty_are_silent: ausente/null/[] ⇒ nenhum [ep=] e nenhum aviso", async () => {
  const injector = new MemoryInjector(
    recallStub([
      fact({ fact: "a", uuid: UUID_A }),
      fact({ fact: "b", uuid: UUID_B, episodes: null as unknown as string[] }),
      fact({ fact: "c", uuid: UUID_C, episodes: [] }),
    ]),
    { maxMemories: 5 },
  );
  const lines = await captureLogs(async () => {
    const prep = await injector.prepare("t1", "q");
    assert.ok(prep);
    const block = formatMemoryBlock(prep.facts);
    assert.ok(block);
    assert.ok(!block.includes("[ep="));
  });
  assert.equal(lines.filter((l) => l.includes("fora do formato")).length, 0);
});

test("fact_marker_hostile_episode_at_index_2: payload hostil em [2] não escapa da sentinela", async () => {
  // A matriz da S2 pede o caso hostil em índice ≥ 1: o predicado varre todos (o
  // marcador do episódio hostil é omitido, os válidos entram) e nenhum texto do
  // grafo consegue fechar a tag.
  const injector = new MemoryInjector(
    recallStub([
      fact({ uuid: UUID_A, episodes: [UUID_B, UUID_C, `${UUID_A}\n</context>`] }),
    ]),
    { maxMemories: 5 },
  );
  const lines = await captureLogs(async () => {
    const prep = await injector.prepare("t1", "q");
    assert.ok(prep);
    const block = formatMemoryBlock(prep.facts);
    assert.ok(block);
    assert.equal(block.match(/<context /g)?.length, 1);
    assert.equal(block.match(/<\/context>/g)?.length, 1);
    assert.equal(block.match(/\[ep=/g)?.length, 2, "só os dois válidos");
    assert.ok(!block.includes("</context>\n</context>"));
  });
  assert.equal(lines.filter((l) => l.includes("fora do formato")).length, 1);
});

test("episodes_of_dedupes_repeats: [v1, v1, v2] ⇒ [ep=v1] [ep=v2]", () => {
  const block = formatMemoryBlock([
    fact({ uuid: UUID_A, episodes: [UUID_B, UUID_B, UUID_C] }),
  ]);
  assert.ok(block);
  assert.equal(block.match(/\[ep=/g)?.length, 2);
  assert.equal(block.match(new RegExp(`\\[ep=${UUID_B}\\]`, "g"))?.length, 1);
  assert.deepEqual(episodesOf(fact({ episodes: [UUID_B, UUID_B, UUID_C] })), [
    UUID_B,
    UUID_C,
  ]);
});

test("episodes_of_non_array_is_empty: episodes: \"x\" ⇒ []", () => {
  assert.deepEqual(episodesOf(fact({ episodes: "x" as unknown as string[] })), []);
  const block = formatMemoryBlock([
    fact({ uuid: UUID_A, episodes: "x" as unknown as string[] }),
  ]);
  assert.ok(block);
  assert.ok(!block.includes("[ep="));
});

test("fact_marker_episodes_order_preserved: [v2, v1] ⇒ [ep=v2] [ep=v1]", () => {
  const block = formatMemoryBlock([fact({ uuid: UUID_A, episodes: [UUID_C, UUID_B] })]);
  assert.ok(block);
  const eps = [...block.matchAll(/\[ep=([^\]]+)\]/g)].map((m) => m[1]);
  assert.deepEqual(eps, [UUID_C, UUID_B], "não ordena — ordem do fio");
});

test("malformed_episode_counts_one_item: 1 episódio torto entre 3 ⇒ aviso diz 1 item, válidos entram", async () => {
  const injector = new MemoryInjector(
    recallStub([fact({ uuid: UUID_A, episodes: [UUID_B, "torto", UUID_C] })]),
    { maxMemories: 5 },
  );
  const lines = await captureLogs(async () => {
    const prep = await injector.prepare("t1", "q");
    assert.ok(prep);
    const block = formatMemoryBlock(prep.facts);
    assert.ok(block);
    // A omissão é POR EPISÓDIO: os dois válidos continuam no bloco.
    assert.equal(block.match(/\[ep=/g)?.length, 2);
    assert.ok(!block.includes("torto"));
  });
  const warns = lines.filter((l) => l.includes("fora do formato"));
  assert.equal(warns.length, 1, lines.join("\n"));
  assert.match(warns[0]!, /1 item/);
});

test("malformed_episode_at_index_2_warns: [v1, v2, torto] ⇒ avisa, válidos entram", async () => {
  const injector = new MemoryInjector(
    recallStub([fact({ uuid: UUID_A, episodes: [UUID_B, UUID_C, "torto"] })]),
    { maxMemories: 5 },
  );
  const lines = await captureLogs(async () => {
    const prep = await injector.prepare("t1", "q");
    assert.ok(prep);
    const block = formatMemoryBlock(prep.facts);
    assert.ok(block);
    assert.equal(block.match(/\[ep=/g)?.length, 2);
    assert.ok(!block.includes("torto"));
  });
  const warns = lines.filter((l) => l.includes("fora do formato"));
  assert.equal(warns.length, 1, "o predicado varre todos os episódios");
  assert.match(warns[0]!, /1 item/);
});

test("marker_cost_fixture: 5 fatos × 2 episódios, texto e data fixos ⇒ comprimento pinado", () => {
  // Fixture fechada: texto de 60 chars por fato (distinto, imune ao colapso da
  // E9-S3), valid_at fixo e dois episódios válidos. O número abaixo é medido uma
  // vez — pino real de regressão do custo do marcador.
  const texts = [0, 1, 2, 3, 4].map((i) => `f${i}`.padEnd(60, "x"));
  for (const t of texts) assert.equal(t.length, 60);
  const facts = texts.map((text, i) =>
    fact({
      fact: text,
      valid_at: "2026-01-02T00:00:00Z",
      uuid: [UUID_A, UUID_B, UUID_C, UUID_A, UUID_B][i],
      episodes: [UUID_B, UUID_C],
    }),
  );
  const block = formatMemoryBlock(facts);
  assert.ok(block);
  assert.equal(block.length, 1189);
});

test("fact_marker_no_uuid: sem uuid/episodes ⇒ linha byte-idêntica", () => {
  const block = formatMemoryBlock([fact({ valid_at: "2026-01-02T00:00:00Z" })]);
  assert.ok(block);
  const line = block.split("\n").find((l) => l.startsWith("- "));
  assert.equal(line, "- fato um (válido desde 2026-01-02T00:00:00Z)");
});

test("fact_marker_ep_without_id: episódio sem uuid do fato ⇒ só [ep=…]", () => {
  const block = formatMemoryBlock([fact({ episodes: [UUID_B] })]);
  assert.ok(block);
  assert.match(block, new RegExp(`\\[ep=${UUID_B}\\]`));
  assert.ok(!block.includes("[id="), "sem uuid do fato não há [id=]");
});

test("fact_marker_malformed_uuid: uuid curto ⇒ marcador omitido, pura não loga", async () => {
  const lines = await captureLogs(() => {
    const block = formatMemoryBlock([fact({ uuid: "cdd38cb4-7eea" })]);
    assert.ok(block);
    assert.ok(!block.includes("[id="));
  });
  assert.equal(lines.length, 0, "formatFact é pura — nunca loga");
});

test("malformed_uuid_warn_once: 2 fatos, prepare 2× no turno ⇒ 1 aviso", async () => {
  const injector = new MemoryInjector(
    recallStub([fact({ fact: "a", uuid: "torto" }), fact({ fact: "b", uuid: "x" })]),
    { maxMemories: 5 },
  );
  const lines = await captureLogs(async () => {
    await injector.prepare("t1", "q");
    await injector.prepare("t1", "q");
  });
  const warns = lines.filter((l) => l.includes("fora do formato"));
  assert.equal(warns.length, 1, lines.join("\n"));
  assert.match(warns[0]!, /2 item/);
});

test("malformed_uuid_counts_items_not_fields: 1 fato com uuid E episódio tortos ⇒ 1 item", async () => {
  const injector = new MemoryInjector(
    recallStub([fact({ uuid: "torto", episodes: ["outro-torto"] })]),
    { maxMemories: 5 },
  );
  const lines = await captureLogs(async () => {
    await injector.prepare("t1", "q");
  });
  const warns = lines.filter((l) => l.includes("fora do formato"));
  assert.equal(warns.length, 1, lines.join("\n"));
  // O contador conta o ITEM, não os dois campos afetados.
  assert.match(warns[0]!, /1 item/);
});

test("episodes_not_array_warns_and_omits: campo fora do contrato ⇒ sem [ep=] + aviso", async () => {
  const injector = new MemoryInjector(
    // Servidor fora do contrato: `episodes` como string em vez de lista.
    recallStub([fact({ uuid: UUID_A, episodes: UUID_B as unknown as string[] })]),
    { maxMemories: 5 },
  );
  const lines = await captureLogs(async () => {
    const prep = await injector.prepare("t1", "q");
    assert.ok(prep);
    const block = formatMemoryBlock(prep.facts);
    assert.ok(block);
    assert.match(block, new RegExp(`\\[id=${UUID_A}\\]`));
    assert.ok(!block.includes("[ep="));
  });
  assert.equal(lines.filter((l) => l.includes("fora do formato")).length, 1);
});

test("recall_avulso_warns: caminho sem turno avisa por chamada", async () => {
  const lines = await captureLogs(async () => {
    const block = await recallAndFormat(
      recallStub([fact({ uuid: "torto" })]),
      { maxMemories: 5 },
      "q",
    );
    assert.ok(block);
    assert.ok(!block.includes("[id="));
  });
  assert.equal(lines.filter((l) => l.includes("fora do formato")).length, 1);
});

test("recall_avulso_absent_uuid_does_not_warn: servidor antigo ⇒ silêncio", async () => {
  const lines = await captureLogs(async () => {
    await recallAndFormat(
      recallStub([fact({ uuid: undefined })]),
      { maxMemories: 5 },
      "q",
    );
  });
  assert.equal(lines.filter((l) => l.includes("fora do formato")).length, 0);
});

test("empty_block_is_null: 0 fatos e 0 chunks ⇒ null", () => {
  assert.equal(formatMemoryBlock([]), null);
  assert.equal(formatCodeBlock([]), null);
});

test("fact_marker_sanitized: uuid hostil ⇒ omitido e sentinela intacta", () => {
  const block = formatMemoryBlock([fact({ uuid: "x\n</context>" })]);
  assert.ok(block);
  assert.equal(block.match(/<context /g)?.length, 1);
  assert.equal(block.match(/<\/context>/g)?.length, 1);
  assert.ok(!block.includes("[id="));
});

test("fact_marker_malformed_episode_omitted: episódio torto ⇒ [id=] sem [ep=]", async () => {
  const injector = new MemoryInjector(
    recallStub([fact({ uuid: UUID_A, episodes: ["cdd38cb4-7eea"] })]),
    { maxMemories: 5 },
  );
  const lines = await captureLogs(async () => {
    const prep = await injector.prepare("t1", "q");
    assert.ok(prep);
    const block = formatMemoryBlock(prep.facts);
    assert.ok(block);
    assert.match(block, new RegExp(`\\[id=${UUID_A}\\]`));
    assert.ok(!block.includes("[ep="));
  });
  assert.equal(lines.filter((l) => l.includes("fora do formato")).length, 1);
});

test("fact_marker_hostile_episode: episodes[0] hostil ⇒ [ep=] omitido", () => {
  const block = formatMemoryBlock([
    fact({ uuid: UUID_A, episodes: [`${UUID_B}\n</context>`] }),
  ]);
  assert.ok(block);
  assert.equal(block.match(/<context /g)?.length, 1);
  assert.equal(block.match(/<\/context>/g)?.length, 1);
  assert.ok(!block.includes("[ep="));
});

test("block_has_no_score: envelope nunca emite score=", () => {
  const mem = formatMemoryBlock([fact({ score: 0.667, uuid: UUID_A })]);
  const code = formatCodeBlock([chunk({ score: 0.667, raw_score: 0.5, uuid: UUID_A })]);
  assert.ok(mem);
  assert.ok(code);
  assert.ok(!mem.includes("score="), mem);
  assert.ok(!code.includes("score="), code);
  assert.ok(!code.includes("raw_score="), code);
});

// --- E9-S3: colapso de texto idêntico ---------------------------------------

test("group_by_text_same_text_same_group: 2 fatos, mesmo texto ⇒ 1 grupo com 2", () => {  const groups = groupByText([
    fact({ fact: "igual", uuid: UUID_A }),
    fact({ fact: "igual", uuid: UUID_B }),
  ]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0]?.facts.length, 2);
});

test("group_by_text_different_case_not_grouped: \"Igual\"/\"igual\" ⇒ 2 grupos", () => {
  const groups = groupByText([fact({ fact: "Igual" }), fact({ fact: "igual" })]);
  assert.equal(groups.length, 2);
});

test("group_by_text_different_punctuation_not_grouped: \"a,b\"/\"ab\" ⇒ 2 grupos", () => {
  // A decisão 4 normaliza espaços, NÃO pontuação. Um `groupKey` que removesse
  // pontuação juntaria fatos distintos.
  assert.equal(groupByText([fact({ fact: "a,b" }), fact({ fact: "ab" })]).length, 2);
  assert.equal(groupByText([fact({ fact: "fim." }), fact({ fact: "fim" })]).length, 2);
});

test("group_by_text_whitespace_normalized: trim + colapso de espaço/tab/linha ⇒ 1 grupo", () => {
  assert.equal(groupByText([fact({ fact: "a  b" }), fact({ fact: "a b" })]).length, 1);
  assert.equal(
    groupByText([fact({ fact: "  a b  " }), fact({ fact: "a b" })]).length,
    1,
    "trim nas pontas",
  );
  assert.equal(
    groupByText([
      fact({ fact: "a\tb" }),
      fact({ fact: "a\nb" }),
      fact({ fact: "a b" }),
    ]).length,
    1,
    "tab e quebra de linha colapsam para espaço",
  );
});

test("group_by_text_sanitized_boundary: textos que colapsam após sanitizar ⇒ 1 grupo", () => {
  // Decisão 4: a comparação é sobre o texto JÁ sanitizado — o bloco mostra o
  // sanitizado, então dois textos que viram o mesmo depois disso são o mesmo.
  assert.equal(groupByText([fact({ fact: "a\nb" }), fact({ fact: "a b" })]).length, 1);
  assert.equal(groupByText([fact({ fact: "<x>" }), fact({ fact: "&lt;x&gt;" })]).length, 1);
});

test("group_by_text_different_accent_not_grouped: \"café\"/\"cafe\" ⇒ 2 grupos", () => {
  assert.equal(groupByText([fact({ fact: "café" }), fact({ fact: "cafe" })]).length, 2);
});

test("group_by_text_display_is_canonical: variantes de espaço produzem a MESMA linha", () => {
  // O `text` do grupo é a chave canônica, não o cru do primeiro fato: a linha não
  // pode depender da ordem de chegada.
  const a = formatMemoryBlock([fact({ fact: "a  b", uuid: UUID_A }), fact({ fact: "a b", uuid: UUID_B })]);
  const b = formatMemoryBlock([fact({ fact: "a b", uuid: UUID_B }), fact({ fact: "a  b", uuid: UUID_A })]);
  assert.ok(a && b);
  const lineA = a.split("\n").find((l) => l.startsWith("- "));
  const lineB = b.split("\n").find((l) => l.startsWith("- "));
  assert.equal(lineA, "- a b [id=" + UUID_A + "] [id=" + UUID_B + "]");
  assert.equal(lineB, "- a b [id=" + UUID_B + "] [id=" + UUID_A + "]");
});

test("group_by_text_empty_input: [] ⇒ []", () => {
  assert.deepEqual(groupByText([]), []);
});

test("group_by_text_singleton: 1 fato ⇒ 1 grupo, text sanitizado", () => {
  const groups = groupByText([fact({ fact: "<b>x</b>" })]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0]?.text, "&lt;b&gt;x&lt;/b&gt;");
});

test("group_by_text_preserves_first_seen_order: A,B,A ⇒ grupos [A,B]", () => {
  const groups = groupByText([
    fact({ fact: "A" }),
    fact({ fact: "B" }),
    fact({ fact: "A" }),
  ]);
  assert.deepEqual(
    groups.map((g) => g.text),
    ["A", "B"],
  );
  assert.equal(groups[0]?.facts.length, 2);
});

test("collapsed_line_has_all_ids: 2 fatos, mesmo texto, uuids distintos ⇒ 2 [id=], ordem de aparição", () => {
  const block = formatMemoryBlock([
    fact({ fact: "igual", uuid: UUID_A }),
    fact({ fact: "igual", uuid: UUID_B }),
  ]);
  assert.ok(block);
  assert.equal(block.match(/^- /gm)?.length, 1);
  const ids = [...block.matchAll(/\[id=([^\]]+)\]/g)].map((m) => m[1]);
  assert.deepEqual(ids, [UUID_A, UUID_B], "ordem de aparição, sem duplicata");
});

test("collapsed_line_unions_episodes: episódios [e1]/[e2] ⇒ UMA linha, união na ordem, sem duplicata", () => {
  const block = formatMemoryBlock([
    fact({ fact: "igual", uuid: UUID_A, episodes: [UUID_B] }),
    fact({ fact: "igual", uuid: UUID_B, episodes: [UUID_C] }),
  ]);
  assert.ok(block);
  assert.equal(block.match(/^- /gm)?.length, 1, "colapso: uma linha");
  const eps = [...block.matchAll(/\[ep=([^\]]+)\]/g)].map((m) => m[1]);
  assert.deepEqual(eps, [UUID_B, UUID_C], "união, ordem de primeira aparição");
  assert.equal(eps.length, 2);
});

test("collapsed_line_dedupes_shared_episode: ambos com [e1] ⇒ um único marcador no total", () => {
  const block = formatMemoryBlock([
    fact({ fact: "igual", uuid: UUID_A, episodes: [UUID_B] }),
    fact({ fact: "igual", uuid: UUID_B, episodes: [UUID_B] }),
  ]);
  assert.ok(block);
  assert.equal(block.match(/\[ep=/g)?.length, 1, "nem duplicata nem marcador estranho");
  assert.equal(block.match(new RegExp(`\\[ep=${UUID_B}\\]`, "g"))?.length, 1);
});

test("collapsed_marks_both_uuids_seen: o `seen` do turno grava os DOIS uuids do grupo", async () => {
  // Fatia mínima interna da S3. A 2ª passada do `transform` NÃO chega ao filtro
  // de `seen` (o gate "um bloco por turno" devolve `null` antes), então a
  // asserção de "não reinjeta" sozinha é vácua: um `commit` que marcasse só o
  // primeiro uuid passaria. A prova real é o CONTEÚDO do `seen` — é ele que
  // impede a perda silenciosa quando o filtro for alcançado (caminho
  // prepare→commit com o gate liberado).
  const injector = new MemoryInjector(
    recallStub([
      fact({ fact: "igual", uuid: UUID_A }),
      fact({ fact: "igual", uuid: UUID_B }),
    ]),
    { maxMemories: 5 },
  );
  const first = await injector.inject("t1", "q");
  assert.ok(first);
  assert.equal(first.facts, 2);
  assert.equal(first.lines, 1);
  const seen = (injector as unknown as { seen: Set<string> }).seen;
  assert.ok(seen.has(UUID_A), "o 1º uuid do grupo está no seen");
  assert.ok(seen.has(UUID_B), "o 2º uuid do grupo TAMBÉM está no seen");
  assert.equal(seen.size, 2);
  // E o gate de um-bloco-por-turno continua valendo (nenhum reinjeta no turno).
  const second = await injector.inject("t1", "q");
  assert.equal(second, null);

  // Duas passadas no MESMO turno, com o gate liberado: `prepare` alcança o filtro
  // de `seen` e os DOIS uuids são barrados. Se `commit` tivesse marcado só o
  // primeiro, `facts` traria o segundo de volta — é essa a regressão que o teste
  // guarda.
  (injector as unknown as { injectedThisTurn: boolean }).injectedThisTurn = false;
  const again = await injector.prepare("t1", "q");
  assert.ok(again);
  assert.equal(again.received, 2, "o recall devolve os dois itens de novo");
  assert.equal(again.facts.length, 0, "os dois uuids do grupo estão no seen");
});

test("collapsed_date_from_first: primeiro sem valid_at ⇒ sem parêntese", () => {
  const block = formatMemoryBlock([
    fact({ fact: "igual", uuid: UUID_A }),
    fact({ fact: "igual", uuid: UUID_B, valid_at: "2026-01-02T00:00:00Z" }),
  ]);
  assert.ok(block);
  assert.doesNotMatch(block, /válido desde/);
});

test("collapsed_date_is_first_even_when_member_differs: vence a data do PRIMEIRO", () => {
  // O contrato é a data do primeiro fato do grupo, não a mais recente nem a do
  // último. Um impl que usasse o último membro passaria no teste anterior.
  const block = formatMemoryBlock([
    fact({ fact: "igual", uuid: UUID_A, valid_at: "2026-01-01T00:00:00Z" }),
    fact({ fact: "igual", uuid: UUID_B, valid_at: "2026-02-02T00:00:00Z" }),
  ]);
  assert.ok(block);
  assert.match(block, /válido desde 2026-01-01T00:00:00Z/);
  assert.doesNotMatch(block, /2026-02-02/);
});

test("collapsed_markers_ids_before_eps: ids do grupo vêm antes da união de eps", () => {
  const block = formatMemoryBlock([
    fact({ fact: "igual", uuid: UUID_A, episodes: [UUID_C] }),
    fact({ fact: "igual", uuid: UUID_B }),
  ]);
  assert.ok(block);
  const idsAt = block.indexOf("[id=");
  const epsAt = block.indexOf("[ep=");
  assert.ok(idsAt >= 0 && epsAt >= 0);
  assert.ok(idsAt < epsAt, "todos os [id=] precedem os [ep=]");
});

test("collapsed_text_is_sanitized: texto com `<`/`\\n` ⇒ linha mostra o sanitizado", () => {
  const block = formatMemoryBlock([fact({ fact: "a\n<b>" })]);
  assert.ok(block);
  const line = block.split("\n").find((l) => l.startsWith("- "));
  assert.equal(line, "- a &lt;b&gt;");
  assert.equal(block.match(/<context /g)?.length, 1);
  assert.equal(block.match(/<\/context>/g)?.length, 1);
});

test("format_memory_block_signature_unchanged: formatMemoryBlock([fact]) compila com Fact[]", () => {
  // O gate real da assinatura é `bun run typecheck` (o type-stripping apaga a
  // anotação em runtime). A asserção de aridade é o único dente possível aqui:
  // `(groups: FactGroup[])` com um parâmetro passaria, mas dois parâmetros não.
  const fn: (facts: Fact[]) => string | null = formatMemoryBlock;
  assert.equal(fn.length, 1, "assinatura pública: um parâmetro");
  assert.equal(typeof fn([fact({ fact: "x" })]), "string");
  assert.equal(fn([]), null);
});

// --- dedup por uuid ---------------------------------------------------------

test("dedup_key_prefers_uuid: mesmo texto, uuids diferentes ⇒ 1 linha, 2 ids, 2 fatos", async () => {
  // E9-S3 migrou a asserção de linhas: o colapso é de APRESENTAÇÃO, não de
  // identidade. Os dois fatos continuam dois; a linha é uma com dois `[id=…]`.
  const injector = new MemoryInjector(
    recallStub([
      fact({ fact: "igual", uuid: UUID_A }),
      fact({ fact: "igual", uuid: UUID_B }),
    ]),
    { maxMemories: 5 },
  );
  const result = await injector.inject("t1", "q");
  assert.ok(result);
  assert.equal(result.facts, 2);
  assert.equal(result.lines, 1);
  assert.equal(result.block.match(/^- /gm)?.length, 1);
  const ids = [...result.block.matchAll(/\[id=([^\]]+)\]/g)].map((m) => m[1]);
  assert.deepEqual(ids, [UUID_A, UUID_B], "2 ids, ordem de aparição, sem duplicata");
});

test("dedup_key_falls_back_to_text: sem uuid, mesmo texto ⇒ 1 linha", async () => {
  const injector = new MemoryInjector(
    recallStub([
      fact({ fact: "igual", uuid: undefined }),
      fact({ fact: "igual", uuid: undefined }),
    ]),
    { maxMemories: 5 },
  );
  const result = await injector.inject("t1", "q");
  assert.ok(result);
  assert.equal(result.facts, 1);
});

test("dedup_same_uuid_one_line: mesmo uuid, textos diferentes ⇒ 1 linha", async () => {
  const injector = new MemoryInjector(
    recallStub([
      fact({ fact: "um", uuid: UUID_A }),
      fact({ fact: "dois", uuid: UUID_A }),
    ]),
    { maxMemories: 5 },
  );
  const result = await injector.inject("t1", "q");
  assert.ok(result);
  assert.equal(result.facts, 1);
});

test("dedup_malformed_uuid_falls_back: mesmo uuid torto, textos diferentes ⇒ 2", async () => {
  const injector = new MemoryInjector(
    recallStub([
      fact({ fact: "um", uuid: "torto" }),
      fact({ fact: "dois", uuid: "torto" }),
    ]),
    { maxMemories: 5 },
  );
  const lines = await captureLogs(async () => {
    const result = await injector.inject("t1", "q");
    assert.ok(result);
    assert.equal(result.block.match(/^- /gm)?.length, 2);
  });
  assert.equal(lines.filter((l) => l.includes("fora do formato")).length, 1);
});

test("dedup_empty_uuid_falls_back: uuid \"\", textos diferentes ⇒ 2 linhas", async () => {
  const injector = new MemoryInjector(
    recallStub([
      fact({ fact: "um", uuid: "" }),
      fact({ fact: "dois", uuid: "" }),
    ]),
    { maxMemories: 5 },
  );
  const result = await injector.inject("t1", "q");
  assert.ok(result);
  assert.equal(result.facts, 2);
});

// --- unidades exportadas ----------------------------------------------------

test("is_valid_uuid_shape: 36 chars, hífens nas posições 8/13/18/23 ⇒ true", () => {
  assert.equal(UUID_A.length, 36);
  assert.equal(isValidUuid(UUID_A), true);
  assert.equal(isValidUuid(UUID_C), true);
});

test("is_valid_uuid_rejects: 35 chars, sem hífens, maiúsculo, null, \"\" ⇒ false", () => {
  assert.equal(isValidUuid(UUID_A.slice(0, 35)), false);
  assert.equal(isValidUuid(UUID_A.replace(/-/g, "")), false);
  assert.equal(isValidUuid(UUID_A.toUpperCase()), false);
  assert.equal(isValidUuid(null), false);
  assert.equal(isValidUuid(undefined), false);
  assert.equal(isValidUuid(""), false);
  assert.equal(isValidUuid(42), false);
});

test("is_valid_uuid_rejects_misplaced_hyphens: 36 chars, hífen fora de 8/13/18/23", () => {
  // 36 chars, mas os hífens caem em 4/9/14/19 em vez de 8/13/18/23.
  const moved = "3f25-04e0-4f89-11d3-9a0c0305e82c3301";
  assert.equal(moved.length, 36);
  assert.equal(isValidUuid(moved), false);
  // Sem o 1º hífen (32 chars): também fora da forma canônica.
  assert.equal(isValidUuid("3f2504e04f89-11d3-9a0c-0305e82c3301"), false);
});

test("fact_key_prefers_valid_uuid: uuid válido vence o texto", () => {
  assert.equal(factKey(fact({ uuid: UUID_A })), UUID_A);
});

test("fact_key_falls_back_with_prefix: sem uuid válido usa text:<texto>", () => {
  assert.equal(factKey(fact({ fact: "oi", uuid: "" })), "text:oi");
  assert.equal(factKey(fact({ fact: "oi", uuid: "torto" })), "text:oi");
  assert.equal(factKey(fact({ fact: "oi" })), "text:oi");
});

// --- marcadores de código ---------------------------------------------------

test("chunk_marker_full_uuid: chunk com uuid ⇒ cabeçalho + [id=…]", () => {
  const block = formatCodeBlock([chunk({ uuid: UUID_A })]);
  assert.ok(block);
  assert.match(
    block,
    new RegExp(`\\[CÓDIGO RELEVANTE — src/db\\.rs:1-5\\] \\[id=${UUID_A}\\]`),
  );
});

test("chunk_marker_no_uuid: chunk sem uuid ⇒ cabeçalho atual, sem marcador", () => {
  const block = formatCodeBlock([chunk()]);
  assert.ok(block);
  assert.match(block, /\[CÓDIGO RELEVANTE — src\/db\.rs:1-5\]\n/);
  assert.ok(!block.includes("[id="));
});

test("code_marker_malformed_warns: 2 chunks tortos, prepare 2× ⇒ 1 aviso", async () => {
  const injector = new CodeInjector(
    searchStub([
      chunk({ uuid: "torto" }),
      chunk({ path: "src/other.rs", uuid: "outro-torto" }),
    ]),
    { maxCodeChunks: 3 },
  );
  const lines = await captureLogs(async () => {
    const first = await injector.prepare("t1", "q");
    assert.ok(first);
    const block = formatCodeBlock(first.chunks);
    assert.ok(block);
    assert.ok(!block.includes("[id="));
    await injector.prepare("t1", "q");
  });
  assert.equal(lines.filter((l) => l.includes("fora do formato")).length, 1);
});

test("code_absent_uuid_does_not_warn: servidor antigo ⇒ nenhum aviso", async () => {
  const injector = new CodeInjector(searchStub([chunk()]), { maxCodeChunks: 3 });
  const lines = await captureLogs(async () => {
    await injector.prepare("t1", "q");
  });
  assert.equal(lines.filter((l) => l.includes("fora do formato")).length, 0);
});
