# RFC-003 — Contrato de uso das tools de navegação no lado do consumidor

**Status:** **implementado** — P1–P7 entregues neste plugin pela [E9](../../specs/e9-contrato-de-uso-das-tools-stories.md) (S1–S5, 2026-11-04); P6 já estava fechado pelo memtier v1.2.0. Nenhum achado segue aberto. · **Data:** 2026-10-30 · **Rev. 2: 2026-11-04 — reauditada contra o memtier v1.2.0** · **Rev. 3: 2026-11-13 — status fechado (E9 S1–S5)**
**Autor:** verificação empírica em runtime (workspace `alfa`, programa `default`, somente leitura)
**Componentes afetados:** este plugin — `src/hooks/system.ts` (instrução de sistema), `src/inject/memory.ts` (marcadores e dedup), `src/inject/budget.ts` (corte de contagem), `src/client.ts` (`Fact`, `RecallOpts`), `docs/ARCHITECTURE.md`, `docs/adr/006`, `docs/PRD.md`
**Relacionados:** [RFC-001](001-navegacao-e-integridade-do-grafo-de-codigo.md) (§4 `+N`, §5 navegação de memória, §6 instrução) · [RFC-007 do memtier](../../../graphiti-daemon/docs/rfc/007-integridade-da-navegacao-de-memoria.md) (triagem, decisões D1–D8) · [E17 do memtier](../../../graphiti-daemon/specs/e17-integridade-navegacao-memoria.md) (implementação) · [ADR-006](../adr/006-push-vs-pull-mcp.md) · [ADR-009](../adr/009-limites-por-endpoint-e-piso-de-confianca.md) · [E8](../../specs/e8-stories.md)
**Implementação:** [`specs/e9-contrato-de-uso-das-tools-stories.md`](../../specs/e9-contrato-de-uso-das-tools-stories.md)

## Resumo

A E8 fechou a identidade no bloco e a instrução de uso. Esta RFC mede o **contrato de uso**: o que a instrução promete, o que o servidor aceita e o que o bloco injeta.

A rev. 1 mediu contra o memtier **v1.1.0** e abriu 6 achados. A rev. 2 remediu contra o **v1.2.0**, que implementou o E17. **Três achados mudaram de estado e um foi refutado.**

**Estado em 2026-11-13 (rev. 3): todos os achados estão fechados.** A tabela abaixo preserva o texto da rev. 2 e anota, por linha, a story que fechou cada um:

| # | Achado | Estado na rev. 3 (2026-11-13) | Severidade | Onde |
|---|---|---|---|---|
| P1 | A instrução anuncia `depth` em `code_neighbors`, que é **fixo em 1** — o modelo que segue a instrução recebe **422** | **fechado na E9-S1** (`c54e25d`) — `depth` saiu da instrução | — | `src/hooks/system.ts:80` |
| P2 | A instrução **não cita** a tool nova `memory_episode_facts` (8ª tool do v1.2.0) e não ensina o caminho `[ep=…]` → fatos | **fechado na E9-S1** — tool citada, com teto de 5 e `next_cursor` | — | `src/hooks/system.ts:72-87` |
| P3 | `[ep=… +N]` é beco sem saída: **12,1%** dos fatos têm >1 episódio (máx. 9) e nenhuma tool entrega os demais | **fechado na E9-S2** (`a297335`) — um `[ep=…]` por episódio; o `+N` saiu do código | — | `src/inject/memory.ts:85-94` |
| P4 | Fatos de texto idêntico ocupam slots do bloco (medido: **1 de 5 = 20%**) | **fechado na E9-S3** (`f15ca13`) — colapso de apresentação com todos os ids e a união dos `[ep=…]` | — | `src/inject/memory.ts:85-94` |
| P5 | Perda silenciosa no caminho até o bloco | **fechado na E9-S4** (`2122e43`) — `received`/`facts`/`lines`/`dropped` no log; `dropped = received - facts` | — | `src/inject/memory.ts:237,367` |
| P6 | A documentação afirma que `memory_neighbors` é não-dirigido | **fechado pelo v1.2.0** — simetria medida **0% assimétrico** (702 e 155 pares em amostras independentes); a doc passou a estar **correta** | — | `docs/ARCHITECTURE.md:255-258` |
| P7 | A documentação e o PRD dizem "**7 tools**"; o servidor publica **8** | **fechado na E9-S5** (`0f25daa`) — docs e E2E alinhados às 8 tools | — | `docs/ARCHITECTURE.md:64,303-307` · `docs/adr/006:31,71-74,88-89` · `docs/PRD.md:120,124` · `tests/e2e/test_e2e_mcp.test.ts` |

