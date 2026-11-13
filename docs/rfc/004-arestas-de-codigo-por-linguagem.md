# RFC-004 — Resolução de arestas por linguagem: nenhuma das cinco linguagens navega por completo

**Status:** **aberto** — nenhuma spec derivada; E10 reservada. Bloqueado pelas decisões Q6, Q7, Q8 e pela nova Q9 (entrega de arestas entre lotes), que exige ADR antes da spec.
**Data:** 2026-11-06 · **Revisões:** 2 (premissas iniciais corrigidas) · **3 (2026-11-13)** — registra o estado da derivação; achados e medições da rev. 2 inalterados
**Autor:** verificação empírica (indexer `rust-ast-indexer` + resolução deste plugin, offline, sem escrita no memtier)
**Componentes afetados:** este plugin — `src/index/edges.ts` (`resolveModule`, `buildIndex`, `buildEdgeIndex`), `src/index/collector.ts`, `src/index/spool.ts`, `src/index/sync-spool.ts`, `src/config.ts`, `src/types.ts` (`CodeChunk`); `rust-ast-indexer` — `rust_indexer/src/adapters/python.rs`, `typescript.rs`, `java.rs`, `go.rs`, `rust.rs`, `rust_indexer/src/domain/resolve.rs`
**Relacionados:** [RFC-001](001-navegacao-e-integridade-do-grafo-de-codigo.md) (item 3, identidade no RAG) · [RFC-003](003-contrato-de-uso-das-tools-de-navegacao.md) (contrato de uso das tools) · [protocol.md do indexer](../../../rust-ast-indexer/rust_indexer/doc/protocol.md) · [ADR-012 do memtier](../../../graphiti-daemon/docs/adr/012-arestas-de-codigo.md) (contrato das arestas)

## Revisão 2 — o que mudou

A revisão 1 foi refeita com o caminho de produção do plugin, a config de chunking que o plugin realmente envia e medições reproduzíveis. Cinco premissas caíram:

| # | Premissa da revisão 1 | Achado da revisão 2 |
|---|---|---|
| 1 | A medição usou `buildSyncBody`, "a mesma função que roda em produção" | **Falso.** Produção usa `syncSpool` (`src/hooks/collect.ts:694` → `src/index/sync-spool.ts:121`). `buildSyncBody` só roda em testes E2E. As duas rotas compartilham `resolveEdgesWithIndex`, então os defeitos se aplicam — mas os índices de símbolo são construídos em lugares diferentes, e o P1 precisa mexer nos dois. |
| 2 | Os fixtures refletem o comportamento de produção | **Falso.** O plugin envia `symbol_boundary` + `max_lines: 0` por default (`src/config.ts:118-124`, encaminhado em `src/hooks/collect.ts:547`). Todos os fixtures da revisão 1 usaram o default do **indexer** (`Semantic`, 200/1). Metade das tabelas mede um modo que o plugin não usa. |
| 3 | Rust é a única linguagem cujo import o indexer não resolve | **Falso.** O indexer resolve Rust quando há raiz de crate no conjunto indexado (`main.rs`/`lib.rs`): `crate::util` → `util.rs`, `crate::util` em workspace → `crates/foo/src/util.rs`. O fixture `rs` da revisão 1 só não tinha `src/main.rs` nem `lib.rs`. (`self::c` também sai `resolved: true`, mas **para o arquivo errado** — §4.2.) |
| 4 | O resolvedor Rust do plugin está correto | **Falso.** `resolveModule` fixa `src/` para `crate::` (`edges.ts:71-72`) e usa `dirname(src)` para `self`/`super` — quebra em crate-root na raiz do repo, em `crates/*/src` e em módulo aninhado. |
| 5 | O P1 (`symbol_ids`) é o conserto de maior alcance e menor custo, e pode ser aplicado como está | **Parcialmente falso.** Sob `symbol_boundary` (produção) o ganho é **0** — o indexer emite zero chunks multi-símbolo. Sob `semantic` o ganho é real (+48 a +50 arestas com o mapeamento correto), mas a implementação literal do P1 (**índice plano de aliases**) produz **60 a 63 arestas por lote com endpoint inexistente** → 422 → o fallback de `src/client.ts:751-760` descarta **todas** as arestas do lote. |

O Defeito C continua sendo o maior ofensor real, e o conserto do C também não é exclusivo de Python.

## Resumo

O grafo é indexado em cinco linguagens, mas **nenhuma delas navega por completo**. Contudo, o comportamento depende crucialmente da estratégia de chunking, e a revisão 1 mediu a estratégia que o plugin **não** usa.

Chamadas resolvidas nos fixtures mínimos (arestas que chegam ao `sync`, por fixture):

| Linguagem | Fixtures | `semantic` (default do indexer) | `symbol_boundary` (default do plugin) |
|---|---|---|---|
| Go | `go`, `go2`, `go3` | 2/2, 1/1, 2/2 | 2/2, 1/1, 2/2 |
| Rust | `rs`, `rs2` | 2/2, **0/2** | 2/2, **2/2** |
| Python | `py`, `py2`, `py3`, `py4` | 2/2, 1/1, **0/4**, 2/3 | 2/2, 1/1, **2/4**, 2/3 |
| TypeScript | `ts`, `ts2`, `ts3` | **0/2**, **0/2**, 2/3 | **2/2**, **2/2**, 3/3 |
| Java | `java`, `java2`, `java3` | **0/2**, **0/2**, **0/1** | **2/2**, **2/2**, **1/1** |

Imports resolvidos (o eixo quebrado em todas as linguagens, sob qualquer chunking):

