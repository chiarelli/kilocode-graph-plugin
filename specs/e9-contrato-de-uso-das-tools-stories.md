# E9 — Contrato de uso das tools de navegação: instrução correta, episódios expansíveis, bloco sem repetição

**Data:** 2026-11-04

**Fonte:** [RFC-003 rev. 2](../docs/rfc/003-contrato-de-uso-das-tools-de-navegacao.md) (P1–P7) ·
[RFC-001](../docs/rfc/001-navegacao-e-integridade-do-grafo-de-codigo.md) §4/§5/§6 ·
[E17 do memtier](../../../graphiti-daemon/specs/e17-integridade-navegacao-memoria.md)
(o que o servidor passou a entregar) · [RFC-007 do memtier](../../../graphiti-daemon/docs/rfc/007-integridade-da-navegacao-de-memoria.md)
(triagem D1–D8) · [ADR-006](../docs/adr/006-push-vs-pull-mcp.md) · [ADR-009](../docs/adr/009-limites-por-endpoint-e-piso-de-confianca.md) ·
`docs/ARCHITECTURE.md` §2/§5 · `docs/PRD.md` FR-603

**Natureza:** correção de **texto, formatação e observabilidade** sobre código em produção.
**Não** há rota nova, **não** há mudança no memtier, **não** há migração de dado. O servidor
já entrega tudo o que esta epic consome (v1.2.0).

**Tracer bullet:** **não** para a epic, com uma ressalva registrada em §"Por que sem tracer
bullet". Nenhuma camada **externa** nova é atravessada; há, porém, um contrato interno novo
entre `prepare` → `commit` → formatação, e é por isso que a S3 pede um teste de duas passadas.

**Marcadores `TODO(tracer-bullet):`:** **nenhum**.

**Depende de:**

- **memtier v1.2.0** ✅ — medido ao vivo em 2026-11-04: `memory_neighbors` com `next_cursor`
  (paginação completa, sem duplicata), `memory_episode_facts` (8ª tool), `pattern` de uuid nos
  três bodies, `code_neighbors` truncando no orçamento em vez de 422.
  **Nada desta epic exige o v1.2.0 para não quebrar** — o que exige é para **valer**: a S1
  cita `memory_episode_facts`, que não existe antes dele. O plugin continua funcionando
  contra o v1.1.0; o comportamento nesse caso está declarado na S1.
- **E8** ✅ — `[id=…]`/`[ep=…]` no bloco, `system.transform` derivado da config.
- **E2/E3c** ✅ — bloco de memória e bloco de código em produção.

**Ambiente de dev:** `bun run typecheck` · `npm test` (`node --test "tests/**/*.test.ts"`) ·
E2E gated `E2E=1` com o memtier de pé em `127.0.0.1:8400` (tokens do `docs/RUNBOOK-E2E.md`).

**Baseline medido antes da epic:** `npm test` = **694 testes, 665 pass, 29 skip, 0 fail**.

---

## Problema

A E8 ensinou o modelo a **usar** os ids: `[id=…]` abre a vizinhança, `[ep=…]` abre o texto.
O que ela não fez foi conferir se o protocolo ensinado é **executável** com o servidor que
existe. Medido no v1.2.0, três das linhas da instrução estão erradas ou incompletas:

| Linha da instrução | Problema |
|---|---|
| `code_neighbors (… depth)` | `depth: 2` → **422**. O campo é fixo em 1 |
| (ausente) | `memory_episode_facts` existe, é a tool mais barata e a única que vai do episódio aos fatos |
| `memory_episodes (uuids de [ep=…])` | o lote máximo é **5**; 6 → 422 |
| `[ep=<primeiro> +N]` no bloco | **~12%** dos fatos têm >1 episódio (máx. 9) e **nenhuma tool entrega os demais** |

E duas coisas que a E8 não tinha como ver:

- **~20% dos slots** do bloco (1 de 5) são texto idêntico com uuid diferente, confirmado no
  v1.2.0 em 2 de 3 consultas de referência.
- A perda no caminho até o bloco **não** vem do corte por `maxMemories`: o `recall` já é
  enviado com `limit = maxMemories`. O que perde em silêncio é o **dedup do turno** e o
  **colapso**. A RFC-003 rev. 1 errou nesse ponto; ver S4.

---

## Decisões de design fixadas nesta decomposição

Estas decisões são **contrato das stories**. Mudá-las exige registrar o porquê no commit.

### 1. A instrução deriva do **estado real**, não de uma lista literal

`buildInstruction` já deriva a presença de código de `codeIndexEnabled`. O mesmo vale para
memória: a linha de `memory_episode_facts` só aparece quando `mcpEnabled` — como todas as
outras. **Não** se acrescenta uma flag de config por tool: a lista já é derivada de duas
flags (`mcp.enabled`, `code_index.enabled`) e o servidor é quem publica o conjunto. Uma flag
por tool transformaria a config do plugin num espelho do servidor, que é exatamente o
acoplamento que a ADR-006 evita.

### 2. A instrução **não** promete parâmetro que o servidor recusa

Regra verificável: todo parâmetro citado entre parênteses na instrução é aceito pelo
servidor com um valor do domínio declarado. `depth` em `code_neighbors` viola isso; `depth`
em `recall` não (1..3 funciona).

O teste que dá dente a esta regra está definido na S1 com escopo **fechado**: só os
parâmetros que são **chamáveis com valor concreto** (`limit`, `depth`, `uuids`, `as_of`,
`entity_types`, `direction`, `edge_kind`, `labels`, `min_score`). `truncated` é campo de
**saída**; `36 chars` é propriedade do uuid; `até 5` é restrição de cardinalidade;
`next_cursor` exige duas chamadas. Esses quatro são verificados por **asserção de texto**,
não por chamada — a distinção está na tabela de testes da S1.

### 3. `[ep=…]` carrega **todos** os episódios, sem `+N`

`[ep=<u1>] [ep=<u2>] …`. Custo medido em 105 fatos de `alfa`: **+1.344 chars** no total,
**+12,8 chars por fato** (42,4 → 55,2). No default de 5 fatos: **~64 chars por turno**. O
`+N` sai do código — não fica como legado "para o caso de". Um marcador que informa ausência
sem oferecer caminho é pior que a ausência.