P1 e P2 eram os de maior severidade — uma instrução que ensinava o modelo a errar.

### O que a rev. 2 refutou ou fechou

| Alegação da rev. 1 | Medição no v1.2.0 | Consequência |
|---|---|---|
| "uuid com prefixo devolve `200 []` **em silêncio**" | Prefixo de 8 chars → **422** `string_pattern_mismatch`; maiúsculas → **422**; uuid canônico inexistente → `200 []` | O modo de falha silencioso **acabou**. `pattern` no `Field` (E17-S2) transforma id torto em erro acionável. A decisão da E8 de omitir marcador malformado **fica validada** |
| "`memory_neighbors` não pagina" | `limit: 26` → 422; `limit: 25` + `next_cursor` → paginou **5 páginas, 120 itens únicos, total 120** | A instrução deve ensinar `next_cursor` (P2 do contrato de uso) |
| "`code_neighbors` recusa o `limit` que o schema anuncia (teto de fio ~35)" | `limit: 50` → **200**; `limit: 51` → 422 de schema; `maximum: 50` publicado | O E17-S4 trocou 422 por **corte declarado**. A instrução deve dizer que o corte de código é final |
| "`memory_neighbors` é assimétrico (18/58)" | **0% assimétrico** em duas amostras independentes (702 e 155 pares), sem truncamento | **Fechado.** Era o defeito de plano do FalkorDB #2100 (E17-S1). A doc pode voltar a afirmar não-dirigidade |
| "`total_neighbors` com semânticas divergentes" | Memória conta linhas distintas; código conta **nós** distintos (comentário em `main.py:2006-2010`) | Divergência **intencional e documentada**; não é achado |

## 0. Escopo e método

Medições em **2026-11-04**, contra o memtier **v1.2.0** (tag `8a2bfb8`; `openapi.json` publica `/v1/memory/episode-facts`, `cursor` e `pattern` de uuid), plugin **v0.4.1** (`f43a492`).

- Workspace `alfa`, token de capability `read`. Código medido em `beta` (token próprio).
- Somente leitura: `/v1/health`, `/v1/recall`, `/v1/memory/neighbors`, `/v1/memory/episodes`, `/v1/memory/episode-facts`, `/v1/code/search`, `/v1/code/neighbors`, `/v1/mcp` (`tools/list`).
- Amostra: **116 fatos únicos** por 40 consultas de `recall` (`limit: 25`); vizinhança por uuid completo; 2 testes E2E de referência (`bmad-spec PRFAQ distillate`, `contractgen reescreve arquivos-fonte`) para o par duplicado.
- Nenhuma escrita. Nenhuma ingestão. Nenhum `code_sync`.

## 1. P1 — a instrução ensina o modelo a tomar 422 em `code_neighbors` — **RESOLVIDO na E9-S1**

> **Estado (2026-11-13):** o texto abaixo é o registro de 2026-11-04 (rev. 1/2).
> O achado foi fechado na E9; ver §10 para o commit correspondente.

### Observação

```ts
// src/hooks/system.ts:79-83 (atual)
"- code_neighbors (uuid do [id=…]; direction, edge_kind, depth): " +
  "arestas do chunk.",
```

O campo `depth` existe no schema com `ge=1, le=1` (`main.py:1186`) — **fixo em 1** nesta entrega. Medido no v1.2.0:

| Chamada | Resultado |
|---|---|
| `code_neighbors` com `depth: 1` (default) | 200 |
| `code_neighbors` com `depth: 2` | **422** `less_than_equal` |
| `code_neighbors` com `depth: 4` | **422** `less_than_equal` |
| `recall` com `depth: 2` | 200 (lá `depth` é 1..3 e **funciona**) |

A assimetria é o problema: `recall (… depth …)` na linha acima é **válido**, e `code_neighbors (… depth …)` na linha abaixo **não é**. O modelo que aprende "depth é parâmetro de navegação" e tenta aprofundar quebra a chamada com um 422 que não explica nada.

### O que trava

- O modelo recebe uma lista de parâmetros parcialmente inválida.
- O 422 só aparece depois do erro, e a mensagem é de validação de schema (`Input should be less than or equal to 1`), não de contrato.
- Custa um turno por descoberta.

### Proposta (recomendada)

Remover `depth` da linha de `code_neighbors`. O texto final medido está em §6.

### Aceite

- A instrução **não** contém `depth` na linha de `code_neighbors`.
- Teste de regressão que falha se `depth` voltar à linha de código enquanto o servidor recusar `depth: 2`.

---

## 2. P2 — a instrução não conhece a 8ª tool, nem o caminho `[ep=…] → fatos` — **RESOLVIDO na E9-S1**

> **Estado (2026-11-13):** o texto abaixo é o registro de 2026-11-04 (rev. 1/2).
> O achado foi fechado na E9; ver §10 para o commit correspondente.

### Observação

O v1.2.0 publica **8** tools (`tools/__init__.py:23-32`), na ordem:

```
recall, ingest, code_search, code_sync, code_neighbors,
memory_episodes, memory_neighbors, memory_episode_facts
```

A instrução cita **5** (`recall`, `memory_episodes`, `memory_neighbors`, `code_neighbors`, `code_search`) — corretamente omite `ingest`/`code_sync`, que são escrita. Mas `memory_episode_facts` também fica de fora, e ela é a **única** forma de ir do episódio aos fatos.

Medido no v1.2.0:

| Chamada | Resultado |
|---|---|
| `memory_episodes` com 1 uuid | `resolved: 1`, `content` de **14.849 chars** |
| `memory_episodes` com 6 uuids | **422** `too_long` (`maxItems: 5`) |
| `memory_episodes` com uuid repetido | **422** `value_error` |
| `memory_episode_facts` com uuid de episódio (`b3104021`) | `total_facts: 21`, **6 campos** por fato |
| `memory_episode_facts` com uuid de **fato** | `200` com `[]` |

`memory_episode_facts` devolve `{uuid, fact, name, valid_at, invalid_at, source}` — **sem** `episodes`. É o caminho que o bloco hoje não ensina: o modelo vê `[ep=…]`, pensa em "texto original" e recebe 14 KB de markdown quando poderia pedir **os fatos** daquele episódio.

### O que trava

- A tool mais barata (21 fatos ≈ 1.983 tokens) é invisível; a mais cara (14.849 chars ≈ 3.700 tokens) é a única anunciada.
- O 422 de lote (`>5`) é aprendido por erro, não por contrato.

### Proposta (recomendada)

Declarar as duas tools e o teto do lote:

```
- memory_episode_facts (uuid de [ep=…]): fatos do episódio.
- memory_episodes (uuids de [ep=…], até 5): texto original do episódio.
```

### Aceite

- A instrução cita `memory_episode_facts` **e** `memory_episodes`.
- A instrução contém `até 5` (ou equivalente verificável).
- Ambas continuam condicionadas a `mcp.enabled` e ausentes quando `mcp.enabled=false`.

---

## 3. P3 — `+N` no `[ep=…]` não tem caminho de expansão — **RESOLVIDO na E9-S2**

> **Estado (2026-11-13):** o texto abaixo é o registro de 2026-11-04 (rev. 1/2).
> O achado foi fechado na E9; ver §10 para o commit correspondente.

### Observação