| Linguagem | Indexer entrega `resolved`+`to_file` | Arestas de import no grafo (hoje) |
|---|---|---|
| Python | sim | 0 |
| TypeScript | sim | 0 |
| Go | sim | 0 |
| Java | não | 0 |
| Rust (com raiz de crate) | sim | 0 (o plugin erra o caminho) |
| Rust (sem raiz de crate) | não | 1 (o plugin reconstrói) |

São cinco defeitos independentes, com causas distintas e em repositórios distintos:

| # | Defeito | Linguagens | Onde está a causa | Severidade | Custo |
|---|---|---|---|---|---|
| A | O plugin ignora `to_file` que o indexer já resolveu; `resolveModule` só entende `::` | todas | `src/index/edges.ts:21-25,61-66,207-226` | alta | baixo (~10 linhas) |
| B | O plugin indexa `symbol_id` e ignora `symbol_ids` | Python/TS/Java/Rust **só sob `semantic`** | `src/index/edges.ts:160-170` e `src/index/spool.ts:166-167` | **média** (latente na config padrão) | baixo no código, **médio no desenho** (ver §2.4) |
| C | `caller_symbol_id` recebe variável/inicializador em vez do símbolo envolvente | Python (grave), TS, Java, Go, Rust (leve) | `python.rs:43,252-260`; `typescript.rs:48,285-293`; `java.rs:46,264-272`; `go.rs:43-60,216-224`; `rust.rs:46-47,191-199` | alta | médio (exige reindexação) |
| D | O resolvedor Rust do plugin não descobre raiz de crate e erra `self`/`super` | Rust | `src/index/edges.ts:71-80` | média | baixo/médio |
| E | Homônimos desambiguados (`handler@4`) nunca são alvo de callee | Python/TS/Java/Rust sob `symbol_boundary` | `src/index/edges.ts:173-176,244-247` | média | médio |

**Nenhum dos cinco é bug do memtier.** O servidor grava e navega exatamente as arestas que recebe, e responde 422 quando o emissor manda alvo inexistente — como o ADR-012 D3 manda. A perda acontece antes, na coleta.

## Estado da derivação — 2026-11-13 (rev. 3)

**Nenhuma spec foi derivada ainda.** O número de epic **E10** está livre e
reservado para esta RFC. Não existe arquivo `specs/e10-*` no repositório.

A derivação foi avaliada e concluída em **duas specs**, porque P2 mora em outro
repositório e exige reindexação:

| Spec | Repositório | Conteúdo | Reindexação |
|---|---|---|---|
| **A** | este plugin | P3, P4, P1 (alias→dono), P5, heurístico Java e a entrega de arestas entre lotes | não |
| **B** | `rust-ast-indexer` | P2 (`caller_symbol_id` nos 5 adaptadores) | sim + bump de `chunking_fingerprint` |

Três correções que a spec precisa fazer sobre o texto desta RFC, medidas em
2026-11-06:

1. **P3 vale +46 arestas, não +49.** São 49 *eventos* resolvidos, mas 46 pares
   `from→to` únicos. A §8 manda contar arestas únicas após dedup.
2. **A regra de validação do P3 não pode ser "último segmento de `to_module`".**
   Ela rejeita Go (`example.com/m/b` → `b/lib.go`) e Python
   (`from pkg.core import compute` → `pkg/core.py`). A regra por **conjunto de
   segmentos** aceita 48 de 49 no corpus.
3. **`to_file` não está no contrato publicado** — zero ocorrências em
   `protocol.md` e em `indexer_spec.md`. A spec precisa pinar a versão do
   indexer (`860a8a0`) e publicar o campo.

Há ainda **um defeito maior que os cinco desta RFC**, medido fora dela: o
`sync-spool` não ordena os lotes por dependência, então uma aresta cujo alvo cai
em lote posterior produz `EdgeTargetNotFound` → 422 → o fallback descarta todas
as arestas do lote. Num full inicial de repo grande, ~97% das arestas somem
(batch 100: 4.899 de 204.052 sobrevivem). Ele é **anterior** a P3 na ordem.

### O que trava a escrita da spec

- **Q6** — `symbol_boundary` é invariante do plugin? Se sim, P1 vira
  documentação; se não, P1 é código.
- **Q7** — corrigir o falso positivo de `resolve_rust` no indexer, ou validar
  `to_file` no plugin?
- **Q8** — homônimos `name@N` como alvo de callee: qual política de preferência?
- **Q9 (nova)** — como entregar aresta entre lotes: ordem topológica (falha em
  ciclo), passe final só de arestas com os arquivos reenviados, ou dois passes
  (chunks depois arestas). **Precisa de ADR antes da spec.**

Falta também commit das fixtures: a reprodutibilidade hoje depende de
`/tmp/kilo`, que é efêmero.

## 0. Escopo e método

Medições em **2026-11-06**, offline, contra:

- `rust-ast-indexer` (`860a8a0`), binário `rust_indexer/target/release/rust_indexer`, protocolo `1.0.0`;
- este plugin (`f49315b`);
- repositório de referência `014-zec-laya-trading-bot`.

Sem chamada ao memtier. Sem escrita. Sem `code_sync`.

### 0.1 Caminho de produção (corrige a revisão 1)

```
collect.ts:547  chunking: rt.cfg.chunking      ← symbol_boundary, max_lines 0
collect.ts:694  syncSpool(spool, client, ...)
sync-spool.ts:121  buildEdgeIndex(spool.files())          ← índice global do lote
sync-spool.ts:192  resolveEdgesWithIndex(imports, calls, index)
collector.ts:329  resolveEdges(imports, calls, files)     ← só testes E2E
```

