# RFC-005 — Episódios no RAG injetado e contexto do lote de ingestão

**Status:** **aberto — Parte 1 decidida e implementada; Parte 2 em aberto.**
A §5.3 (texto de expansão + teto `INSTRUCTION_MAX_CHARS` 1000→1200) foi aprovada
pelo dono em 2026-11-13 e está em `src/hooks/system.ts`. Nenhuma epic reservada:
a Parte 2 (P5/P6) segue sem decisão.
**Data:** 2026-11-13
**Autor:** verificação empírica sobre o corpus real (`workspace`
`kilocode-graph-plugin-b3527df0`, programa `hermes-agent`; `kilo.db` local e
memtier vivo em `http://memtier.tail7d66cf.ts.net:8400`)
**Componentes afetados (se alguma proposta for aceita):** este plugin
(`src/ingest/db.ts`, `src/ingest/batch.ts`, `src/ingest/routine.ts`,
`src/hooks/system.ts`, `src/inject/memory.ts`); **memtier** apenas na proposta **P6**.
**Relacionados:** [ADR-006](../adr/006-push-vs-pull-mcp.md) (push × pull),
[ADR-007](../adr/007-gatilho-da-ingestao.md) (gatilho e semântica de lote),
[ADR-008](../adr/008-idempotencia-e-cursor.md) (idempotência e cursor por tupla),
[ADR-009](../adr/009-limites-por-endpoint-e-piso-de-confianca.md) (teto por endpoint),
[RFC-003](003-contrato-de-uso-das-tools-de-navegacao.md) (contrato de uso das tools).

---

## Resumo

Duas perguntas, duas respostas curtas, ambas **medidas**, não estimadas:

1. **Injetar o episódio dos fatos mais bem rankeados melhora o RAG?**
   **Não.** Por par fato→episódio o custo é p50 **34,5×** (p90 111,5×); agregado por
   consulta, 4,7× a 74,2× (p50 37,8×). O conteúdo é majoritariamente saída do assistant
   (p50 de **9,7%** dos chars vêm de linhas `user:`) — ou seja, sinal diluído.
   Com `inject.memory_max_tokens=6144`, o top-5 mediano consome **84%** do teto e
   **33%** das consultas o excedem; e a rota de episódios **não tem campo de
   orçamento** (memória aplica `enforce_wire_budget` e **recusa com 422**, nunca
   trunca). A instrução de pull já existe
   (`system.ts:81-82,99`) e o modelo **já usa** `memory_episodes`
   (2,34% das mensagens de user no período medido). O caminho correto é
   **expandir por pull, com gatilho explícito** — e o instrumento de expansão
   mais barato é `memory_episode_facts` (**~4,3×** mais barato que o texto do
   episódio: 992 vs 4.250 chars no mesmo episódio), não o texto do episódio.

2. **Lote de 20 linhas só com mensagens do assistant perde contexto?**
   **Parcialmente sim, mas o *prepend* da última mensagem do user é a pior
   correção das disponíveis.** O lote já recebe contexto implícito:
   o graphiti injeta os **10 episódios anteriores** (`RELEVANT_SCHEMA_LIMIT=10`,
   `graphiti.py:1144-1154`) e manda usá-los "só para desambiguar e manter
   continuidade" (`extract_edges.py:139`). Isso cobre **83,2%** dos lotes sem
   `user`. O defeito real é outro: **15,8%** das janelas são 100% de **outras
   sessões** e **63,9%** são mistas. E o *prepend* proposto cria três problemas
   novos: a mesma mensagem de user viraria evidência em até **21 episódios**
   (58,7% dos 247 âncoras; média 3,53) e o âncora tem mediana de
   **24 min** de idade (p90 93 min; **21% acima de 1h**) — e adiciona
   **+2,62 MB**, que é **57%** do volume atual do corpus. A correção que ataca a
   causa é **lote alinhado a turno**: 0,1% dos episódios ficam sem `user`
   (contra 59,7%), *sem* duplicação, *sem* staleness e **32% menos episódios**
   para o extrator.

Nenhuma das duas propostas do pedido deve ser implementada **como escrita**. As
§§5 e §10 trazem as opções com custo; a §11 lista o que falta decidir.

Para a Parte 1, a resposta operacional é: **manter o `recall` como está e não
expandir episódio no hook**. A entrega é **texto** em `system.ts` (§5.3) — não
é "zero código", é "zero lógica nova": nenhuma chamada, nenhum branch, nenhum
estado; só a edição de `expansionParagraph`. O ganho da expansão é real (8–12
fatos novos por chamada de `episode-facts`, a ~250 tokens), mas pertence ao
**pull** — quem sabe se o fato é load-bearing é o modelo, não o hook. Se o dono
quiser automaticidade, existe a **P1-alt** (§5.4) com três requisitos que a
tornam segura; sem os três, ela piora o p99 e expande o item errado.

---

## 0. Escopo e método

Este RFC **não** altera contrato. Ele mede duas hipóteses contra o corpus real
e propõe caminhos. Toda contagem é reproduzível (§12) e cita a linha do código
que a sustenta.

**Corpora usados:**

| Corpus | Fonte | Uso |
|---|---|---|
| **A** | `~/.local/share/kilo/kilo.db`, **120 sessões** mais longas, janelas de 20 **linhas** de `message` (a mesma consulta de `readBatch`, `db.ts:361-365`) | composição do lote, tamanho do corpo, distância até a mensagem de `user` anterior |
| **B** | mesmo banco, **300 sessões**, linha do tempo **por projeto** (`session.project_id → project.worktree`) | poluição entre sessões na janela de 10 episódios do graphiti |
| **C** | memtier vivo, `POST /v1/recall` (várias queries) + `POST /v1/memory/episodes` / `/v1/memory/episode-facts` | custo e conteúdo real de fatos e episódios |
| **D** | `/tmp/kilocode-graph-plugin.log` (3.479 linhas de injeção; **1.951 reais**, as outras 1.528 de teste com `recall_ms=0`) | orçamento e latência efetivamente gastos no hook |