**A regra de omissão passa a ser por item de `episodes`, não por "o primeiro".** Regras
completas e a função que as implementa estão na S2. Resumo: item válido → marcador; item
malformado → **aquele** marcador omitido, os válidos do mesmo fato entram; `episodes`
ausente/vazio/não-lista → nenhum marcador. O aviso continua **um por turno**, contando
**itens** (fatos) afetados, não marcadores.

### 4. Colapsar texto idêntico é **formatação dentro de `formatMemoryBlock`**

O `factKey` (dedup por uuid) **não muda**. Dois fatos de mesmo texto continuam sendo dois
fatos; o que muda é que passam a ocupar **uma linha** com dois `[id=…]`.

**A assinatura pública de `formatMemoryBlock` NÃO muda:** continua `(facts: Fact[]) =>
string | null`. O agrupamento é interno. Isso é deliberado: existem **13 usos em
`tests/e8_s1.test.ts`** e **3 em `tests/inject.test.ts`**, mais `recallAndFormat` (`:275`) e
`commit` (`:380`). Mudar o parâmetro para `FactGroup[]` quebraria todos eles por tipo, sem
ganho. `groupByText` é exportada **apenas porque é pura e testável direto** — não é
plumbing novo entre camadas.

Motivo para separar colapso de dedup: o dedup de turno é **identidade** (um fato não volta no
mesmo turno); o colapso é **apresentação** (dois fatos distintos que dizem a mesma coisa).
Misturar os dois faria o `seen` do turno marcar um uuid que nunca foi injetado, e o fato
"perdido" nunca mais apareceria — bug silencioso de memória.

**União de episódios, não interseção.** Dois fatos de texto igual podem ter episódios
diferentes. A linha colapsada traz a **união**, na ordem de primeira aparição, sem
duplicata. É o que preserva a decisão 3.

Normalização para agrupar: `trim()` + colapso de espaços internos (`\s+` → `" "`). **Não**
normaliza caixa, acento nem pontuação. A comparação é feita sobre o texto **já sanitizado**
(`sanitizeFactText`, `src/inject/memory.ts:57-59`): dois textos distintos antes da
sanitização que colapsam depois são o **mesmo** texto no bloco, e portanto o mesmo grupo.
Isso é intencional — o bloco mostra o texto sanitizado.

**O que o colapso NÃO faz:** não escolhe um uuid "vencedor", não descarta as arestas do
outro, não muda `total_neighbors` nem o que o servidor devolve, não altera o ranking.

### 5. A observabilidade passa a distinguir o que é distinto — e `facts` mantém o significado

Hoje: `inject recall_ms=… facts=… injected_chars=…`.

**`facts` continua contando fatos (itens), não linhas.** Essa é a decisão que evita quebrar
o significado histórico do campo: antes da E9, `facts == linhas` porque não havia colapso;
depois, `facts` passa a poder ser **maior** que `lines`. Quem lê o campo continua lendo "quantos
fatos entraram no turno".

Contrato novo (aditivo, uma linha de log, ordem fixada):

```
inject recall_ms=812 received=5 facts=2 lines=1 dropped=3 injected_chars=640
```

| Campo | Significado | Igualdade |
|---|---|---|
| `received` | itens devolvidos pelo `recall`, antes de dedup e colapso | — |
| `facts` | **itens** representados no bloco (após dedup) | `facts ≤ received` |
| `lines` | **linhas** do bloco (após colapso) | `lines ≤ facts` |
| `dropped` | itens do `recall` que não estão no bloco | **`dropped = received - facts`** |
| `injected_chars` | chars do bloco | — |

`dropped` cobre **todos** os motivos de ausência: dedup do turno, colapso não (o colapso não
remove item — os dois uuids continuam na linha) e corte por teto. A fórmula é
`received - facts`, e portanto:

- colapso **não** infla `dropped` (2 fatos em 1 linha ⇒ `facts=2 lines=1 dropped=0`);
- dedup infla `dropped` (5 recebidos, 2 já vistos ⇒ `dropped=3`);
- corte por orçamento infla `dropped` se e quando ocorrer.

**Onde cada número nasce.** `received` só existe em `prepare` (é `result.facts.length`,
antes do filtro de `seen`). `MemoryPrep` ganha `received: number`. `facts` e `lines` nascem em
`commit`, que é quem vê a lista final e o bloco. `dropped` é derivado em `commit`.

**Sobre o corte por orçamento.** `prepare` já corta a `maxMemories` (`:367`) e o
`applyJointBudget` pode cortar de novo — mas o servidor nunca devolve mais que
`limit = maxMemories`, então o corte é, no caminho normal, **zero**. A spec **não** afirma que
é impossível: se um servidor ignorar `limit` (versão antiga, bug, `limit: 0` com semântica
inesperada), o corte pode ocorrer e aparece em `dropped`. O teste de S4 fixa o caso normal,
não uma impossibilidade.

### 6. A documentação da não-dirigidade **fica** — e a de tools é corrigida

A rev. 1 desta RFC mandou **adicionar ressalva** em `ARCHITECTURE.md` porque o servidor não
era simétrico. O v1.2.0 corrigiu o defeito de plano (E17-S1) e a simetria medida é **0%** dos
pares sem truncamento (amostras independentes: 702 e 155 pares, 0 assimétricos). Consequência:
**a afirmação original de `ARCHITECTURE.md:255-258` está correta e fica**. O que muda é o
número de tools: **8**, não 7.

Registrar isso na doc é parte da entrega: quem ler a RFC-003 rev. 1 encontrará a instrução de
"adicionar ressalva" e precisa do sinal de que ela foi **revogada por medição**.

### 7. Ordem de execução: S1 → S2 → S3 → S4 → S5 (S4 depende de S3)

A RFC-003 §8 sugere P1+P2 → P5 → P3 → P4 → P7. A spec **inverte** P5 para depois de P3/P4
por dependência real: `dropped` é `received - facts` e `facts` inclui o efeito do colapso
(decisão 5). Implementar S4 antes de S3 faria o campo ser definido sem o fenômeno que ele
existe para medir. A inversão é registrada aqui, não é descuido.

---

## Stories

### E9-S1 — Instrução correta e derivada do estado (P1 + P2)

**Entrega:** `src/hooks/system.ts` — texto novo de `expansionParagraph` e `VOCABULARY`;
`INSTRUCTION_MAX_CHARS` permanece 1000.

**Texto — estrutura fixada** (a redação pode refinar; a **estrutura** é contrato):