As duas rotas chamam `resolveEdgesWithIndex` (`edges.ts:191-258`), então os defeitos A/B/C/E valem nas duas. A diferença está na origem do índice de símbolos: `edges.ts:160-170` (chamado em `edges.ts:187` por `resolveEdges`, que `collector.ts:329` usa) lê `CodeFile[]`; `spool.ts:166-167` registra **apenas** `symbol_id`. Um P1 que só mexa em `collector.ts` conserta os testes E2E e deixa produção intacta.

### 0.2 Estratégia de chunking

O plugin envia `symbol_boundary` por default. O default do indexer é `Semantic` com `max_lines: 200` (`rust_indexer/src/application/chunking/strategy.rs:46-56`). Os fixtures da revisão 1 rodaram sem `options.chunking` e, portanto, caíram no `Semantic`.

O indexer, em `symbol_boundary`, descarta da fronteira de chunk todo símbolo cujo `kind` não esteja em `is_chunk_boundary_symbol` (`rust_indexer/src/application/indexer.rs:468-480`): `function`, `struct`, `enum`, `trait`, `impl`, `class`, `method`, `constructor`, `mod`. Ficam de fora `variable`, `var`, `const`, `static`, `field` e `use`. Como `assignment` mapeia para `variable` (`python.rs:43`), a variável do Defeito C **nunca** vira chunk — nem nó do grafo. É por isso que o C é o defeito dominante na config real, e o B não.

### 0.3 Corpora de referência

A revisão 1 usou um snapshot (`zec_filtered.jsonl`) de um full de 5.730 arquivos, restrito aos 27 arquivos Python do projeto. Esse snapshot **está desatualizado**: o hash registrado em `file_listed` para `tests/test_probes_docs.py` é `b42ae2f7…` (7.155 bytes); o checkout atual tem `31e5da6f…` (25.538 bytes). Por isso o snapshot tem 1.154 `call_edge` e a reindexação de hoje tem 1.257.

Três corpora foram usados, todos com os mesmos 27 arquivos do projeto (sem `.venv`):

| Corpus | Como foi gerado | Chunking | `call_edge` | Arestas de chamada |
|---|---|---|---|---|
| A | snapshot congelado (`zec_filtered.jsonl`) | `semantic` 200/1 | 1.154 | 94 |
| B | reindexação do checkout atual | `semantic` 0/0 | 1.257 | 96 |
| C | reindexação do checkout atual | `symbol_boundary` 0/0 (produção) | 1.257 | 159 |

Cada tabela abaixo declara de qual corpus fala.

### 0.4 Como as contagens do plugin foram obtidas

`buildSyncBody(events, …)` real, alimentado com os eventos JSONL reais de cada fixture e de cada corpus. Para o P1 e para a simulação do C, um simulador reimplementa a mesma ordem de deduplicação e o mesmo `lastSegment` de `edges.ts:173-176`, e checa cada endpoint contra o conjunto de identidades que o servidor aceita (`{file}:{symbol_id}`, ver §2.4).

## 1. Defeito A — import nunca resolve fora de Rust (com `to_file` pronto sendo descartado)

### Observação

`resolveModule` rejeita qualquer módulo que não contenha `::`:

```ts
// src/index/edges.ts:61-66
export function resolveModule(src: string, module: string, known: Set<string>): string | null {
  if (!module || !module.includes("::")) return null;   // ← linha 66
```

O comentário em `edges.ts:58-59` confirma: *"Só Rust no MVP."*

`ImportEdge` (`edges.ts:21-25`) declara apenas `from_file`, `to_module` e `imported_symbol`. `resolved` e `to_file` chegam no evento e são descartados pelo tipo antes de qualquer decisão.

### O que o indexer emite em `to_module` e em `to_file`

Medido, evento `import_edge` real por linguagem (uma fixture por linha):

| Linguagem | Fixture | `to_module` emitido | `resolved` | `to_file` |
|---|---|---|---|---|
| Rust | `rs` (sem raiz de crate) | `"crate::mod"` | `false` | `null` |
| Rust | `rustroot` (com `main.rs`) | `"crate::util"` | **`true`** | `util.rs` |
| Rust | `ws` (workspace) | `"crate::util"` | **`true`** | `crates/foo/src/util.rs` |
| Python | `py` | `"import pkg.mod"` | `true` | `pkg/mod.py` |
| Python | `py2` | `"from pkg.core import compute"` | `true` | `pkg/core.py` |
| TypeScript | `ts` / `ts2` | `"./mod"` / `"./lib"` | `true` | `mod.ts` / `lib.ts` |
| Go | `go2` | `"example.com/m/b"` | `true` | `b/lib.go` |
| Java | `java3` | `"app"` | **`false`** | `null` |

Python emite o **texto cru do enunciado**, com a palavra `import`. Nem um resolvedor de caminho simples bastaria: exigiria parsing da linha. É por isso que o P3 (honrar `to_file`) é o conserto barato — não é escrever um parser por linguagem.

### Correção da revisão 1: o indexer também resolve Rust

A revisão 1 concluiu que "o indexer NÃO resolve Rust" a partir de um fixture sem `src/main.rs`/`src/lib.rs`. Com raiz de crate presente, `resolve_rust` (`rust_indexer/src/domain/resolve.rs:169-243`) descobre a raiz por `rust_crate_roots` (`:148-165`, qualquer diretório que contenha `lib.rs` ou `main.rs`) e resolve. Reproduzido:

- `crate::util` com `src/main.rs` → `util.rs` (raiz do repo);
- `crate::util` em `crates/foo/src/lib.rs` → `crates/foo/src/util.rs`;
- `self::c` em `src/a/b.rs` → `resolved: true`, mas para o arquivo errado (§4.2).

### Correção da revisão 1: 73 são 49

No corpus A, o indexer emitiu **116** `import_edge`, dos quais **73** com `resolved: true` e `to_file` preenchido. Mas **24 dos 73** apontam para `.venv/lib/python3.12/site-packages/...` — fora do conjunto de arquivos do job. Com o guard `known.has` que o P3 deve manter, o ganho real é **49**, não 73.