**Nota de honestidade de corpus:** o `kilo.db` local é deste workspace e de mais
5 projetos; o memtier guarda 100+ sessões de 6 projetos. Números de "fatos" e
"episódios" são de **amostra por tópico** (§12), não de um dump completo.

---

# PARTE 1 — Episódios no RAG injetado

## 1. O que é injetado hoje (e quanto custa)

O bloco de memória injeta **fatos**, não episódios: uma linha por fato, com
`[id=…]` e todos os `[ep=…]` daquele fato (`memory.ts`, `formatFact`). Orçamento
local: `max_memories=15`, `memory_max_tokens=6144`, `timeout_ms=4000`
(`.kilo/graph-config.json`).

Telemetria real (corpus D, **1.951** injeções com `recall_ms > 0`; as outras
1.528 linhas são instâncias de **teste** com `recall_ms=0`):

| Métrica | p50 | p90 | p99 | máx |
|---|---|---|---|---|
| `injected_chars` (memória) | **80** | 3.951 | 4.453 | 5.952 |
| `recall_ms` | 2 | **1.175** | 3.598 | 3.974 |

Leitura: o bloco é **barato** — p50 de 80 chars e **52%** das injeções abaixo de
100 chars (1 fato curto); o p90 de 3.951 mostra que há cauda, e o teto observado
é 5.952 chars ≈ 1.488 tokens, muito abaixo dos 6.144 do teto. O `recall` sozinho
já consome **20,7%** das injeções acima de 1 s e **3,2%** acima de 3 s dentro de
um orçamento de 4 s. Qualquer coisa adicionada ao caminho **síncrono** do hook
entra nesse mesmo teto.

## 2. O que custaria injetar o episódio dos fatos mais bem rankeados

Medido em 75 pares fato→episódio de origem (corpus C):

| Métrica | p10 | p50 | p90 |
|---|---|---|---|
| chars do fato | — | **89** | 158 |
| chars do episódio | — | **3.149** | 12.031 |
| razão episódio/fato | 4,0× | **34,5×** | 111,5× |

> Amostras diferentes explicam os dois p50 de episódio deste RFC: **3.149 chars**
> aqui (75 episódios **de origem de fatos de topo**, que tendem a ser turnos
> longos) e **2.257 chars** na §3 (100 episódios arbitrários). A razão é a
> métrica que importa, e ela vem sempre da **mesma** amostra de 75 pares, por
> isso não varia entre as seções.

Agregado por consulta, deduplicando episódios (o teto do endpoint é 5):

| Conjunto | chars p50 | chars p90 | tokens p50 (`chars/4`) | tokens p90 |
|---|---|---|---|---|
| top-1 fato | 4.250 | 10.486 | **1.062** | 2.621 |
| top-2 fatos | 6.174 | 19.312 | 1.543 | 4.828 |
| top-3 fatos | 14.422 | 26.695 | **3.605** | 6.673 |
| top-5 fatos | 20.630 | 34.943 | **5.157** | 8.735 |

Contra o orçamento local de **6.144 tokens**: o top-3 tem p50 de 3.605 (59% do
teto) e estoura em **13%** das consultas; o top-5 tem p50 de 5.157 (**84%** do
teto) e estoura em **33%**. Não é "sempre estoura" — é "o orçamento passa a ser
disputado", e a rota não tem como devolver menos.

Há um segundo problema, de contrato: o corpo de `memory_episodes` **não tem**
campo de orçamento (`MemoryEpisodesBody`:
`workspace`/`program`/`uuids`, `main.py:1241-1248`). As três rotas de memória
aplicam `enforce_wire_budget` **sempre** (`main.py:2286,2342,2446`) e a política
é **422, nunca truncar** — o corte por item só existe no caminho de **código**.
Ou seja: a expansão de episódio não tem como ser pedida "pela metade". O pior
caso medido (10.184 tokens) ainda cabe em `MAX_RESPONSE_TOKENS=16.000`, então o
422 é a exceção, não a regra; o problema dominante é o **orçamento de 6.144 já
gasto pelos fatos**, que obrigaria episódio e fato a competir pelo mesmo teto.

Some-se a latência: `memory_episodes` com 5 uuids mediu **~520 ms** e com 1 uuid
**~350 ms** contra o servidor vivo — uma segunda chamada bloqueante dentro do
mesmo orçamento de 4 s do hook, que já tem p99 de 3,4 s só com `recall`.

> **Conclusão §2:** injetar episódios por padrão troca ~200 tokens de fatos por
> ~5.000 tokens de conversa bruta **sem knob de corte**, disputando o mesmo teto
> de 6.144 e o mesmo orçamento síncrono de 4 s. É a definição operacional de
> ruído.

## 3. O que há dentro do episódio (qualidade do sinal)

Amostra de 100 episódios (corpus C):