```
PARÁGRAFO 1 — o que o bloco é (AMOSTRA; cite pelo id)
PARÁGRAFO 2 — uma linha por tool, com a chave de entrada entre parênteses:
  memory_neighbors (uuid de [id=…]; limit ≤25, next_cursor)
  memory_episode_facts (uuid de [ep=…])
  memory_episodes (uuids de [ep=…], até 5)
  recall (query; as_of, depth, entity_types)
  [se codeIndexEnabled] code_neighbors (uuid de [id=…]; direction, edge_kind)
  [se codeIndexEnabled] code_search (query; labels, min_score)
PARÁGRAFO 3 — vocabulário dos ids + semântica de `truncated`
```

**Texto final medido** (copiar literalmente; os testes medem o teto, não a redação):

```text
O workspace tem um grafo via MCP. Os blocos graph-memory e graph-code são uma AMOSTRA: cite pelo id e expanda o que faltar.

Expanda pelas tools, com o id como chave:
- memory_neighbors (uuid de [id=…]; limit ≤25, next_cursor): vizinhos.
- memory_episode_facts (uuid de [ep=…]): fatos do episódio.
- memory_episodes (uuids de [ep=…], até 5): texto do episódio.
- recall (query; as_of, depth, entity_types): outra busca.
- code_neighbors (uuid de [id=…]; direction, edge_kind): arestas.
- code_search (query; labels, min_score): outra busca.

Ids são uuid completo (36 chars): malformado é 422, inexistente é vazio. [id=…] é o fato ou o chunk; [ep=…] é o episódio, e a linha traz todos. `truncated: true` = há mais: siga `next_cursor` ou refaça a busca.
```

**Custo medido** (`String.length` sobre a saída literal de `buildInstruction`):

| Modo | Hoje | Proposto | Teto | Folga |
|---|---|---|---|---|
| com código | 707 | **752** | 1000 | 248 |
| sem código | 555 | **631** | 1000 | 369 |

Modo sem código = texto acima **sem** as duas linhas `code_*` (−121 chars).

**Três parágrafos preservados** — `instruction_three_paragraphs` depende disso. O parágrafo 3
**não cita nome de tool** (só `[id=…]`, `[ep=…]`, `truncated`, `next_cursor`), condição para
`system_instruction_no_code` continuar válido.

**`INSTRUCTION_MAX_CHARS` é asserção de teste, não enforcement de runtime.** `buildInstruction`
e `appendInstruction` não truncam. Esta story **não** acrescenta truncamento: manter o teto
como teste é o que existe hoje, e cortar o texto em produção esconderia erro de redação em vez
de falhar o CI. Registrado em Riscos.

**Compatibilidade com v1.1.0 (declarada).** Contra um servidor sem `memory_episode_facts`, a
instrução anuncia uma tool que o MCP não publica; o modelo recebe "tool não encontrada" ao
tentar. É degradação de servidor desatualizado, mesmo precedente da decisão 2 da E8 para
`uuid` ausente — **não** se adiciona `tools/list` ao boot só para filtrar a instrução (custo de
round-trip e caminho de falha novo). O E2E desta story roda contra o v1.2.0; o caminho v1.1.0
é coberto por asserção de texto, não por chamada.

**Testes:**

| teste | arquivo | caso | esperado |
|---|---|---|---|
| `instruction_no_depth_in_code_neighbors` | `tests/e8_s2.test.ts` | texto com código | a linha de `code_neighbors` **não** contém `depth` |
| `instruction_recall_keeps_depth` | idem | idem | a linha de `recall` **contém** `depth` |
| `instruction_lists_episode_facts` | idem | idem | contém `memory_episode_facts` |
| `instruction_episodes_batch_cap` | idem | idem | contém `até 5` |
| `instruction_mentions_next_cursor` | idem | idem | contém `next_cursor` |
| `instruction_mentions_full_uuid` | idem | idem | contém `36` |
| `instruction_cost_ceiling` | idem (migra) | ambos os modos | `full.length ≤ 1000` **e** `mem.length ≤ 1000`; **não** asserir igualdade exata |
| `instruction_three_paragraphs` | idem (existente) | — | continua 3 |
| `instruction_no_code_no_code_tools` | idem (migra) | `codeIndexEnabled=false` | sem `code_neighbors`/`code_search`/`code_sync`/`ingest`; **com** as 4 de memória |
| `instruction_present_lists_six` | idem (migra) | com código | contém as 6 tools (4 memória + 2 código) |
| `instruction_episode_facts_gated_by_mcp` | idem | `mcpEnabled=false` | `null` (nenhuma tool) |

**`instruction_cost_ceiling` assere `≤ 1000`, não o valor exato.** Asserir `== 752` tornaria
qualquer ajuste de vírgula uma falha de teste sem violação de contrato. Os valores 752/631
ficam como **medição registrada** nesta spec e no commit, não como pin. O pino é o teto.

> **Emenda 2026-11-13 (RFC-005 §5.3) — teto subiu para 1200.** Decisão do dono ao
> aprovar o gatilho de expansão de `memory_episode_facts`. O texto novo mede **925**
> com código e **804** sem, o que deixava apenas 75 chars sob o teto de 1000 — sem
> espaço para evoluir a redação. `INSTRUCTION_MAX_CHARS=1200`
> (`src/hooks/system.ts:31`) e o pin do teste passou a `assert.equal(…, 1200)`
> (`tests/e8_s2.test.ts`). A regra de não asserir o valor **medido** (só o teto)
> continua valendo. Critérios de aceite da E9-S1 que dizem "≤ 1000" leem-se como
> "≤ `INSTRUCTION_MAX_CHARS`". O teto de **resposta** do servidor
> (`MAX_RESPONSE_TOKENS=16000`) não muda — é outro limite.

**E2E dos parâmetros (S1):**

| teste | arquivo | o que faz |
|---|---|---|
| `e2e: instruction params accepted by server` | `tests/e2e/test_e2e_mcp.test.ts` (**não** `test_e2e_system_instruction.test.ts`) | com `E2E=1`, chama cada tool citada com um valor concreto dos parâmetros **chamáveis** e exige `200`/`isError:false` |