### Consequência

Importações entre arquivos de projeto nunca viram aresta, exceto Rust com layout `src/` e `crate::`. Isso remove o caminho de navegação mais barato que um agente usa: "quem importa este arquivo". O `FullFile` sintético (`collector.ts:254-280`) existe para ancorar essas arestas e não recebe nenhuma fora de Rust.

### O que trava

- Navegação estrutural por dependência de módulo inexiste em Python, Go, TS e Java.
- Rust fora do layout `src/` (crate na raiz, workspaces `crates/*`) também fica sem import.
- O tipo `ImportEdge` descarta a informação antes de qualquer decisão.

## 2. Defeito B — o índice de símbolos ignora `symbol_ids`

### 2.1 Observação: código confirmado

```ts
// src/index/edges.ts:160-170
function buildIndex(files: CodeFile[]): SymbolIndex {
  return buildEdgeIndex(
    files.map((f) => ({
      filePath: f.file_path,
      symbols: f.chunks
        .filter((c) => c.chunk_kind === "Symbol" && c.symbol_id)
        .map((c) => c.symbol_id as string),   // ← só symbol_id
      hasFileChunk: f.chunks.some((c) => c.chunk_kind !== "Symbol"),
    })),
  );
}
```

No caminho de produção o mesmo recorte acontece antes, no spool: `src/index/spool.ts:166-167` grava `symbol_id` e nada mais. `symbol_ids` não existe em `CodeChunk` (`src/types.ts:134-142`) e não aparece em `src/` (`grep -rn symbol_ids src/` → zero).

### 2.2 O que o indexer emite: depende da estratégia

`symbol_ids` existe de propósito (`protocol.md:129-134`): quando um chunk agrupa símbolos, `symbol_id` traz o primeiro e `symbol_ids` traz todos.

| Estratégia | Chunks multi-símbolo (27 arquivos) | Exemplo |
|---|---|---|
| `semantic` 200/1 (corpus A) | 24 | `Scorer` + `['Scorer','summary','select']` |
| `semantic` 0/0 (corpus B) | 24 | idem |
| `symbol_boundary` (corpus C) | **0** | cada símbolo em chunk próprio |

Padrão por linguagem, **sob `semantic`**:

| Caso | Chunk (`symbol_id`) | `symbol_ids` | Visível ao plugin |
|---|---|---|---|
| Python função solta | `helper` | `['helper']` | `helper` ✓ |
| Python classe | `Scorer` | `['Scorer','summary','select']` | só `Scorer` |
| Rust função solta | `helper` | `['helper']` | `helper` ✓ |
| Rust `impl` | `Service` | `['Service','unknown','alpha','beta']` | só `Service` |
| TS `export function` | `alpha` | `['alpha','beta']` | só `alpha` |
| TS função sem `export` | `beta` | `['beta']` | `beta` ✓ |
| Java classe | `Service` | `['Service','alpha','beta']` | só `Service` |
| Go método | `Alpha` | `['Alpha']` | `Alpha` ✓ |

Sob `symbol_boundary` o padrão é outro: **um chunk por símbolo em todas as linguagens**, e `symbol_ids` é sempre `[symbol_id]`. Não há "exceção Go" na config de produção — a revisão 1 comparou a exceção do `semantic` com o default do plugin.

### 2.3 Consequência medida, por estratégia

| Corpus | Chamadas | Arestas (hoje) | Com `symbol_ids` (índice plano) | Endpoints inválidos entre as ganhas |
|---|---|---|---|---|
| A `semantic` 200 | 1.154 | 94 | 154 (+60) | **60 de 60** |
| B `semantic` 0 | 1.257 | 96 | 159 (+63) | **63 de 63** |
| C `symbol_boundary` | 1.257 | 159 | 159 (+0) | — |

O defeito é real e o conserto literal ganha arestas — mas **todas** as arestas ganhas apontam para um nó que o servidor não tem.

### 2.4 Por que o P1 literal causa 422 (achado novo)

O servidor deriva a identidade de um nó **somente** de `{file}:{chunk.symbol_id}`:

```python
# graphiti-daemon/src/memtier/code.py:223-230
def identity_key(chunk_kind, symbol_id, file_path):
    if chunk_kind == "Symbol":
        return f"{file_path}:{symbol_id}"
    return f"{file_path}:{chunk_kind}"

# graphiti-daemon/src/memtier/code.py:264-271
def edge_endpoint_key(file_path, symbol_id):
    if symbol_id is not None:
        return identity_key("Symbol", symbol_id, file_path)
    return identity_key("FullFile", None, file_path)
```

`known_all` é montado só com `c.symbol_id` (`main.py:2009-2024`). Endpoint fora dele e ausente do grafo → `EdgeTargetNotFound` → 422 (`main.py:2037-2040`). E `symbol_ids` **não** entra no body: `CodeChunkBody` (`main.py:781-791`) não declara o campo e o Pydantic usa `extra="ignore"` — verificado: `hasattr(chunk, "symbol_ids") == False`.

No plugin, o 422 do lote dispara o fallback de `src/client.ts:751-760`, que reenvia o lote **sem nenhuma aresta**:

```ts
if (!(err instanceof MemtierHttpError) || err.status !== 422 || edges.length === 0) throw err;
res = await this.sendJson<SyncResult>("POST", "/v1/code/sync", { ...body, edges: [] }, ...);
```

Ou seja: um P1 implementado como "aceitar alias como endpoint" trocaria 0 arestas por **0 arestas e um 422 por lote**. Não é regressão hipotética: 60/60 e 63/63 das arestas ganhas no corpus são inválidas.