```ts
// src/inject/memory.ts:85-94
const episodes = fact.episodes;
if (Array.isArray(episodes) && isValidUuid(episodes[0])) {
  const extra = episodes.length - 1;
  markers.push(extra > 0 ? `[ep=${episodes[0]} +${extra}]` : `[ep=${episodes[0]}]`);
}
```

A decisão da RFC-001 §4 foi medida em 15 fatos: "100% têm exatamente 1 episódio". Em escala, **não se sustenta**. Distribuição medida em **116 fatos** do v1.2.0:

| Episódios por fato | Fatos |
|---|---|
| 1 | 102 |
| 2 | 10 |
| 4 | 1 |
| 6 | 1 |
| 8 | 1 |
| 9 | 1 |
| **>1** | **14 (12,1%)** |

O pior caso é **9 episódios** num fato (`894f71ee…`). `+8` informa que falta contexto e **nenhuma tool entrega os uuids**:

| Caminho tentado | Resultado medido |
|---|---|
| `memory_episodes` com o uuid do **fato** | `resolved: 0` |
| `memory_neighbors` do fato | devolve `episodes` dos **vizinhos**, não do próprio fato |
| `memory_episode_facts` do episódio conhecido | devolve os fatos, mas **sem** o campo `episodes` |
| `memory_episodes` com os 9 uuids de uma vez | **422** `too_long` (`maxItems: 5`) |

O `+N` é informação morta: o modelo sabe que falta contexto e não pode pedir.

### Custo de injetar todos (medido)

| Métrica (105 fatos com episódio) | Valor |
|---|---|
| Marcadores hoje (`[ep=<1> +N]`) | 4.452 chars |
| Marcadores com **todos** os episódios | 5.796 chars |
| Delta total | **+1.344 chars** |
| Média por fato | 42,4 → 55,2 (**+12,8**) |

No default de 5 fatos por turno, o custo esperado é **~64 chars**. No teto de 15 fatos, **~192 chars**. O pior caso medido (um fato de 9 episódios) custa 387 chars de marcador numa linha — dentro do orçamento de memória do endpoint (`memory_max_tokens` default 2000).

### Propostas

**A. Injetar todos os episódios (recomendada).** `[ep=<u1>] [ep=<u2>] …`. O modelo pode pedir os fatos de qualquer um, e lote de 5 significa 2 chamadas para 9 episódios — viável. Custo medido acima.

**B. Manter `+N`.** Rejeitada: o marcador passa a existir só para frustrar.

**C. `+N` com instrução "peça outra `recall`".** Rejeitada: `recall` é semântico e não garante achar o outro episódio.

### Aceite

- Fato com 2 episódios injeta **os dois** uuids, ambos válidos na forma.
- `memory_episodes` com os dois resolve `resolved: 2`.
- O bloco **não** contém `+1` nem `+N`.
- Custo do bloco nos dois modos medido em teste, com teto.

---

## 4. P4 — fatos duplicados consomem slots do bloco — **RESOLVIDO na E9-S3**

> **Estado (2026-11-13):** o texto abaixo é o registro de 2026-11-04 (rev. 1/2).
> O achado foi fechado na E9; ver §10 para o commit correspondente.

### Observação

O par medido no v1.2.0 (texto idêntico, mesmo episódio, uuids distintos):

| Fato | Episódio | Grau |
|---|---|---|
| `c95ed41b-c8b2…` | `ac7ab653…` | 14 |
| `959f228c-aefb…` | `ac7ab653…` | 15 |

Os dois aparecem **no mesmo top-5** em 2 de 3 consultas de referência:

```
Q: bmad-spec PRFAQ distillate        | slots=5 | únicos=4 | duplicata=1
Q: contractgen reescreve arquivos-fonte | slots=5 | únicos=4 | duplicata=1
Q: gerador mínimo go/ast go/types    | slots=0 (sem resultado nesta workspace)
```

**20% do orçamento de memória é texto repetido** nas consultas com resultado.