**Por que no `test_e2e_mcp.test.ts` e não no de instrução.** O harness de instrução
(`tests/e2e/test_e2e_system_instruction.test.ts:33-40`) boota com `daemon.url =
http://127.0.0.1:9` e **não tem token nem helpers MCP** — ele prova o hook, não o servidor. O
harness com `mcpRequest`/`listTools`/`callTool` e `Bearer` vive em
`tests/e2e/test_e2e_mcp.test.ts:54-117`. Citar o arquivo errado faria o implementador
reconstruir a infra de MCP do zero.

**Escopo fechado do E2E** — só os parâmetros inversíveis em chamada:

| parâmetro | chamada |
|---|---|
| `limit` (memória ≤25, código ≤50) | `memory_neighbors`/`code_neighbors` com `limit: 5` |
| `depth` (recall 1..3) | `recall` com `depth: 2` |
| `uuids` (≤5) | `memory_episodes` com 1 uuid real |
| `as_of` | `recall` com `as_of` ISO |
| `entity_types`, `labels`, `min_score` | `recall`/`code_search` com filtro |
| `direction`, `edge_kind` | `code_neighbors` com `direction: "both"` |
| (nova tool) | `memory_episode_facts` com 1 uuid real |

`truncated` (saída), `36 chars` (propriedade), `até 5` (cardinalidade) e `next_cursor`
(duas fases) ficam **fora** do E2E e são provados por asserção de texto — a tabela de
testes acima.

**Aceite da story:**

- `buildInstruction` não contém `depth` na linha de `code_neighbors` e contém `depth` na de `recall`.
- Contém `memory_episode_facts`, `até 5`, `36` e `next_cursor`.
- `≤ INSTRUCTION_MAX_CHARS` nos dois modos.
- `codeIndexEnabled=false` remove **as duas** tools de código e mantém as quatro de memória.
- E2E de parâmetros verde, no harness de MCP.

---

### E9-S2 — Todos os episódios no `[ep=…]` (P3)

**Entrega:** `src/inject/memory.ts` — `identityMarkers` emite um marcador por episódio válido;
`itemHasInvalidIdentity` varre **todos** os episódios; `+N` desaparece.

**Contrato — função de episódios válidos (definida aqui, não é lacuna):**

```ts
/**
 * Episódios VÁLIDOS do fato, na ordem do fio, sem duplicata.
 * - `episodes` ausente/null/vazio/não-lista ⇒ `[]`;
 * - item não-string ou fora da forma 8-4-4-4-12 ⇒ descartado;
 * - dedup preservando a primeira aparição;
 * - NÃO reordena.
 */
function episodesOf(fact: Fact): string[] {
  const eps = fact.episodes;
  if (!Array.isArray(eps)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const ep of eps) {
    if (!isValidUuid(ep) || seen.has(ep)) continue;
    seen.add(ep);
    out.push(ep);
  }
  return out;
}

function identityMarkers(fact: Fact): string {
  const markers: string[] = [];
  if (isValidUuid(fact.uuid)) markers.push(`[id=${fact.uuid}]`);
  for (const ep of episodesOf(fact)) markers.push(`[ep=${ep}]`);
  return markers.length > 0 ? ` ${markers.join(" ")}` : "";
}
```

**`itemHasInvalidIdentity` MUDA — este é o ponto que a versão anterior da spec errou.** Hoje
ele checa só `episodes[0]` (`src/inject/memory.ts:113-120`):

```ts
return presentButInvalid(episodes[0]);
```

Com o contrato novo, um item torto em `episodes[1..]` hoje retorna `false` (**zero** avisos),
porque `[0]` é válido. O predicado tem de virar:

```ts
return episodes.some((ep) => presentButInvalid(ep));
```

A contagem continua por **item** (fato): `invalidIdentityCount` não muda
(`src/inject/memory.ts:108-110`), porque `itemHasInvalidIdentity` devolve um booleano por fato.
Um fato com 1 episódio torto entre 3 é **um** item afetado — e o log diz "1 item".

**Regras, consolidadas:**

| Situação | Bloco | Log |
|---|---|---|
| `episodes` ausente/null/vazio | nenhum `[ep=…]` | nenhum (servidor antigo) |
| `episodes` não-lista | nenhum `[ep=…]` | **um** aviso por turno |
| **algum** item malformado | **aquele** omitido; os válidos entram | **um** aviso por turno |
| 2+ episódios válidos | **todos** os marcadores | nenhum |
| episódio repetido no mesmo fato | um marcador só | nenhum |

**Custo medido** (105 fatos com episódio, amostra de `alfa`; amostra independente de 146
fatos reproduziu a mesma ordem de grandeza — 6.196 → 7.812, +11,1/fato):

| Métrica | Hoje | Com todos | Delta |
|---|---|---|---|
| chars de marcador, total | 4.452 | 5.796 | **+1.344** |
| por fato | 42,4 | 55,2 | **+12,8** |

Default de 5 fatos: **~64 chars/turno**. Distribuição medida: 102 fatos com 1 episódio, 10
com 2, 1 com 4, 1 com 6, 1 com 8, 1 com 9 (amostras independentes deram 11%–12,1%).

**Testes:**

| teste | arquivo | caso | esperado |
|---|---|---|---|
| `fact_marker_all_episodes` | `tests/e8_s1.test.ts` | 3 episódios válidos | 3 marcadores `[ep=…]`, na ordem do fio |
| `fact_marker_no_plus_n` | idem | 3 episódios | o bloco **não** casa `/\+[0-9]/` |
| `episodes_of_skips_malformed` | idem | `[v1, torto, v3]` | `[ep=v1] [ep=v3]`, sem `[ep=torto]` |
| `episodes_of_dedupes_repeats` | idem | `[v1, v1, v2]` | `[ep=v1] [ep=v2]` |
| `episodes_of_non_array_is_empty` | idem | `episodes: "x"` | `[]` |
| `fact_marker_episodes_order_preserved` | idem | `[v2, v1]` | `[ep=v2] [ep=v1]` (não ordena) |
| `malformed_episode_counts_one_item` | idem | 1 fato com 1 episódio torto entre 3 | aviso diz **1** item |
| `malformed_episode_at_index_2_warns` | idem | 1 fato, `[v1, v2, torto]` | **avisa** (prova que o predicado varre todos) |
| `marker_cost_fixture` | idem | 5 fatos, cada um com 2 episódios, texto fixo de 60 chars e `valid_at` fixo | `block.length` igual a um número **pré-medido** no commit |