Há um segundo gatilho de 422, independente do P1: **alvo fora do request**. `known_all` cobre só os arquivos do lote, e o servidor aceita um alvo ausente do request apenas se o nó já existir no grafo (`ingest_edges` em `code.py:441-464`, chamado em `main.py:2030-2040`); se não existir, 422. O plugin manda lotes de 100 arquivos (`sync-spool.ts:77`) e resolve chamadas contra o índice global do job, então uma chamada para um arquivo recém-criado que caia num lote posterior derruba o lote atual. Não foi medido no corpus (27 arquivos = 1 lote), mas é uma consequência direta de aumentar o número de arestas em P1/P2/P3: quanto mais arestas, mais alvos entre lotes.

### 2.5 Os dois consertos possíveis (o RFC precisa decidir)

1. **Alias → chunk dono (recomendado para o conserto mínimo).** Expandir o índice para resolver *nomes* de alias, mas emitir a aresta com o `symbol_id` do chunk que contém o alias. Medido: A 142 (+48), B 146 (+50), C 159 (+0); **0 endpoints inválidos** nos três. Custo: um mapa `(file, alias) → symbol_id do chunk`. Requer que o `symbol_id` do container já esteja no índice — por isso a opção 1 não substitui o P2.
2. **Chunks sintéticos por membro.** Emitir um `Symbol` por membro, com o mesmo `text`. A validação de forma aceita (`CodeSyncBody` construído com dois chunks de mesmo span e ids distintos), e a identidade `{file}:{symbol}` gera uuids distintos. Não foi validado o caminho de escrita completo (embedding + reconciliação + poda). Dá navegação por método de verdade, ao custo de duplicar texto/embedding por membro.

A opção 1 torna "quem chama `alpha`" em "quem chama o chunk que contém `alpha`". A opção 2 preserva o método como nó. A revisão 1 (Q5) não registrava esse trade-off.

### O que trava

- Métodos de classe não existem como nós navegáveis **quando o usuário usa `semantic`**, que é o default do indexer mas não o do plugin.
- A ferramenta fica inútil para OO nessa configuração.

## 3. Defeito C — `caller_symbol_id` é a variável/inicializador, não o símbolo envolvente

### Observação

Cada adaptador sobe pelos ancestrais e para no **primeiro** nó cujo `kind` mapeia em `node_type`. O problema é que vários desses `kind` são "não-símbolo" no sentido do grafo.

Python (`python.rs:37-47`, laço `:252-260`): `assignment` → `variable`. Como o `assignment` está sempre mais perto da chamada que a `function_definition`, o laço **sempre** para na variável de destino.

O mesmo padrão existe nas outras linguagens, em graus diferentes:

| Linguagem | Mapeamento que captura a chamada | Fixture | `caller_symbol_id` emitido | Esperado |
|---|---|---|---|---|
| Python | `assignment` → `variable` (`python.rs:43`) | `assign/a.py` | `frame`, `count` | `make` |
| Python | `assignment` com alvo não-`Name` | corpus A | `frame["high"]` (36), `a, b = ...` (11), `self.risk` (8) | função envolvente |
| TypeScript | `lexical/variable_declaration` → `variable` (`typescript.rs:48`) | `tsvarlib/a.ts` | `x`, `y`, `z` | `run` |
| TypeScript | idem | `assign/b.ts` | `n` | `make` |
| Java | `field_declaration` → `field` (`java.rs:46`) | `javafield/C.java` | `FIELD` | `C`/`run` |
| Go | `var/const_declaration` (`go.rs:43-44`; nome literal `"variable"` em `:52-60`) | `goshort/a.go` | `variable` | `run` |
| Rust | `static_item` → `static` (`rust.rs:47`) | `rustconst/src/lib.rs` | `X` | `run` |

Portanto a afirmação da revisão 1 ("exclusivo de Python") está errada. O que é exclusivo de Python é a **gravidade**: `assignment` simples é ubíquo em Python, e o alvo pode não ser um identificador (`frame["high"]`, `self.risk`, `a, b = ...`) — 55 das 659 chamadas rejeitadas.

### Prova (fixture mínimo, saída real do indexer)

```python
import pandas as pd

def make():
    frame = pd.DataFrame()   # caller_symbol_id = "frame"
    count = len(frame)       # caller_symbol_id = "count"
    return count
```

```json
{"caller_symbol_id": "frame", "callee_name": "pd.DataFrame"}
{"caller_symbol_id": "count", "callee_name": "len"}
```

Chamada em escopo de módulo: Python emite `caller_symbol_id: null` (honesto). TypeScript emite o nome do inicializador (`const top = helper()` → `top`), o que responde à Q4 da revisão 1: não há um comportamento único.

### Contagens reproduzíveis (correção dos números da revisão 1)

Não reproduzi **644 / 522 / 122 / 394 / 60 / 334**. Os buckets reproduzíveis, corpus A contra o índice completo, são:

| Métrica | Revisão 1 | Revisão 2 (reproduzível) |
|---|---|---|
| `call_edge` emitidos | 1.154 | 1.154 |
| Arestas de chamada no grafo (únicas) | 94 | 94 |
| Chamadas com caller e callee válidos | 116 | 107 |
| Descartados por `caller_symbol_id` inválido | 644 | **659** |
| — símbolo de container (Defeito B) | 122 | **116** |
| — nome definido no arquivo (variável/parâmetro/import) | 522 | **479** |
| — alvo subscript (`frame["high"]`) | — | **36** |
| — desempacotamento de tupla (`a, b = ...`) | — | **11** |
| — acesso a atributo (`self.risk`) | — | **8** |
| — `null` | — | **9** |
| Descartados por `callee` ausente | 394 | **388** |
| — símbolo colapsado (Defeito B) | 60 | **55** |
| — externo legítimo (`len`, `raises`, `approx`, `range`) | 334 | **333** |