A causa **não** é o LLM repetindo texto. A triagem da RFC-007 §3 mediu: o par tem **pontas diferentes** (`VEGA_mvbanfd3` vs `VEGA_mvbanfd3_42`) — são entidades distintas que a resolução de entidade do graphiti não fundiu. Dedup por `(group_id, fact)` fundiria fatos de entidades diferentes: **2 de 2 grupos** em `alfa` têm pontas em conflito. A correção de raiz é upstream (graphiti), fora do escopo desta RFC e do memtier.

O `factKey` deduplica por **uuid** (`src/inject/memory.ts:137`), com fallback para o texto. Isso é correto para identidade — não colapsa fatos distintos de mesmo texto — mas deixa os dois entrarem no bloco.

### Proposta (recomendada)

Colapsar texto idêntico **na apresentação**, preservando os dois ids:

```
- <texto> (válido desde …) [id=<u1>] [id=<u2>] [ep=<ep>]
```

Uma linha, dois ids válidos. O modelo pode expandir por qualquer um; ganha o slot. Custo: **42 chars** por linha colapsada (`" [id=" + uuid de 36 + "]"`, segundo `[id=…]`), contra ~100–200 chars de uma linha repetida — ainda economiza. O `factKey` **não muda** (o dedup de turno continua por uuid); o colapso é só de formatação.

**Compatibilidade com P3:** quando todos os episódios entram na linha, os episódios dos dois fatos aparecem. Um conjunto vazio de episódios não acrescenta marcador.

### Aceite

- Duas linhas de texto idêntico (uuids diferentes, mesmo texto) produzem **uma** linha com os dois `[id=…]`.
- Fatos de texto igual com episódios diferentes **não** perdem episódio: a união dos episódios aparece uma vez.
- A observabilidade ganha `lines` (linhas do bloco); `facts` **continua contando itens** e pode exceder `lines` (§5).

---

## 5. P5 — reescopado: o corte por `maxMemories` não perde nada na prática medida; o dedup perde em silêncio — **RESOLVIDO na E9-S4**

> **Estado (2026-11-13):** o texto abaixo é o registro de 2026-11-04 (rev. 1/2).
> O achado foi fechado na E9; ver §10 para o commit correspondente.

### Correção da rev. 1

A rev. 1 afirmava: *"um `recall` que devolve 15 fatos e injeta 5 é indistinguível de um que devolveu 5"*. **Isso não acontece na prática medida.** `recallOpts` envia `limit: cfg.maxMemories` (`src/inject/memory.ts:184-189`):

```ts
function recallOpts(cfg: RecallConfig, signal?: AbortSignal): RecallOpts {
  const opts: RecallOpts = { limit: cfg.maxMemories };
  ...
}
```

O servidor devolve **no máximo** `maxMemories` — é o que o v1.2.0 faz. Logo `fresh.slice(0, maxMemories)` (`:367`) e `applyBudget` (`budget.ts:48`) **não cortam** um item vindo do servidor **na prática medida**. Isso é **contingente**, não estrutural: é garantia do servidor, não do cliente. Se o servidor devolver mais que `limit` (regressão, versão diferente, `max_tokens` mudando a contagem), o `slice` corta **sem sinal**. É por isso que `dropped` existe — para que esse corte, se ocorrer, apareça no log. No caso normal, `dropped` mede o **dedup**.

### Onde a perda realmente fica invisível

```ts
// src/inject/memory.ts:364-367
const fresh = dedupeByFactKey(
  result.facts.filter((f) => !this.seen.has(factKey(f))),
);
const facts = fresh.slice(0, Math.max(0, this.cfg.maxMemories));
```

O filtro `!this.seen.has(...)` descarta **fatos já injetados no turno** — comportamento correto (FR-104), mas sem número no log. E a linha de observabilidade só publica o resultado:

```ts
// src/inject/memory.ts:237-241
log(`inject recall_ms=${m.recallMs} facts=${m.facts} injected_chars=${m.chars}`);
```