| Propriedade | Medida |
|---|---|
| chars por episódio | p50 **2.257**, p90 9.519, máx 18.492 |
| linhas `user:` presentes | 68/100 |
| **share de chars vindo de `user:`** | p50 **9,7%**; 50 episódios com **<10%** |
| contém bloco de código (```` ``` ````) | 11% |
| contém saída de ferramenta (linha longa no formato de tool) | 34% |
| contém credencial (`Authorization: Bearer`, `api_key`, token literal) | **0%** |
| contém bloco injetado renderizado (`- … [id=<uuid>]`) | **0/150** (checagem em amostra maior) |

Duas leituras:

- **O sinal é minoria.** Metade dos episódios é ≥90% saída do assistant. Injetar
  o episódio para "dar contexto ao fato" entrega, na mediana, 10% de intenção do
  user e 90% de execução — e a execução é justamente o que o fato já resume.
- **O risco de auto-ingestão é baixo, mas não nulo e não é zero.** Nenhum
  episódio contém o bloco injetado **renderizado** (o hook empurra um `part`
  `text` em `messages` — `messages.ts:88-90` — que não é re-ingerido como linha
  própria). Mas 4 de 150 episódios contêm **fragmentos** do bloco, porque a
  conversa o cita (revisões, diffs, trechos de prompt). Se um dia o bloco for
  persistido como `part` de `message` no `kilo.db`, o RAG passa a se realimentar:
  fato → episódio → bloco de fatos → fato. Este RFC registra o risco como
  **mitigação a manter**, não como bug atual.

**Medição lateral, registrada porque muda a expectativa de qualquer proposta
futura de "mais contexto":** dos **518** fatos únicos amostrados, **145 (28,0%)**
são afirmações **sobre a própria conversa** (o que o assistant fez, planejou,
relatou, ou o que o user pediu), não conhecimento de domínio. Dos restantes,
31,7% são âncoras técnicas (`arquivo:linha`, flag), 4,4% são decisões/contratos
e 35,9% não se encaixam em nenhuma categoria pelo texto isolado. Ou seja: o
ruído do RAG de memória **já** é alto antes de se adicionar episódio. Se o
objetivo for "menos ruído", atacar a extração (fatos meta) rende mais que mexer
na injeção — mas isso é fora do escopo deste RFC (§13).

## 4. O pull já existe — e já é usado

A instrução de sistema já publica `memory_episodes (uuids de [ep=…], até 5)` e
`memory_episode_facts` (`system.ts:81-82`), e explica que `[ep=…]` carrega todos
os episódios daquele fato (`system.ts:99`). O ADR-006 já decidiu que navegação é
**pull** e que o plugin não a reimplementa.

Uso real no período limpo **2026-11-04 → 2026-11-12** (299 mensagens de `user`):

| Tool | Chamadas | Por mensagem de user |
|---|---|---|
| `memtier_recall` | 25 | 8,36% |
| `memtier_memory_neighbors` | 15 | 5,02% |
| **`memtier_memory_episodes`** | **7** | **2,34%** |
| `memtier_memory_episode_facts` | 5 | 1,67% |

Ou seja: **~1 expansão de episódio a cada 43 mensagens de user**, sem nenhuma
instrução adicional. O gatilho existe; o que falta é *qualidade de gatilho*, não
*capacidade*.

## 5. Propostas — Parte 1

### P1 — (recomendada) Manter o bloco como está; mover o esforço para **qual** expansão

**Não é "expansão automática".** Esta proposta não adiciona chamada no hook.
O bloco continua sendo `recall` → fatos com `[id=…]` e `[ep=…]`, exatamente
como hoje (`memory.ts`). O que muda é a **instrução**: dizer ao modelo *quando* e
*em que ordem* expandir. O que fica de fora — e por quê — está nas §5.1 e §5.2.

#### 5.1 Por que não expandir no hook (a opção "automático")

Medido para a variante mais barata — expandir **só o episódio do top-1 fato**
com `episode-facts` e concatenar no bloco:

| | chars p50 | tokens p50 | crescimento |
|---|---|---|---|
| bloco atual | 2.995 | **748** | — |
| bloco + `episode-facts` do top-1 | 4.622 | **1.155** | **+54%** |

Traz **8 a 12 fatos novos** por injeção (p50 12; 8 é o valor da amostra de 19
consultas) e não estoura o teto (0/19 acima de 6.144 tokens). Em latência,
`recall` (1.428 ms p50) + `episode-facts` (477 ms p50) = **1.905 ms p50**,
dentro do orçamento de 4 s — mas o p99 do `recall` sozinho já é 3.598 ms
(corpus D). Ou seja: **mais uma chamada bloqueante no p99 estoura**,
a não ser que seja *fire-and-forget* com degradação, o que muda o contrato de
`inject` (hoje um caminho síncrono único).

Isso é uma proposta **defensável** (é o que a pergunta do dono descreve), mas
não é a recomendação por três razões:

1. **Paga 100% do custo em 100% das injeções** para um ganho que só importa
   quando o fato é load-bearing. A taxa de uso real do pull é ~1 expansão a cada
   43 mensagens de user (§4) — o hook passaria a expandir sempre.
2. **O top-1 não é confiável.** `score` do `recall` vem 1.0 em muitos casos
   (§2, `score: 1.0` observado), então "melhor rankeado" ≈ ordem de retorno.
   Expandir o top-1 às cegas é expandir o primeiro item da lista.
3. **O p99 de latência não cabe.** 3.598 ms + 477 ms > 4.000 ms.

Fica registrada como **P1-alt** (§5.4), com o gatilho mínimo que a tornaria
segura.

#### 5.2 Por que `memory_neighbors` aparece na ordem

A rev. 1 listou `memory_neighbors` como "2º passo" sem explicar **o que ele
acrescenta**. Medido:

| Tool | O que devolve | Fatos novos p50 (top-1) | chars p50/fato | % meta |
|---|---|---|---|---|
| `episode-facts` | fatos **do mesmo episódio** (`[id=…]` da mesma origem) | 12 | 101 | **6%** |
| `neighbors` | fatos **ligados por aresta nomeada**, outra origem | 12 | 105 | 20% |

Os dois dão o mesmo **volume** de fatos novos, mas por caminhos diferentes:

- **`episode-facts` = irmãos de origem.** Todos os fatos extraídos do mesmo lote
  de conversa. Responde "o que mais foi dito junto com isso".
- **`neighbors` = arestas semânticas.** Fatos ligados por relação nomeada —
  medido: `DEFINED_IN`, `REQUIRES`, `INCLUDES`, `PLANS_TO_UPDATE`, `REQUESTS`,
  `REVIEWED_AGAINST`. Responde "o que **depende** disso" / "onde isso está
  definido".

A ordem se justifica por **precisão**, não por preço: `episode-facts` é 94% de
domínio (6% meta), `neighbors` é 80% de domínio (20% meta) — porque a aresta
`CO_ANALYZED_WITH`/"analisado como parte de" liga narração de processo. Então
`neighbors` **depois** de `episode-facts` e **antes** do texto do episódio é o
meio-termo: cobre dependências que os irmãos de origem não têm, sem o ruído de
abrir a conversa inteira.

**`memory_neighbors` NÃO é recomendado como passo obrigatório.** Ele é o 2º
passo *quando a pergunta for de dependência* ("o que usa isso", "onde está
definido"). Se a pergunta é "o que foi decidido nesse turno", `episode-facts`
basta e o `neighbors` só adiciona ruído.

#### 5.3 **[DECIDIDO em 2026-11-13]** O que muda na instrução (texto em `system.ts`, sem lógica nova)

> **Decisão do dono (2026-11-13):** **aprovado**. Adicionar o texto "Expanda quando
> o fato for load-bearing …" ao parágrafo 2 de `expansionParagraph`, com a ordem
> de tools da §5.2, e **subir `INSTRUCTION_MAX_CHARS` de 1000 para 1200**. A
> P1-alt (§5.4) **não** foi aprovada: nenhuma chamada nova no hook.
>
> **Estado da implementação:** `src/hooks/system.ts` — `TRIGGER`,
> `EPISODES_BUDGET`, linhas reordenadas em `expansionParagraph` (925 chars com
> código, 804 sem); `INSTRUCTION_MAX_CHARS=1200`; pin migrado em
> `tests/e8_s2.test.ts` (`assert.equal(…, 1200)`) e 4 testes novos fixam gatilho,
> ordem, qualificadores e orçamento. Suíte: **37 pass** em `e8_s2.test.ts`.
>
> **Por que o teto subiu:** a redação aprovada mede 925 chars; sob o teto de 1000
> restariam 75 chars, o que transformaria qualquer ajuste futuro de redação em
> quebra de CI. O aumento custa no pior caso ~50 tokens/turno (300 vs 250) e não
> toca `MAX_RESPONSE_TOKENS` (16000, limite de resposta do servidor). Registrado
> como emenda nas specs [E8](../../specs/e8-stories.md) e
> [E9](../../specs/e9-contrato-de-uso-das-tools-stories.md).

A mudança é **editar constantes de texto** em `src/hooks/system.ts`
(`expansionParagraph`). Isso é código, mas não é lógica: nenhum branch, nenhuma
chamada, nenhum estado novo. `buildInstruction` continua pura e o hook continua
síncrono de uma chamada só.

**Parágrafo 2, texto aprovado e em produção:**

```text
Expanda quando o fato for load-bearing e o bloco não cobrir; senão use o bloco.
- memory_episode_facts (uuid de [ep=…]): fatos do episódio — 1º passo.
- memory_neighbors (uuid de [id=…]; limit ≤25, cursor de next_cursor): vizinhos — só p/ dependência.
- memory_episodes (uuids de [ep=…], até 5): texto do episódio — só p/ citação.
- recall (query; as_of, depth, entity_types): outra busca.
[ep=…] aceita até 5 uuids: 6+ é 422. Peça os mais relevantes.
```

As três decisões embutidas, e o porquê de cada uma:

1. **Ordem das linhas = ordem de uso.** `memory_episode_facts` **sobe para 1º**
   (hoje é 2º): irmãos de origem, 94% de domínio, ~250 tokens. `memory_neighbors`
   desce para 2º, com a qualificação "só p/ dependência" — porque 20% das arestas
   são de processo (`CO_ANALYZED_WITH`). `memory_episodes` fica em 3º, restrito a
   "só p/ citação": é o único que custa ~5.000 tokens.
2. **Gatilho nomeado.** Hoje é "Expanda pelas tools, com o id como chave" —
   que não diz **quando**. O texto novo diz: só quando o fato for load-bearing e
   o bloco não cobrir. Isso é o que impede a expansão de virar reflexo.
3. **Orçamento explícito.** "6+ é 422" foi **verificado no servidor vivo**
   (5 uuids → 200, 6 uuids → 422, uuid malformado → 422). Sem essa linha o
   modelo descobre o teto apanhando.

**Custo medido:** 925 chars com código e 804 sem, contra o teto novo de **1200**
(folga de **275**). Validado contra os pins de `e8_s2.test.ts` (`toolLine` exige
1 linha por tool; cada linha cita os campos do contrato; P3 não pode citar tool):
**0 falhas**. `instruction_mentions_next_cursor` e `instruction_cursor_mapping`
continuam verdes porque `memory_neighbors` mantém `cursor de next_cursor`.

**O teto:** era 1000 e foi para **1200** por decisão do dono, porque a folga de
75 chars sob o teto antigo não permitia evoluir a redação sem quebrar o CI. O pin
`assert.equal(INSTRUCTION_MAX_CHARS, 1200)` é contrato de teste
(`tests/e8_s2.test.ts`), não detalhe de implementação — mexer nele exige decisão
registrada, como esta.

#### 5.4 P1-alt — (defensável, não recomendada) expandir o top-1 no hook

Se o dono preferir automaticidade: expandir `episode-facts` do **top-1** e
anexar como um bloco menor ("contexto do episódio do fato principal"). Requisitos
mínimos: (a) só quando `score` for discriminante (**não** é hoje: vem 1.0);
(b) degradação silenciosa em timeout/erro (o bloco não pode falhar por causa
disso); (c) orçamento próprio, separado dos 6.144 dos fatos. Sem (a), expande o
item errado; sem (b), o p99 de 4 s vira turno sem memória nenhuma; sem (c),
competiria com os fatos pelo mesmo teto.

### P2 — (corrigida) `memory_episode_facts` é o 1º passo de expansão, e o ganho é de **cobertura**, não de preço

> **Correção da rev. 1.** A rev. 1 afirmou "p50 9,5 fatos ≈ 240 tokens, 2,4× mais
> barato que o texto do episódio". A medição sobre o **mesmo** episódio,
> recuperado por `recall` e expandido por `episode-facts`/`episodes`, dá
> **12 fatos / 992 chars** contra **4.250 chars** de texto: **~4,3×** mais barato
> (p50), não 2,4×. Os dois números da rev. 1 vinham de amostras diferentes
> (episódios arbitrários vs. episódios de fatos de topo) e por isso não formavam
> par. O número correto é o pareado: **~4,3×**.

O que a expansão entrega de **novo** (medido contra um bloco `recall(limit=15)`
já presente):

| Expansão | Fatos novos p50 | Tokens p50 | Observação |
|---|---|---|---|
| `episode-facts` do **top-1** fato (1 chamada) | **8–12** | ~250 | 0/19 consultas sem episódio; 0 casos de 0 fato novo |
| `episode-facts` dos episódios dos **top-5** (até 5 chamadas) | 47 | 2.630 | teto de 25 fatos por episódio corta |
| `neighbors` do **top-1** (1 chamada) | 12 | 810 | arestas `DEFINED_IN`/`REQUIRES`/`INCLUDES` |
| texto de `episodes` dos top-5 | — | 5.157 | pior por todos os lados (§2) |

Ou seja: o instrumento é bom — o problema é **quem** o aciona. A instrução já
lista a tool; falta dizer que ela é o **primeiro** passo de qualquer `[ep=…]`,
porque a rota é barata (~250 tokens) e a cobertura é alta (8–12 fatos novos por
chamada).

### P3 — (rejeitada) Injetar episódios junto com os fatos

Rejeitada por: 4,7–74,2× de volume por consulta, **nenhum knob de corte**
(memória recusa com 422, não trunca), orçamento síncrono saturado, e sinal
majoritariamente de assistant. Se algum dia for reconsiderada,
tem de ser **com** `max_tokens` explícito e degradação para "sem episódio" — o
que já é o pull.

### P4 — (rejeitada) Injetar um *resumo* do episódio

Não é grátis: exigiria sumarização no worker (LLM a mais por episódio, no
caminho de ingestão que hoje custa uma chamada `add_episode` por lote). YAGNI
até haver evidência de que `memory_episode_facts` não basta.

---

# PARTE 2 — Lote de ingestão sem a mensagem do user

## 6. Como o lote é montado hoje

`readBatch` lê **20 linhas de `message`** pela tupla `(time_created, id)`
(`db.ts:358-365`), e `shouldSend` conta **linhas lidas**, não mensagens com texto
(`batch.ts:86-88`). Só `user`/`assistant` com `part.text` viram mensagens do
corpo (`db.ts:330-332`).

Consequência medida no corpus A:

| Propriedade | Valor |
|---|---|
| linhas de `message` | 36.582 |
| linhas com `part.text` | 14.885 (**40,7%**) |
| razão `assistant:user` entre as renderizadas | **8,8 : 1** |
| mensagens renderizadas por janela de 20 linhas | p50 **8**, p90 14, máx 20 |
| janelas sem **nenhuma** linha `user:` | **873 / 1.462 = 59,7%** |

O próprio código já registra o fenômeno (`batch.ts:82-84`: "uma janela de 20
linhas costuma render ~2 mensagens no episódio"). O número atual é ~8 porque o
corpus mudou, mas a ordem de grandeza — **a maioria dos episódios não tem
`user`** — se confirma.

## 7. O contexto que o lote já recebe (e seu limite)

`add_episode` do graphiti **sempre** busca os **10 episódios anteriores** do
mesmo `group_id`/`source` com `valid_at <= reference_time`
(`graphiti.py:1144-1154`; `RELEVANT_SCHEMA_LIMIT = 10` em `search_utils.py:64`),
e o prompt de extração de arestas diz explicitamente: *"You may use information
from the PREVIOUS MESSAGES only to disambiguate references or support
continuity"* (`extract_edges.py:139`).

Medido no corpus B (linha do tempo **por projeto** — é a ordem real da janela),
para os **1.102** episódios sem `user`:

| Situação | Episódios | % |
|---|---|---|
| janela tem episódio **da mesma sessão com `user`** | 917 | **83,2%** |
| janela tem `user`, mas **só de outra sessão** | 157 | **14,2%** |
| janela **não tem nenhum `user`** | 28 | 2,5% |

Distância até o episódio anterior **da mesma sessão** com `user`: p50 **2**
episódios, p90 8, máx 10.

> **Achado central da Parte 2:** o problema não é "o lote não tem `user`".
> Em 83,2% dos casos o contexto do turno **está** a ≤10 episódios de distância,
> dentro da janela que o graphiti já usa. O problema é que essa janela é
> **global ao workspace**, não à sessão.

## 8. O defeito medido: poluição entre sessões

Linha do tempo **por projeto** (corpus B). É a ordem correta porque a janela é
`ORDER BY e.valid_at DESC LIMIT 10` dentro do `group_id` — e `valid_at` é o
`reference_time` do lote; o plugin não manda `saga`, então a janela atravessa
sessões. Contagem sobre **1.877** lotes com janela prévia:

| Composição da janela dos 10 episódios anteriores | Episódios | % |
|---|---|---|
| **100% da mesma sessão** | 376 | 20,0% |
| mista (mesma sessão + outras) | 1.199 | **63,9%** |
| **0% da mesma sessão** (só outras sessões) | 296 | **15,8%** |
| janela vazia | 6 | 0,3% |

Ou seja: em **15,8%** dos lotes o extrator recebe 10 episódios que **não têm
nenhuma relação de sessão** com o lote atual, e em **63,9%** recebe uma mistura.
Como o prompt manda usar `PREVIOUS MESSAGES` para desambiguar, isso é
**desambiguação com o projeto errado** — a fonte mais provável de fatos que
atribuem decisões à sessão errada.

**Agravante:** `saga` **não** resolve isto. O memtier repassa `saga`
(`memory.py:584`) e o graphiti cria `Saga`/`HAS_EPISODE`/`NEXT_EPISODE`, mas
`add_episode` chama `retrieve_episodes` **sem** `saga=` (`graphiti.py:1145-1151`)
— a janela de 10 continua sendo do `group_id` inteiro. O contorno real existe na
API (`previous_episode_uuids`, `graphiti.py:1055`), mas **o memtier não o
expõe** (`IngestBody` em `main.py:957-960` tem só `body`/`name`/`saga`).

## 9. O *prepend* proposto: custo medido

A proposta é, nos lotes sem `user`, prefixar a **última mensagem de user** com
`"{user message} [N mensagens assistant removidas] {demais mensagens}"`.

| Métrica | Valor |
|---|---|
| lotes que sofreriam prepend (corpus A) | **873** |
| bytes adicionados | p50 **+2.116**, p90 +7.399, p99 +17.867, máx +24.949 |
| volume total adicionado | **2,62 MB** = **+57%** sobre o corpus inteiro (**+204%** sobre o corpo dos lotes afetados) |
| **idade do âncora** no momento do lote | p50 **1.473 s (24 min)**, p90 5.567 s (93 min), máx **28.549 s (7,9 h)** |
| âncora com >1 h | **21,0%** dos lotes |
| âncora com >30 min | 43,5% |
| âncoras distintos | 247 |
| **âncoras reutilizados >1×** | **145 / 247 = 58,7%** (máx **21×**, média 3,53) |

Três problemas, todos medidos:

1. **Duplicação como evidência.** A mesma mensagem de user aparece em até 21
   episódios. O extrator vai re-extrair as mesmas relações em cada um; o
   `resolve_extracted_edges` faz dedup e embedding por par
   (`edge_operations.py:325-405`), mas paga embedding + LLM de resolução 21
   vezes pelo mesmo texto. E `valid_at` série duplicada distorce relações
   temporais.
2. **Staleness.** Em 21% dos casos a mensagem prefixada tem **mais de 1 hora**.
   A instrução do prompt manda usar `PREVIOUS MESSAGES` "só para desambiguar";
   injetar como **corpo do episódio** uma instrução de 2 h atrás promove a
   condição antiga a conteúdo atual — o oposto do que a janela de 10 existia
   para fazer.
3. **Não resolve o defeito real.** O prepend garante que "existe um `user` no
   corpo" (métrica de forma), não que existe **contexto da sessão certa**
   (métrica de conteúdo). Os 15,8% de janelas 100% alheias continuam alheias.

Do lado positivo: o prepend **não** estoura o limite de corpo. Máximo medido
com prepend: **25.169 bytes** (p99 18.642), contra
`MAX_INGEST_BODY_BYTES = 64 KB` (`memory.py:501`). O limite não é o obstáculo.

## 10. Propostas — Parte 2

### P5 — (recomendada) Lote alinhado a turno, com split que carrega o pedido do turno

Um turno começa na mensagem de `user`. Em vez de cortar a cada 20 **linhas**,
fechar o lote no **próximo `user`** (ou em `session.idle`/`drainAll`).

Medido (mesmo corpus A):

| Estratégia | Episódios | sem linha `user` | bytes p50 | bytes p90 | bytes p99 | máx | >64 KB |
|---|---|---|---|---|---|---|---|
| A) janela de 20 linhas (hoje) | **1.462** | 873 (**59,7%**) | 1.683 | 8.076 | 20.949 | 30.471 | 0 |
| B) alinhado a turno | **993** | **1 (0,1%)** | 2.740 | 11.488 | 26.376 | 37.122 | 0 |

Ganhos: **-32% de episódios** (menos chamadas `add_episode`, −32% de custo de
extração), 0,1% sem `user`, **zero duplicação de âncora**, **zero staleness**
(o `user` é o primeiro item por construção), e o corpo continua abaixo de 64 KB.

Custo/risco a tratar na spec, não escondido aqui:

- **Corte por dois eixos.** 13,0% dos turnos passam de 20 mensagens renderizadas
  (p50 4, p90 27, p99 149, máx **266**). Turno grande precisa split por linhas **e**
  limite de bytes. Nesse caso — e **só** nesse caso — o pedaço de continuação
  leva um cabeçalho curto com o pedido do turno. Isso é o prepend da §9 aplicado
  **na minoria** (13,0%) e **imediatamente** depois do `user` (idade ≈ 0), não a
  cada 20 linhas com âncora de 24 min.
- **Latência de disponibilidade.** O lote só fecha no próximo `user` ou em
  `session.idle`. A memória de um turno passa a entrar **no fim do turno**, não
  no meio. Como a ingestão já é assíncrona e posterior ao turno, o RAG do mesmo
  turno já não a via; o que muda é a janela do **próximo** turno.
- **Cursor.** O cursor continua por `(time_created, id)` sobre **linhas lidas**
  (ADR-008 intacto); muda só **onde** o lote fecha. Um turno incompleto não pode
  ser enviado e perdido — a decisão "fechar no `session.idle`" precisa ser
  explícita.
- **Idempotência.** `batchHash` muda de conteúdo para os mesmos ids; `sentBatchHashes`
  invalida os lotes antigos por hash. É migração de estado, não bug — precisa
  estar na spec.

### P6 — (complementar, exige memtier) Escopar os 10 episódios anteriores por sessão

Expor no ingest uma forma de a janela de contexto ser **da sessão**: (a) repassar
`previous_episode_uuids` ao `add_episode`, ou (b) fazer o `retrieve_episodes`
filtrar por `saga` quando `saga` vier preenchido. Ambos são mudança de memtier
(`main.py:957-960`, `memory.py:577-585`) e é o que remove os **15,8%** de janelas
alheias e baixa os 63,9% mistas.

**Custo:** mudança em outro repositório, exige ADR no memtier. Vale mesmo sem a
P5, e a P5 sem a P6 deixa 2,5% dos episódios sem `user` na janela.

### P7 — (rejeitada) Prepend sempre da última mensagem de `user`

Rejeitada pelos números da §9: duplicação em 58,7% dos âncoras (até 21×),
staleness p50 24 min e 21% acima de 1 h, **+57%** de volume, e **não** corrige o
defeito de sessão errada. É tratamento de sintoma com efeito colateral
mensurável.

### P8 — (rejeitada) Aumentar `batch_size` ou contar só mensagens com texto

Contar só as com texto (`shouldSend`) trava o gatilho numa janela sem texto —
está registrado em `batch.ts:78-84` e é comportamento pinado por teste. Aumentar
o número não muda a razão `assistant:user` (8,8:1) nem a poluição entre sessões.

---

## 11. Perguntas abertas

**Q1.** A P5 fecha o lote no próximo `user` **ou** em N linhas, o que vier
primeiro? A segunda opção preserva a latência de disponibilidade e reintroduz
uma fração dos lotes sem `user` (a medir com o split escolhido).

**Q2.** Um turno de até **266** mensagens renderizadas deve virar **1 episódio grande**
(até 37,1 KB, dentro do teto de 64 KB) ou **N episódios** com cabeçalho de
continuação? O primeiro preserva o contexto; o segundo limita o custo por
chamada de `add_episode` e o tempo de extração.

**Q3.** O que fazer com o turno **aberto** no `session.idle`? Enviar como lote
final (aceita corpo menor) ou descartar até o próximo `user` (perde a cauda da
sessão)? A decisão de perda de lote do ADR-007 permite as duas; a segunda perde
mais.

**Q4.** ~~A P1 cabe em `INSTRUCTION_MAX_CHARS=1000`?~~ **RESOLVIDA (2026-11-13):**
o teto subiu para **1200**. A redação medida é 925 com código e 804 sem, com 275
chars de folga. Decisão do dono na aprovação da P1; emenda registrada nas specs
E8 e E9.

**Q5.** Vale re-medir o `+N` (fatos com >1 episódio)? A RFC-003 fixou **12,1%**
(2026-10-30); a amostra de hoje dá **27/567 = 4,8%**. A diferença é corpus ou
regressão de dedup? Não muda a conclusão da Parte 1, mas muda a expectativa de
"quantas expansões o modelo precisa fazer".

**Q6.** A P6 (escopo por sessão) entra como pré-requisito da P5 ou em paralelo?
Sem ela, a P5 resolve 59,7%→0,1% de *presença* de `user` mas não toca os 15,8%
de *sessão errada*.

---

## 12. Reprodutibilidade

- **Lotes (corpus A):** reconstruir o corpo com a mesma regra de
  `reconstructContent` (`db.ts:299-343`): `part.type == "text"` e
  `text.trim() != ""`, juntando com `\n`; janela por
  `SELECT id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created, id`
  (`db.ts:361-365`), corte a cada 20 linhas, corpo `role + ": " + texto` unido
  por `\n\n`.
- **Alinhamento a turno (P5):** fechar o acumulador quando a próxima linha for
  `role == "user"`; último acumulador no fim da sessão.
- **Janela do graphiti:** `RELEVANT_SCHEMA_LIMIT = 10`
  (`graphiti_core/search/search_utils.py:64`), consulta em
  `graph_data_operations.py:129-135` (`e.group_id IN $group_ids`,
  `e.valid_at <= $reference_time`, `ORDER BY valid_at DESC LIMIT 10`),
  chamada em `graphiti.py:1144-1154`.
- **Episódios e fatos (corpus C):** `POST /v1/recall`
  (`{"workspace","program","query","limit"}`) → união de `episodes[]` dos fatos →
  `POST /v1/memory/episodes` (`uuids`, máx 5) e
  `POST /v1/memory/episode-facts` (`uuid`,`limit`). Amostra: 40–80 tópicos,
  100–200 episódios, 518–633 fatos únicos após dedup por `uuid`.
- **Telemetria (corpus D):** linhas `inject recall_ms=… received=… facts=…
  lines=… dropped=… injected_chars=…` de `/tmp/kilocode-graph-plugin.log`
  (3.479 linhas; filtrar `recall_ms > 0` deixa 1.951 reais — `recall_ms=0` é
  assinatura de mock nos testes, não do processo real).
- **Uso de tools:** `part.data LIKE '%"tool":"memtier_…"%'` no `kilo.db`,
  janela 2026-11-04 → 2026-11-12, denominador = `message` com
  `json_extract(data,'$.role') == 'user'` (299).
- **Teto e modo de falha das rotas de memória:** `budget.py`
  (`CHARS_PER_TOKEN=4` na linha 56, `MAX_RESPONSE_TOKENS=16_000` na linha 61,
  `enforce_wire_budget` levanta 422 na linha 94) — o corte por item só existe no
  caminho de **código**, não no de memória.
- **Limite de corpo:** `MAX_INGEST_BODY_BYTES = 64 * 1024`
  (`memory.py:501`, validado em `main.py:982-984`).
- **Leitura do banco:** sempre `mode=ro`/`immutable=1`; nenhuma escrita.

## 13. O que este RFC **não** propõe

- Não propõe mudar o que é injetado como **fato** (formato, `[id=…]`, `[ep=…]`,
  dedup de texto) — isso é a E9 e está fechado.
- Não propõe mexer no **cursor** nem na identidade de lote do ADR-008.
- Não propõe reescrever a extração do graphiti (`custom_extraction_instructions`,
  prompt) — se o objetivo for "menos fatos meta", isso é outra RFC, e a medição
  da §3 (28,0% dos fatos são sobre o próprio processo) a justificaria.

## Histórico de revisão

- **2026-11-13 — rev. 4 (decisão).** **Parte 1 aprovada e implementada.** O dono
  aprovou a §5.3: texto de gatilho "Expanda quando o fato for load-bearing e o
  bloco não cobrir; senão use o bloco", ordem `episode-facts` → `neighbors` (só
  dependência) → `episodes` (só citação) → `recall`, e aviso de orçamento
  (`6+ uuids` = 422). **`INSTRUCTION_MAX_CHARS` subiu de 1000 para 1200** por
  decisão explícita, porque a redação mede 925 e a folga de 75 não permitia
  evoluir o texto. Implementado em `src/hooks/system.ts` (`TRIGGER`,
  `EPISODES_BUDGET`, linhas reordenadas), pin migrado e 4 testes novos em
  `tests/e8_s2.test.ts` (37 pass, 0 fail). Emendas registradas em
  `specs/e8-stories.md` e `specs/e9-contrato-de-uso-das-tools-stories.md`. Q4
  resolvida. P1-alt (§5.4) **não** aprovada. Parte 2 (P5/P6) segue aberta.
- **2026-11-13 — rev. 3.** P1 §5.3 virou **especificação executável**: o texto
  exato do parágrafo 2 (925 chars com código, folga 75) foi escrito e
  **validado contra os 26 pins de `e8_s2.test.ts` com 0 falhas**; o teto de 422
  em 6 uuids foi verificado no servidor vivo (5→200, 6→422). Corrigida a
  moldura "não altera código": a entrega **é** edição de `system.ts`, mas de
  **texto**, sem lógica nova. Registrado o custo real: a folga do teto cai de
  222 para 75 chars.
- **2026-11-13 — rev. 2.** Correções pedidas na revisão do dono, todas medidas:
  (1) **P2 estava errado**: "9,5 fatos ≈ 240 tokens, 2,4× mais barato" vinha de
  duas amostras diferentes; o par correto (mesmo episódio) é **12 fatos / 992
  chars vs 4.250 chars de texto = ~4,3×** mais barato. (2) **P1 ficou explícito
  sobre o que NÃO propõe**: não há expansão automática no hook; a recomendação é
  manter o `recall` e mudar só a instrução. (3) A variante automática (expandir
  `episode-facts` do top-1) foi medida e virou **P1-alt**: +54% de chars
  (748→1.155 tokens), 1.905 ms p50, mas o p99 de 3.598 ms do `recall` já não
  deixa folga — e o `score` do `recall` vem 1.0, então "top-1" não é
  discriminação. (4) **`memory_neighbors` justificado por precisão**: mesmo
  volume de fatos novos que `episode-facts` (12), mas 80% de domínio contra 94%,
  porque arestas como `CO_ANALYZED_WITH` ligam narração de processo. Não é passo
  obrigatório — é o passo 2 quando a pergunta é de dependência.
- **2026-11-13 — rev. 1.** Primeira versão. Duas hipóteses medidas contra o
  corpus real. Conclusões: (a) não injetar episódios — 4,7–74,2× de volume por
  consulta, sem campo de orçamento na rota (memória 422, nunca trunca), sinal
  p50 de 9,7% de `user`; o pull já existe e já é usado (2,34% das mensagens de
  user); a ordem de expansão é `episode-facts` → `neighbors` (só dependência) →
  `episodes` (só proveniência), por **precisão** (94% vs 80% de fatos de
  domínio), não por preço — os dois custam o mesmo; (b) o defeito do lote não é
  ausência de `user` (83,2% cobertos pela janela de 10 do graphiti), é
  **poluição entre sessões** (15,8% de janelas 100%
  alheias, 63,9% mistas) — e o prepend proposto piora (58,7% de âncoras
  duplicados até 21×, staleness p50 de 24 min, +57% de volume). Recomendadas
  P1/P2 (pull com gatilho e ordem) e P5 (lote alinhado a turno), com P6
  (escopo por sessão, exige memtier) em paralelo.