Diferenças prováveis: a revisão 1 não separou o alvo subscript e usou um escopo de índice diferente (as contagens dela batem com o índice full de 5.730 arquivos em `callee`, não com o do job). O RFC deve citar o escopo do índice em cada tabela.

### Impacto estimado do conserto

Simulação do fix (fallback para a função/`class` envolvente via AST, para cada chamada cujo caller não seja um nó do arquivo):

| Corpus | Arestas hoje | Arestas com fix C | Chamadas com caller corrigido |
|---|---|---|---|
| B `semantic` 0 | 96 | **263** | 509 |
| C `symbol_boundary` | 159 | **366** | 548 |

São **estimativas**: o fix real precisa ser feito no indexer (pré-requisito: pular `variable`/`field`/`var`/`const`/`static` no laço de ancestral), não no AST do consumidor. Mas a ordem de grandeza mostra que o C continua sendo o maior ganho isolado, acima do B.

### Efeito colateral não registrado: arestas com origem errada

Quando o caller *é* válido, ele ainda pode ser o símbolo errado. Sob `symbol_boundary`, homônimos desambiguados (`summary`, `summary@40`) e resolução por primeiro definidor fazem 4 chamadas apontarem para o `summary` errado (corpus C), incluindo uma aresta auto-referente `summary → summary` em `zecbot/compare.py`. No corpus A (semântico) são 16 chamadas com origem errada, por chunks que engolem funções vizinhas. O conserto do C deve incluir o caso "caller válido mas não envolvente".

## 4. Defeitos adicionais (não registrados na revisão 1)

### 4.1 D — o resolvedor Rust do plugin erra fora do layout `src/`

`resolveModule` (`edges.ts:61-87`) assume:

```ts
if (head === "crate")      base = joinPath("src", ...parts.slice(1));
else if (head === "self")  base = joinPath(dirname(src), ...parts.slice(1));
else if (head === "super") base = joinPath(dirname(src), "..", ...parts.slice(1));
```

Medido:

| Fixture | Indexer | Plugin |
|---|---|---|
| `rs` (`src/cli.rs`, `crate::mod`) | `false`/`null` | **1 aresta** (único acerto) |
| `rustroot` (`main.rs` na raiz, `crate::util`) | `true`/`util.rs` | **0** (fixa `src/`) |
| `ws` (`crates/foo/src/lib.rs`, `crate::util`) | `true`/`crates/foo/src/util.rs` | **0** (fixa `src/`) |
| `rsself` (`src/a/b.rs`, `self::c`) | `true`/`src/a.rs` (**errado**) | **0** (`dirname` → `src/a/c.rs`) |
| `rssuper` (`super::top`) | `false`/`null` | **0** |

O `resolveModule` existe para cobrir a linguagem que o indexer **às vezes** não resolve — não "a única". Depois do P3 ele deve virar fallback validado, não o caminho principal.

### 4.2 O resolvedor Rust do indexer tem falso positivo

`resolve_rust` encurta o caminho até casar um arquivo (`resolve.rs:227-240`). Em `src/a/b.rs`, `use self::c::helper` com `src/a/b/c.rs` presente casa antes `src/a/b` → `src/a.rs`, e para. Medido:

```
use self::c::helper;      → resolved=true, to_file=src/a.rs     (errado)
use self::missing::nope;  → resolved=true, to_file=src/a.rs     (errado)
```

Isso importa para o P3: honrar `to_file` sem validação propaga um alvo falso. O guard proposto (arquivo em `known`) **não** basta — o arquivo existe, mas é o errado. Alternativas: (a) corrigir o encurtamento no indexer para parar antes do diretório do módulo; (b) no plugin, só aceitar `to_file` quando o último segmento de `to_module` casar o caminho; (c) aceitar o erro e documentá-lo.

### 4.3 E — homônimos desambiguados nunca são alvo

Sob `symbol_boundary`, homônimos viram chunks distintos com id desambiguado: `handler`, `handler@4`; `handle`, `handle@3`. O plugin resolve o callee por `lastSegment` (`edges.ts:173-176,244-247`) e pega o **primeiro** definidor (`buildEdgeIndex`, `edges.ts:140-143`). Uma chamada `self.handler()` casa `handler` (módulo) e não `handler@4` (método). Medido: `pyhom2` → o plugin emite `use → handler`, alvo errado; no corpus C, 4 chamadas com origem/alvo trocados.

A revisão 1 tratava "Go é exceção por acidente" e não via que `symbol_boundary` troca o Defeito B por um novo problema de ambiguidade de callee.

## 5. Distribuição dos defeitos por linguagem

| Linguagem | A (import) | B (container) | C (caller) | Navegável hoje (`symbol_boundary`) |
|---|---|---|---|---|
| Go | ✗ (indexer resolve, plugin descarta) | — (n/a) | ✗ leve (`var`/`const`) | chamadas sim, imports não |
| Rust | ✗ fora de `src/`; ✓ em `src/` | — (n/a) | ✗ leve (`static`) | chamadas e import `src/`; D/E mordem |
| Python | ✗ (indexer resolve, plugin descarta) | — (n/a) | ✗ grave (`assignment`, subscript) | chamadas parciais; imports não |
| TypeScript | ✗ (idem) | — (n/a) | ✗ (`const`/`let`/`var`) | chamadas parciais; imports não |
| Java | ✗ (indexer não resolve) | — (n/a) | ✗ (`field` inicializador) | chamadas sim; imports não |

Sob `semantic`, B entra no lugar de "—" para Python/TS/Java/Rust `impl`.

## 6. Propostas