Um `recall` que devolveu 5 e um que devolveu 5 do qual 3 já eram vistos são indistinguíveis. Também não há registro do `truncated` do servidor quando `max_tokens` **não** é enviado (`logBudget` só loga com `truncated === true`, e o campo só existe quando `max_tokens` vai no body).

### Proposta (recomendada)

`logInjection` ganha `received` (itens antes do dedup) e `lines` (linhas do bloco após dedup e colapso de P4). `facts` **mantém** o significado histórico — **itens** representados no bloco — e ganha `dropped = received - facts`. Sem mudar comportamento; só observabilidade. Custo: ~25 chars por linha de log, uma vez por turno.

```
inject recall_ms=812 received=5 facts=2 lines=1 dropped=3 injected_chars=640
```

`dropped` cobre todos os motivos de ausência do bloco: dedup do turno e, se ocorrer, corte por orçamento. Colapso **não** infla `dropped` (2 fatos em 1 linha ⇒ `facts=2 lines=1 dropped=0`), porque `dropped` conta **itens**, não linhas.

### Aceite

- `received=5 facts=2 lines=2 dropped=3` aparece quando o dedup descarta.
- `dropped=0` quando não há descarte.
- Colapso de duas linhas idênticas: `received=2 facts=2 lines=1 dropped=0`.
- `dropped == received - facts` em todos os casos.
- Nenhuma mudança no bloco injetado.

---

## 6. Texto final da instrução (medido)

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

Custo medido com `node`, no mesmo cálculo de `chars` usado pelo teto:

| Modo | Rev. 1 | Rev. 2 (proposta) | Teto | Folga |
|---|---|---|---|---|
| com código | **707** | **752** | 1000 | 248 |
| sem código | **555** | **631** | 1000 | 369 |

Três parágrafos preservados (o teste `instruction_three_paragraphs` depende disso). `depth` sai da linha de código e continua na de `recall`, onde é válido.

## 7. P7 — a documentação publica 7 tools; o servidor publica 8 — **RESOLVIDO na E9-S5**

> **Estado (2026-11-13):** o texto abaixo é o registro de 2026-11-04 (rev. 1/2).
> O achado foi fechado na E9; ver §10 para o commit correspondente.

Locais com a contagem **7 tools** (todos verificados por `grep`):

| Arquivo | Linha | Diz |
|---|---|---|
| `docs/ARCHITECTURE.md` | 64 | "7 tools (`recall`, …, `memory_neighbors`)" no diagrama push/pull |
| `docs/ARCHITECTURE.md` | 303-307 | "Tools (7, desde o memtier v1.1.0): …" |
| `docs/adr/006-push-vs-pull-mcp.md` | 31 | "7 tools: …" no diagrama |
| `docs/adr/006-push-vs-pull-mcp.md` | 71-74 | "O servidor publica **7** tools — …" |
| `docs/adr/006-push-vs-pull-mcp.md` | 88-89 | "as **7 tools** listáveis/chamáveis" |
| `docs/PRD.md` | 120 (FR-603), 124 | "7 tools" |
| `tests/e2e/test_e2e_mcp.test.ts` | 12, 126, 185 | comentário, título do teste e mensagem |

Medido: `tools/list` devolve **8**, incluindo `memory_episode_facts`. O teste E2E `tests/e2e/test_e2e_mcp.test.ts:189-202` fixa o conjunto **exato** de 7 e **falha** contra o v1.2.0 — é o pin que precisa migrar para 8.

Locais que afirmam o **`+N`** (pertencem a **P3**, não a P7):

| Arquivo | Linha | Diz |
|---|---|---|
| `docs/ARCHITECTURE.md` | 105 | "`[ep=<uuid> +N]` do primeiro episódio" |
| `docs/ARCHITECTURE.md` | 518-522, 527 | "`+N` conta os demais" no formato do bloco |
| `src/README.md` | 157 | "`[ep=<uuid> +N]`" no comentário de observabilidade |
| `src/client.ts` | 259 | "o bloco usa só o primeiro (`[ep=… +N]`)" |
| `src/inject/memory.ts` | 67 | "`[ep=<uuid> +N]` do primeiro episódio" |
| `tests/e2e/test_e2e_e8_roundtrip.test.ts` | 9 | "aceita `+N`" |