**`marker_cost_fixture` substitui o antigo `marker_cost_measured`.** A versão anterior pedia
"`<` o custo de 5 linhas duplicadas", que não define métrica nem fixture e é inescrevível
sem ambiguidade. A fixture agora tem texto, `valid_at` e cardinalidade fixos, e o número é
medido **uma vez** pelo implementador e asserido por igualdade — pino real de regressão.

**`fact_marker_plus_n` (existente, `tests/e8_s1.test.ts:80`) é substituído**, não apagado:
vira `fact_marker_all_episodes` com a asserção invertida. Manter os dois seria contradição.

**Aceite da story:**

- Fato com 2 episódios injeta **os dois** uuids; `memory_episodes` com ambos resolve
  `resolved: 2` (E2E).
- O bloco não contém `+N`.
- Um item malformado em **qualquer índice** não derruba os válidos, e o aviso conta **itens**.
- Episódio repetido dentro do mesmo fato não duplica marcador.
- Custo medido por igualdade na fixture.

---

### E9-S3 — Colapso de texto idêntico na apresentação (P4)

**Entrega:** `src/inject/memory.ts` — `groupByText` (pura, exportada), `FactGroup`, e
`formatMemoryBlock` agrupando internamente. **Assinatura pública inalterada.**

**Contrato:**

```ts
/** Um grupo de fatos de texto idêntico (já sanitizado), na ordem de aparição. */
export interface FactGroup {
  /** Texto do PRIMEIRO fato do grupo (sanitizado). `facts[0].fact` NÃO é igual a isto. */
  text: string;
  /** >= 1; todos com o mesmo texto sanitizado. Nunca reordenado. */
  facts: Fact[];
}

/** Agrupa por texto sanitizado. Preserva a ordem de primeira aparição dos grupos. */
export function groupByText(facts: Fact[]): FactGroup[];

/** Assinatura INALTERADA; agrupa internamente. */
export function formatMemoryBlock(facts: Fact[]): string | null;
```

**Por que `text` existe e é o sanitizado.** `facts[0].fact` é o texto **cru**; o bloco mostra o
sanitizado (`formatFact` aplica `sanitizeFactText`). Guardar o sanitizado no grupo evita
sanitizar duas vezes e evita que o teste compare com o cru por engano.

**Formatação da linha colapsada:**

```
- <texto sanitizado> (válido desde <data do primeiro>) [id=<u1>] [id=<u2>] [ep=<e1>] [ep=<e2>]
```

- `[id=…]`: todos os uuids **válidos** do grupo, ordem de aparição, sem duplicata;
- `[ep=…]`: **união** dos episódios válidos do grupo (`episodesOf` de cada membro), ordem de
  primeira aparição, sem duplicata;
- data: a do **primeiro** fato do grupo. Se ele não tem `valid_at`, não há parêntese — mesmo
  que outro membro tenha;
- texto: o sanitizado do primeiro fato.

**Custo.** `" [id=<uuid 36>]"` = **42 chars** (não 43: `espaço + "[id=" + 36 + "]"`). O ganho
líquido é positivo quando o texto repetido tem mais de 42 chars, o que vale para todo fato
medido (mínimo observado acima de 100). A conta **não** inclui `[ep=…]`, que é união e pode
acrescentar marcadores — é por isso que o custo real é medido na fixture, não estimado.

**O que o `seen` do turno grava:** **todos** os uuids válidos de **todos** os fatos dos
grupos injetados. É a condição para o colapso não virar perda: se só o primeiro fosse marcado,
o segundo voltaria no turno seguinte como linha separada.

**Ordem do pipeline (fechada — era a lacuna bloqueante):**

```
prepare(turnoId, query)
  beginTurn → runRecall → recebe result.facts (+ received = result.facts.length)
  → filtra seen (factKey) → dedupeByFactKey → slice(maxMemories)
  → devolve MemoryPrep { facts, received, recallMs }

applyJointBudget(prep.facts, chunks, joint)      // pode cortar (normalmente 0)

commit(prep, factsFinais)
  groupByText(factsFinais) → formatMemoryBlock → se bloco: marca seen de TODOS
  → InjectionResult { block, facts, lines, received, dropped, chars, recallMs }
```

O colapso acontece **em `commit`**, depois do orçamento — logo `lines` reflete o que foi de
fato injetado, e `seen` só marca o que entrou no bloco. `recallAndFormat` (caminho avulso)
chama `formatMemoryBlock` direto e portanto **também colapsa**, sem `seen` — o que é correto:
caminho avulso não tem turno.

**Testes:**

| teste | arquivo | caso | esperado |
|---|---|---|---|
| `group_by_text_same_text_same_group` | `tests/e8_s1.test.ts` | 2 fatos, mesmo texto | 1 grupo com 2 fatos |
| `group_by_text_different_case_not_grouped` | idem | `"Igual"` / `"igual"` | 2 grupos |
| `group_by_text_whitespace_normalized` | idem | `"a  b"` / `"a b"` | 1 grupo |
| `group_by_text_empty_input` | idem | `[]` | `[]` |
| `group_by_text_singleton` | idem | 1 fato | 1 grupo, `text` sanitizado |
| `group_by_text_preserves_first_seen_order` | idem | textos A, B, A | grupos `[A, B]` |
| `collapsed_line_has_all_ids` | idem | 2 fatos, mesmo texto, uuids distintos | 1 linha, 2 `[id=…]` |
| `collapsed_line_unions_episodes` | idem | episódios `[e1]` e `[e2]` | os dois `[ep=…]` |
| `collapsed_line_dedupes_shared_episode` | idem | ambos com `[e1]` | `[ep=e1]` **uma** vez |
| `collapsed_marks_both_uuids_seen` | idem | injeta 2× no mesmo turno | 2ª passada não reinjeta nenhum |
| `collapsed_date_from_first` | idem | primeiro sem `valid_at` | sem parêntese |
| `collapsed_text_is_sanitized` | idem | texto com `<`/`\n` | a linha mostra o sanitizado |
| `format_memory_block_signature_unchanged` | idem | `formatMemoryBlock([fact])` | compila com `Fact[]` (prova de compatibilidade) |
| `dedup_key_prefers_uuid` | idem (**migra**) | 2 fatos, mesmo texto, uuids diferentes | **1 linha**, 2 `[id=…]`, `result.facts === 2`, `result.lines === 1` |