Ordenadas por ganho real ÷ custo, considerando a config de produção.

### P3 — A: honrar `to_file` do indexer (fazer primeiro)

1. Declarar `resolved?: boolean` e `to_file?: string` em `ImportEdge` (`edges.ts:21-25`).
2. Em `resolveEdgesWithIndex` (`edges.ts:207-226`), quando `p.resolved === true && p.to_file` e o arquivo estiver em `known`, usar `p.to_file` direto.
3. Só cair em `resolveModule` quando o indexer não resolveu.
4. Considerar o falso positivo de §4.2 (validar o último segmento de `to_module` contra o caminho, ou corrigir o indexer).

- Resource: `src/index/edges.ts:21-25`, `:207-226`.
- Efeito: **+49 imports** no corpus A (não 73 — 24 apontam para `.venv`). Destrava Python, TS, Go e Rust com raiz de crate. Java permanece pendente.
- Risco: baixo. O guard `known.has` mantém o descarte de externos. Vale medir o efeito no 422 entre lotes (§2.4) num repo com mais de 100 arquivos.
- Teste: fixture por linguagem afirmando a aresta; fixture `.venv` afirmando o descarte; fixture `rsself` afirmando que `to_file` errado é barrado (se a opção (b) for adotada).

### P2 — C: corrigir `caller_symbol_id` nos adaptadores

Antes de escolher a opção, verificar quem mais consome `node_type`: ele é usado em `walk_tree` (extração de símbolos, ex.: `python.rs:124`) e no laço de caller (ex.: `python.rs:256`). Como `is_chunk_boundary_symbol` já descarta `variable`/`var`/`const`/`static`/`field` na fronteira de chunk, remover o mapeamento (Opção 2) não muda o conjunto de chunks — mas muda listas de símbolos e escopo, que outros consumidores podem ler.

- **Opção 1 (recomendada):** manter o mapeamento e pular esses `kind` no laço de caller, em **todos** os adaptadores.
- **Opção 2:** remover o mapeamento. Mais invasivo, sem ganho de chunk.
- Incluir no escopo: alvo de assignment não-`Name` (subscript/attribute) e o caso "caller válido mas não envolvente".
- Resource: `python.rs:252-260` (+ `:43`), `typescript.rs:285-293` (+ `:48`), `java.rs:264-272` (+ `:46`), `go.rs:216-224` (+ `:43-60`), `rust.rs:191-199` (+ `:46-47`).
- Efeito: estimado 96 → 263 (semantic) e 159 → 366 (`symbol_boundary`) no corpus de 27 arquivos, com reindexação.
- Risco: médio. Mexe no indexer; exige reindexação total e bump de fingerprint de chunking.

### P1 — B: indexar `symbol_ids` com mapeamento para o nó dono (reescrito)

Não aplicar o P1 da revisão 1. A versão segura:

1. `CodeChunk` ganha `symbol_ids?: string[]` (`src/types.ts:134-142`); `toChunk` preserva o campo (`collector.ts:127-140`).
2. `spool.ts:166-167` também registra `symbol_ids`.
3. `buildEdgeIndex` recebe, por arquivo, `symbols` (nós válidos = `symbol_id`) **e** um mapa `alias → symbol_id do chunk`. `buildIndex` (`edges.ts:160-170`) e o caminho de spool (`sync-spool.ts:121-132`) usam o mesmo mapa.
4. A resolução de caller e de callee consulta o mapa de alias, mas **emite** o `symbol_id` do chunk dono no endpoint.
5. Opcional (decisão separada, exige spike): chunks sintéticos por membro para navegação por método.

- Efeito: +48 (A) / +50 (B) arestas, **0 endpoints inválidos**; **+0** sob `symbol_boundary`.
- Risco: baixo se o mapa for usado; **alto** se o alias for usado como endpoint (422 → fallback descarta todas as arestas do lote). Ver também o 422 entre lotes (§2.4).
- Teste: fixture `semantic` por linguagem; teste negativo afirmando que nenhum endpoint emitido está fora de `{file}:{symbol_id}`; teste no caminho de spool, não só no `buildSyncBody`.

### P4 — D: raiz de crate e módulo no `resolveModule`

Descobrir raízes por `Cargo.toml`/`lib.rs`/`main.rs` do conjunto indexado (espelhar `rust_crate_roots`) e derivar `self`/`super` do **caminho do módulo**, não de `dirname(src)`. Ou remover o fallback depois que o P3 estabilizar.

- Efeito: corrige `rustroot`, `ws`, `rsself`, `rssuper`. Só faz sentido como fallback depois do P3; se o P3 cobrir todos os casos, o P4 pode virar remoção.
- Risco: baixo; é lógica pura, testável sem indexer.

### P5 — E: desambiguação de callee

Ao resolver um callee cujo nome base aparece com sufixo `@N`, preferir (1) definidor no mesmo arquivo, (2) definidor no chunk que contém o caller, (3) primeiro definidor. Ou expor `symbol_ids` com os ids desambiguados no mapa de alias.

- Efeito: elimina as 4 arestas com alvo errado do corpus C.

### Ordem sugerida

**P3 → P2 → P1 (reescrito) → P4 → P5.**

P3 é ~10 linhas, dá +49 imports e resolve parte do D. P2 é o maior ganho real, exige reindexação. P1 é latente na config padrão e só vale se `semantic` continuar suportado — e precisa do mapeamento para não derrubar lotes. P4 e P5 são correções de precisão.

> **Correção da rev. 3 (2026-11-13):** esta ordem está **errada por dois
> motivos**, medidos em 2026-11-06. (1) A entrega de arestas entre lotes (Q9)
> vem **antes** de P3, porque define se alguma aresta chega ao grafo. (2) P2 não
> pode ficar na mesma spec de P1: exige reindexação e mora em outro repositório.
> Além disso, o ganho do P3 é **+46 arestas**, não +49 (49 eventos, 46 pares
> únicos — a §8 manda contar arestas únicas após dedup).