**Não** alterar `docs/ARCHITECTURE.md:255-258`: a afirmação de não-dirigidade está correta no v1.2.0.

### Aceite

- Nenhum documento do plugin afirma "7 tools" sem a ressalva de versão.
- `test_e2e_mcp` lista as 8, com `memory_episode_facts`.

---

## 8. Ordem de execução — **executada na íntegra**

> **Estado (2026-11-13):** a ordem abaixo foi seguida pela E9 sem desvio. A
> única inversão registrada é em relação à sugestão anterior (P1+P2 → P5 → P3 →
> P4 → P7): P5 veio **depois** de P3/P4, porque `lines` e `dropped` só são
> medíveis após o colapso. A E9 spec registra a inversão na §7 dela.

| Ordem | Item | Custo | Depende de |
|---|---|---|---|
| 1 | P1 + P2 + P7-instrução (texto) | pequeno — texto + testes de teto | nada |
| 2 | P3 (todos os episódios) | pequeno — formatação + teste | decisão §9/1 |
| 3 | P4 (colapso por texto) | pequeno — formatação | decisão §9/2 |
| 4 | P5 (observabilidade `received`/`lines`/`dropped`) | pequeno | **P3 e P4** — `dropped = received - facts` e `lines` só são medíveis depois do colapso |
| 5 | P7-docs + P6 (fechamento documental) | pequeno | nada |

P1+P2 podem ir no mesmo delta. P3 e P4 mudam o bloco injetado e pedem E2E com servidor real.
**P5 vem depois de P3/P4**, ao contrário do que a ordem anterior sugeria: o log não pode publicar
`lines` antes de existir colapso, nem `dropped` antes de `facts` refletir o colapso.

## 9. Decisões abertas — **todas resolvidas na E9 (2026-11-04)**

1. **`+N` vira "todos os episódios" ou continua existindo?** Recomendação: injetar todos (P3-A). Se o custo for rejeitado, o marcador deve **sair**, não ficar.
   → **Resolvido na E9-S2** (opção P3-A): injetar todos, um `[ep=…]` por episódio. O `+N` saiu do código.
2. **Colapsar texto idêntico é aceitável semanticamente?** Dois fatos de mesmo texto podem ter arestas diferentes. Colapsar preserva os dois ids, mas o modelo pode perder a noção de que são dois fatos. Alternativa: manter duas linhas e colapsar só sob pressão de orçamento.
   → **Resolvido na E9-S3:** colapsar sempre, preservando todos os `[id=…]` e a união dos `[ep=…]`. O risco de mascarar cardinalidade ficou **registrado e aceito** na spec, não mitigado.
3. **`facts` da observabilidade conta linhas ou itens?** Decidido: `received` = itens, `facts` **continua** = itens (significado histórico preservado), `lines` = linhas do bloco, `dropped = received - facts`.
   → **Implementado na E9-S4** (`2122e43`).

## 10. Fechamento (2026-11-13, rev. 3)

Verificado no código, nos testes e no histórico de commits:

- `grep -rnF "+N]" src/` → vazio. `grep "primeiro episódio"` nos documentos
  vivos (`ARCHITECTURE.md`, `PRD.md`, `src/README.md`) → vazio. As ocorrências
  que restam estão nas próprias RFCs, que são registro histórico datado.
- Docs e PRD afirmam **8 tools**; `tests/e2e/test_e2e_mcp.test.ts` assere o
  conjunto exato com `memory_episode_facts`.
- `ARCHITECTURE.md:255-258` **mantém** a afirmação de não-dirigidade (P6).
- `TODO(tracer-bullet):` em `src/` → zero.

Commits: P1+P2 `c54e25d`, P3 `a297335`, P4 `f15ca13`, P5 `2122e43`, P7-docs
`0f25daa`, merge `f49315b`. Nenhum achado desta RFC segue aberto.