**`dedup_key_prefers_uuid` migra em uma asserção só.** Hoje ele afirma
`block.match(/^- /gm)?.length === 2`. Com o colapso, a linha é 1 — **migra essa linha do
teste**. `result.facts` continua **2** (itens), porque a decisão 5 preservou o significado.
Assim o teste continua provando o que importa: os dois fatos **não** colapsaram em identidade,
e os dois ids estão no bloco.

**Aceite da story:**

- Par de texto idêntico produz **uma** linha com os dois `[id=…]`.
- Episódios dos dois aparecem, sem repetir o compartilhado.
- `groupByText` não agrupa textos que diferem em caixa ou pontuação.
- Os **dois** uuids ficam marcados no `seen` do turno (duas passadas).
- `formatMemoryBlock(facts: Fact[])` compila sem mudança de chamador.

---

### E9-S4 — Observabilidade do caminho até o bloco (P5)

**Entrega:** `src/inject/memory.ts` — `MemoryPrep` ganha `received`; `InjectionResult` ganha
`received`, `lines`, `dropped`; `logInjection` publica os quatro.

**Correção de premissa (registrada, porque a rev. 1 da RFC errou).** A rev. 1 afirmou que um
`recall` de 15 fatos injetando 5 seria indistinguível de um de 5. **Não acontece no caminho
normal:** `recallOpts` envia `limit: cfg.maxMemories` (`src/inject/memory.ts:184-189`), então o
servidor devolve no máximo o teto. Mas isso é **contingente ao servidor honrar `limit`** — não
é impossibilidade estrutural. Servidor antigo/bugado, ou `limit: 0` com semântica
inesperada, pode devolver mais, e aí o `slice` corta sem sinal. O campo `dropped` existe
exatamente para tornar esse caso visível.

**Contrato:**

```ts
export interface InjectionResult {
  block: string;
  /** Itens representados no bloco (após dedup). Pode ser > `lines`. */
  facts: number;
  /** Linhas do bloco (após colapso). */
  lines: number;
  /** Itens devolvidos pelo recall, antes do dedup. */
  received: number;
  /** `received - facts`. */
  dropped: number;
  chars: number;
  recallMs: number;
}

export interface MemoryPrep {
  facts: Fact[];
  /** Itens crus do recall (antes do filtro de `seen`). */
  received: number;
  recallMs: number;
}
```

Linha de log (ordem fixa):

```
inject recall_ms=812 received=5 facts=2 lines=1 dropped=3 injected_chars=640
```

**`facts` mantém o significado histórico** (itens injetados). `lines` é o campo novo. Isto é o
que permite o pin `tests/inject.test.ts:374`
(`/inject recall_ms=\d+ facts=2 injected_chars=\d+/`) **migrar com uma edição mínima**: o
regex precisa acomodar `received=…` **antes** de `facts` e `lines=…`/`dropped=…` **entre**
`facts` e `injected_chars`. O teste **quebra** com a linha nova e **está na matriz de
impacto** (a versão anterior da spec o omitia).

**O `truncated` do servidor sem `max_tokens`.** `logBudget` só loga quando
`result.truncated === true`, e o campo só existe quando `max_tokens` vai no body. Se
`memory_max_tokens` for `0`/ausente, não há sinal de corte do servidor — e o plugin não tem
como inventá-lo. **Não** adicionar: o contrato do A1 é que o envelope só vem com o teto
explícito. Registrar no docstring de `logBudget` que a ausência é esperada.

**Testes:**

| teste | arquivo | caso | esperado |
|---|---|---|---|
| `injection_logs_received_facts_lines_dropped` | `tests/inject.test.ts` | 5 recebidos, 3 já vistos, 2 injetados | `received=5 facts=2 lines=2 dropped=3` |
| `injection_dropped_zero` | `tests/inject.test.ts` | nada descartado | `dropped=0` |
| `injection_collapse_does_not_inflate_dropped` | `tests/inject.test.ts` | 2 fatos colapsados em 1 linha | `received=2 facts=2 lines=1 dropped=0` |
| `injection_facts_can_exceed_lines` | `tests/inject.test.ts` | colapso + dedup | `facts ≥ lines`, `dropped == received - facts` |
| `observability_log` | `tests/inject.test.ts:374` (**migra**) | 2 fatos distintos | regex novo com a ordem fixada |
| `apply_budget_returns_same_list_under_teto` | `tests/inject.test.ts` (**não** `tests/budget.test.ts`) | `applyBudget` com lista ≤ teto | devolve a mesma lista |

**`tests/budget.test.ts` não é o arquivo certo.** Ele importa de `../src/index/budget.ts`
(`computeBudget`/`applyOverrides`), um módulo **diferente** de `src/inject/budget.ts`
(`applyBudget`/`applyJointBudget`) — nomes de tipo colidem (`Budget` vs `IndexBudget`). O
teste de `applyBudget` já vive em `tests/inject.test.ts:145,257-272,411-415`. A versão anterior
da spec apontava o arquivo errado.

**Aceite da story:**

- A linha de log tem `received`, `facts`, `lines`, `dropped`.
- `dropped == received - facts` em todos os casos testados.
- Colapso **não** infla `dropped`; dedup **infla**.
- `facts` continua contando itens (pode exceder `lines`).
- Nenhuma mudança no bloco injetado.

---

### E9-S5 — Fechamento: documentação, pinos de tool list e E2E (P7 + guarda de P6)

**Entrega:** docs vivos coerentes com o v1.2.0 e o E2E de fechamento.

> **Nomeado "P7 + guarda de P6"**, não "P6+P7": P6 está **fechado** e a story só **impede**
> que alguém o reabra seguindo a rev. 1 da RFC. P6 não tem seção própria na RFC-003 (§1-§7 só
> cobrem P1-P5 e P7); a fonte é a tabela do Resumo e a linha de `ARCHITECTURE.md:255-258`.

**Documentação — lista fechada (verificada por `grep`, não de memória):**