## 7. Perguntas abertas

> **Estado em 2026-11-13:** Q1–Q5 respondidas. **Q6, Q7, Q8 e Q9 seguem
> abertas** e bloqueiam a derivação da spec. Ver "Estado da derivação".

**Q1 (respondida).** O índice do caminho de spool é construído em `sync-spool.ts:121` a partir de `spool.files()`; os símbolos vêm de `spool.ts:166-167`, que lê só `symbol_id`. Portanto P1 precisa mexer em `spool.ts` **e** em `collector.ts`, senão vale só nos testes E2E.

**Q2 (respondida).** `node_type` é consumido em dois lugares por adaptador: extração de símbolos (`walk_tree`) e laço de caller. Como `is_chunk_boundary_symbol` (`indexer.rs:468-480`) já exclui `variable`/`var`/`const`/`static`/`field` da fronteira de chunk, a Opção 2 não muda o conjunto de chunks, mas muda listas de símbolos e `scope`. A Opção 1 (pular no laço) é a de menor superfície.

**Q3 (respondida parcialmente).** Java é o único import que o indexer não resolve (`to_module: "app"`, `imported_symbol: "Util"`, `resolved: false`). Um heurístico barato seria compor `to_module.imported_symbol` → `app.Util` → casar por sufixo `app/Util.java` no conjunto indexado. Vale medir antes de decidir entre implementar e documentar Java como "import não navegável".

**Q4 (respondida).** Não há comportamento único. Python emite `null` para chamada top-level; TypeScript emite o inicializador (`top`). O contrato deve dizer: caller = span do callable/type mais próximo; sem nenhum, `null`.

**Q5 (respondida, com trade-off).** Manter o `symbol_id` do container no índice é necessário para o mapeamento alias→dono (§2.5 opção 1). A pergunta real é se o produto quer navegação por método (opção 2, chunks sintéticos) ou por container (opção 1). A revisão 1 não registrava o custo da opção 2.

**Q6 (nova).** `symbol_boundary` deve ser tratado como invariante do plugin? Se sim, o B vira documentação e não código; se o plugin quiser suportar `semantic`, o P1 reescrito é pré-requisito.

**Q7 (nova).** O falso positivo de `resolve_rust` (§4.2) precisa ser corrigido antes do P3, ou o P3 deve validar `to_file` por casamento de segmento? A segunda opção é mais barata, mas duplica lógica de resolução.

**Q8 (nova).** Homônimos (`name@N`) devem ser alvo de callee? Se sim, o mapa de alias precisa incluir os ids desambiguados e uma política de preferência (mesmo arquivo → mesmo chunk → primeiro definidor).

**Q9 (nova, rev. 3).** Como entregar aresta cujo alvo cai em lote posterior? Medido em `2026-11-06`: com batch 100 em corpus de 7.294 arquivos, 71 de 73 lotes ficam envenenados por `EdgeTargetNotFound` → 422 → o fallback de `src/client.ts:751-760` descarta todas as arestas do lote; sobrevivem 4.899 de 204.052 (2,4%). Opções: (a) ordem topológica dos lotes (falha em ciclo); (b) passe final só de arestas, com os arquivos reenviados (idempotente por md5, custa requests); (c) dois passes — chunks primeiro, arestas depois. Exige **ADR** antes da spec, e vem **antes** de P3 na ordem de execução.

## 8. Reprodutibilidade

- Indexer: `rust_indexer/target/release/rust_indexer` com `command: "index_path"`, `options: {extract_imports: true, extract_calls: true, chunking: {strategy, max_lines, overlap_lines, include_context, token_counting}}`.
- Plugin: `buildSyncBody` importado de `src/index/collector.ts` sobre os eventos JSONL; para o caminho de produção, `syncSpool` com `EventSpool` (mesmo `resolveEdgesWithIndex`).
- Fixtures: `/tmp/kilo/langmatrix/<lang>/` e `/tmp/kilo/prodall/<lang>.jsonl` (com `symbol_boundary`).
- Corpus: 27 arquivos Python de `014-zec-laya-trading-bot`, sem `.venv`, indexados com `files: [...]` para excluir dependências.
- Limitação conhecida: o corpus A é um snapshot congelado e seus arquivos mudaram desde a captura (hash `tests/test_probes_docs.py` diverge); por isso 1.154 ≠ 1.257. Contagens do corpus A servem para comparar com a revisão 1; contagens dos corpora B/C refletem o checkout atual.
- Toda contagem de "arestas" é sobre arestas **únicas** após deduplicação pela chave de `edges.ts:90-95`, não sobre eventos `call_edge`.

## Histórico de revisão

- **2026-11-06 — rev. 2.** Premissas da rev. 1 corrigidas; cinco defeitos
  medidos no caminho de produção (`syncSpool`, `symbol_boundary`); P1 reescrito
  para alias→nó dono.
- **2026-11-13 — rev. 3 (status).** Nenhuma mudança em achado ou medição.
  Registra: (a) **nenhuma spec derivada** e E10 reservada; (b) a derivação
  avaliada em **duas specs** (A neste plugin, B no `rust-ast-indexer`);
  (c) três correções que a spec precisa fazer sobre o texto desta RFC (P3 vale
  +46, a regra de validação por último segmento mata Go e Python, `to_file` não
  está publicado); (d) a **Q9** (entrega de arestas entre lotes, ~97% de perda no
  full inicial), que exige ADR e vem antes de P3; (e) a ordem sugerida da §6
  está errada por dois motivos. A RFC **segue aberta**.