| Arquivo | Linha | Hoje | Depois |
|---|---|---|---|
| `docs/ARCHITECTURE.md` | 64 | "7 tools (…)" | "8 tools (…, `memory_episode_facts`)" |
| `docs/ARCHITECTURE.md` | 105 | "`[ep=<uuid> +N]` do primeiro" | "todos os episódios" |
| `docs/ARCHITECTURE.md` | 303-307 | "Tools (7, desde o memtier v1.1.0)", lista de 7 | "Tools (8, desde o memtier v1.2.0)", lista de 8 |
| `docs/ARCHITECTURE.md` | **255-258** | não-dirigido | **NÃO MUDA** (ver decisão 6) |
| `docs/ARCHITECTURE.md` | 518-522 | `[ep=…]` é o **primeiro** (`+N` conta os demais) | todos os episódios na linha |
| `docs/ARCHITECTURE.md` | 527 | exemplo com `[ep=… +1]` | exemplo com dois `[ep=…]` |
| `docs/adr/006-push-vs-pull-mcp.md` | 31 | "7 tools" | "8 tools" |
| `docs/adr/006-push-vs-pull-mcp.md` | 71-74 | "O servidor publica **7** tools" | "**8** tools" + `memory_episode_facts` |
| `docs/adr/006-push-vs-pull-mcp.md` | 88-89 | "as **7 tools**" | "as **8 tools**" |
| `docs/PRD.md` | 120 (FR-603) | "7 tools" | "8 tools" + `memory_episode_facts` |
| `docs/PRD.md` | 124 | "(7 tools no total)" | "(8 tools no total)" |
| `src/README.md` | 137-140 | `InjectionResult { block, facts, chars, recallMs }` | incluir `lines`/`received`/`dropped` |
| `src/README.md` | 157 | "`[ep=<uuid> +N]`" | "todos os episódios" |
| `src/client.ts` | 259 | "o bloco usa só o primeiro (`[ep=… +N]`)" | "o bloco emite todos" |
| `src/inject/memory.ts` | 67 | docstring "`[ep=<uuid> +N]` do primeiro" | "todos os episódios" |
| `tests/e2e/test_e2e_mcp.test.ts` | 12, 126, 185 | "7 tools" (título e comentário) | "8 tools" |
| `tests/e2e/test_e2e_mcp.test.ts` | 189-202 | conjunto de 7 | conjunto de 8, incl. `memory_episode_facts` |
| `tests/e2e/test_e2e_e8_roundtrip.test.ts` | 9 | "(aceita `+N` …)" | "(todos os episódios)" |

**Escopo do critério "nenhum documento afirma 7 tools":** docs **vivos** (`docs/`,
`src/README.md`, comentários de `src/`, títulos/comentários de `tests/e2e/`). **Fora:**
`docs/rfc/001-e-003` e `specs/e8-*` (registros históricos — reescrevê-los falsificaria o
histórico) e o histórico append-only do `BACKLOG.md`. A exceção é declarada, não implícita.

**A linha 255-258 de `ARCHITECTURE.md` NÃO muda.** A rev. 1 da RFC-003 mandou acrescentar
"direção a confirmar (ver RFC-007 N1)". O v1.2.0 fechou N1: 0% de assimetria em pares sem
truncamento (702 e 155 pares, amostras independentes). A afirmação de não-dirigidade é
**verdadeira** e fica. Este é o item mais fácil de errar por seguir a RFC em vez da medição.

**E2E de fechamento** (`E2E=1`, harness `tests/e2e/test_e2e_e8_roundtrip.test.ts`):

1. `recall` real → bloco com `[id=…]` e **todos** os `[ep=…]` do fato; nenhum `+N`.
2. Cada `[ep=…]` do bloco resolve por `memory_episode_facts` (`total_facts > 0`) **e** por
   `memory_episodes` (`resolved` ≥ 1). Escopo: **os marcadores do bloco injetado no teste**,
   não "todo marcador de toda memória do grafo" — o bloco é a amostra, e o critério é sobre ele.
3. **Descobrir dinamicamente** um fato com ≥2 episódios: `recall` com `limit: 25`, primeiro
   fato com `episodes.length ≥ 2`. Não pinar uuid: o grafo de `alfa` muta (ingestão e
   supersessão), e um uuid fixo vira flake. Se nenhum fato multi-episódio aparecer na
   amostra, o teste é **skip** com mensagem explícita — não falha.
4. `system.transform` real cita as **seis** tools; a prova de parâmetro aceito é o E2E da S1
   (harness de MCP).
5. `tools/list` real devolve **8**, e o conjunto bate com o pin do item de docs.

**Testes:**

| teste | arquivo | caso | esperado |
|---|---|---|---|
| `e2e: all episodes of a fact are expandable` | `test_e2e_e8_roundtrip.test.ts` | fato multi-episódio descoberto | cada `[ep=…]` do bloco → `resolved` ≥ 1 e `total_facts` > 0 |
| `e2e_mcp_tools_exact_set` | `test_e2e_mcp.test.ts` (migra) | `tools/list` | 8 nomes, conjunto exato |

**Aceite da story:**

- A lista fechada acima está aplicada (verificável por `grep`).
- `ARCHITECTURE.md:255-258` continua afirmando não-dirigidade.
- `[ep=…]` descrito como "todos os episódios" nos docs vivos.
- E2E dos itens 1-3 e 5 verde com `E2E=1`; item 3 skipa sem fato multi-episódio.

---

## Critérios de aceite da epic

1. `bun run typecheck` limpo e `npm test` verde (baseline 694/665/29/0; contar delta).
2. Nenhum parâmetro citado na instrução é recusado pelo servidor — provado pelo E2E de escopo
   fechado da S1, e por asserção de texto para os quatro não-chamáveis.
3. `memory_episode_facts` e `memory_episodes` citadas; `até 5` explícito.
4. Custo da instrução `≤ 1000` chars nos dois modos.
5. Todo `[ep=…]` **do bloco injetado no E2E** resolve `memory_episodes` **e**
   `memory_episode_facts`.
6. O bloco não contém `+N`.
7. Texto idêntico produz **uma** linha com todos os `[id=…]` e a união dos `[ep=…]`.
8. O `seen` do turno marca **todos** os uuids de um grupo colapsado (teste de duas passadas).
9. Log publica `received`/`facts`/`lines`/`dropped`; `dropped == received - facts`.
10. Na lista fechada de docs vivos da S5, nenhum afirma "7 tools" nem "primeiro episódio";
    `ARCHITECTURE.md:255-258` mantém não-dirigidade.
11. Nenhuma mudança no memtier, nenhuma rota nova, nenhuma migração de dado.
12. Zero marcador `TODO(tracer-bullet):`.

## Matriz de impacto nos testes existentes (verificada por leitura do código)

| teste | arquivo:linha | efeito |
|---|---|---|
| `instruction_cost_ceiling` | `tests/e8_s2.test.ts:172` | **migra**: passa a medir os dois modos, assere `≤ 1000` |
| `instruction_three_paragraphs` | `tests/e8_s2.test.ts:181` | passa (3 parágrafos preservados) |
| `system_instruction_present` | `tests/e8_s2.test.ts:46` | **migra**: nome "5 tools" → 6; acrescenta `memory_episode_facts` |
| `system_instruction_no_code` | `tests/e8_s2.test.ts:92` | **migra**: acrescenta as 4 tools de memória |
| `system_instruction_mentions_uuids_plural` | `tests/e8_s2.test.ts:129` | passa (`/memory_episodes \(uuids/` casa o texto novo) |
| `system_instruction_no_write_tools` | `tests/e8_s2.test.ts` (regex `ingest`/`code_sync`) | passa (texto novo não cita escrita) |
| `fact_marker_plus_n` | `tests/e8_s1.test.ts:80` | **substituído** por `fact_marker_all_episodes` |
| `fact_marker_full_uuid` | `tests/e8_s1.test.ts:71` | passa (1 episódio → 1 marcador) |
| `malformed_uuid_warns_once` | `tests/e8_s1.test.ts:113` | passa; contagem continua por item |
| `fact_marker_hostile_episode` | `tests/e8_s1.test.ts:211` | passa (hostil em `[0]`); acrescentar caso em `[2]` |
| `dedup_key_prefers_uuid` | `tests/e8_s1.test.ts:233` | **migra**: `2 linhas` → `1 linha`; `facts === 2`, `lines === 1` |
| `dedup_key_falls_back_to_text` | `tests/e8_s1.test.ts:247` | passa (sem uuid, mesmo texto ⇒ 1 linha, 1 fato) |
| `dedup_same_uuid_one_line` | `tests/e8_s1.test.ts:260` | passa |
| `format_memory_block` (3 usos) | `tests/inject.test.ts:129,140,423` | passam (`formatMemoryBlock(Fact[])` inalterada) |
| `observability_log` | `tests/inject.test.ts:374` | **migra**: regex com `received`/`lines`/`dropped` (a versão anterior da spec omitia) |
| `applyBudget` (7 usos) | `tests/inject.test.ts:145,257,264,271,272,411,412,414,415` | passam |
| `applyJointBudget` (3 usos) | `tests/code_s2.test.ts:122,138,144` | passam |
| `e2e_mcp_tools_exact_set` | `tests/e2e/test_e2e_mcp.test.ts:189` | **migra**: 7 → 8 |
| `e2e: system.transform entra no prompt` | `test_e2e_system_instruction.test.ts:46` | passa; acrescentar asserção de `memory_episode_facts` |

## Riscos

| risco | mitigação |
|---|---|
| **Instrução voltar a anunciar parâmetro recusado** | E2E de escopo fechado (S1) com servidor real |
| **`+N` mantido "por compatibilidade"** | S2 remove do código; teste casa `/\+[0-9]/` negativamente |
| **Colapso virar dedup** (2º uuid nunca mais aparece) | `collapsed_marks_both_uuids_seen`, duas passadas |
| **Colapso mascarar cardinalidade**: dois fatos de mesmo texto têm arestas distintas; o modelo vê uma linha e pode expandir só um `[id=…]` | Aceito e **declarado**: a linha preserva os dois ids e `total_neighbors` por uuid é diferente ao expandir. A RFC-003 §9/2 deixa a alternativa (colapsar só sob pressão de orçamento) em aberto — esta spec escolhe colapsar sempre, e o risco fica registrado, não mitigado |
| **`facts` mudar de significado** e quebrar leitor de log | **Não muda**: `facts` continua itens; `lines` é o campo novo (decisão 5) |
| **`dropped` medir caminho que não existe** | `dropped == received - facts` cobre todos os motivos; o teste normal mede dedup e colapso, e o corte por orçamento só aparece se ocorrer |
| **Seguir a rev. 1 e "consertar" a doc de não-dirigidade** (que está correta) | decisão 6 + S5; 0% de assimetria é o oráculo |
| **E2E pinar uuid de fato multi-episódio** e flakar com a mutação do grafo | S5 item 3 descobre dinamicamente, com skip explícito |
| **Contar item malformado por marcador** e inflar o aviso | `malformed_episode_counts_one_item` + caso em índice 2 |
| **Instrução citar `memory_episode_facts` contra v1.1.0** | declarado na S1: servidor desatualizado; sem `tools/list` no boot |
| **`INSTRUCTION_MAX_CHARS` não é enforced em runtime** — estouro injeta texto maior sem aviso | Registrado: o teto é teste de CI, não corte de produção; cortar esconderia erro de redação |

## Por que sem tracer bullet

O protocolo do `BACKLOG.md` exige fatia vertical quando a entrega **atravessa camadas** cuja
integração ainda não foi provada. Aqui, a integração hook → plugin → HTTP → memtier está
provada desde a E2/E3c/E8: `system.transform` já entra no prompt (E8-S2) e o bloco já é
injetado (E2). Nenhuma camada externa nova é atravessada.

Há, porém, um contrato **interno** novo — `prepare` → `formatMemoryBlock` → `commit` com o
invariante de `seen` — que testes unitários isolados não provam. É por isso que a S3 exige o
teste de **duas passadas** (`collapsed_marks_both_uuids_seen`), que é a fatia mínima interna
desse contrato, sem a cerimônia de um tracer bullet de epic.

## Fora de escopo (registrado, não implementado)

- **Dedup de entidade/fato na origem.** A causa da duplicata de texto é a resolução de
  entidades do graphiti (RFC-007 §3): pontas distintas como `VEGA_x` e `VEGA_x_42`. Dedup por
  `(group_id, fact)` fundiria fatos de entidades diferentes — 2 de 2 grupos medidos em `alfa`
  têm pontas em conflito. É dívida upstream; o colapso de apresentação (S3) trata o sintoma.
- **Detecção de versão do servidor no boot.** Não se adiciona `tools/list` ao boot para
  filtrar a instrução.
- **`truncated` do servidor sem `max_tokens`.** O envelope A1 só vem com teto explícito.
- **Cursor de paginação como estado do plugin.** `next_cursor` é do modelo, não do plugin.
- **Truncamento da instrução em runtime.** `INSTRUCTION_MAX_CHARS` fica como asserção de teste.
