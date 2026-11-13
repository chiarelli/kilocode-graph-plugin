# RFC-005 — Episódios no RAG injetado e contexto do lote de ingestão

**Status:** **aberto — Parte 1 implementada; Parte 2 especificada e revisada
(rev. 11); implementação da Parte 2 pendente.**
A §5.3 (texto de expansão + teto `INSTRUCTION_MAX_CHARS` 1000→1200) foi aprovada
pelo dono em 2026-11-13 e está em `src/hooks/system.ts`. Na Parte 2, o dono fixou
a intenção (**memória de projeto, não de sessão**) e apontou o risco de
idempotência na migração por turnos; a rev. 5 corrige a §8 e detalha a idempotência (§10.2).
**P6 rebaixada** (a janela de 10 é do projeto e isso é desejado). A P5 está
**especificada** (§10.1): `batch_size` conta mensagens com conteúdo, turno abre no
primeiro `user` com conteúdo, split entre mensagens, cabeçalho completo do
pedido, **cap default 60**. **Q8 e Q9 fechadas na rev. 10**; a derivação é a
[`E4-S7`](../../specs/e4-s7-lote-alinhado-a-turno-stories.md) (S7a–S7e).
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
   `user`. O defeito real é a **ausência de âncora no próprio lote**, não a
   janela: ela é do `group_id`, isto é, **do projeto** — e essa é a intenção
   declarada (memória de projeto, não de sessão). Medido: só **1,6%** dos lotes
   têm sessão estrangeira **concorrente** (±15 min); a idade do contexto
   estrangeiro é p50 **64 min** (p90 58 h, 82% em menos de 1 dia). O *prepend*
   proposto cria três problemas novos: a mesma mensagem de user viraria evidência
   em até **21 episódios** (58,7% dos 247 âncoras; média 3,53), o âncora tem
   mediana de **24 min** (p90 93 min; **21% acima de 1h**) e adiciona
   **+2,62 MB**, que é **57%** do volume atual do corpus. A correção que ataca a
   causa é **lote alinhado a turno**: **0,1%** dos episódios ficam sem `user`
   (contra **48,0%**), *sem* duplicação, *sem* staleness e **−23,6% de episódios**
   para o extrator (2.088 → 1.595 no banco inteiro).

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
| **B** | mesmo banco, **300 sessões**, linha do tempo **por projeto** (`session.project_id → project.worktree`) | composição da janela de 10 episódios do graphiti (§8) |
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

**`batch_size` conta LINHAS de `message`, não mensagens.** O `LIMIT ?` de
`readBatch` incide sobre a tabela `message` (`db.ts:361-365`), e `shouldSend`
compara esse número de linhas com `batch_size` (`batch.ts:86-88`). Só
`user`/`assistant` com `part.text` viram mensagens do corpo (`db.ts:330-332`);
as demais linhas **consomem a cota sem produzir conteúdo**.

> **Por que 60% das linhas lidas não têm texto.** No `kilo.db` real o
> assistente grava **uma linha de `message` por passo**, e a maioria dos passos
> não tem `part.text`: 28.057 mensagens de `mode: "code"` e apenas 10.389 com
> texto (63% sem texto); `task-decomposer`, 83% sem; `ask`, 78% sem. Não é
> defeito do plugin — é a forma do banco de origem.

Consequência medida **no banco inteiro** (599 sessões, 36.916 linhas; substitui
o corpus A da rev. 3):

| Propriedade | Valor |
|---|---|
| linhas de `message` | **36.916** |
| linhas com `part.text` | 14.693 (**39,8%**) |
| mensagens com texto por janela de 20 linhas | p50 **6**, p90 14, p99 19, máx 20, média **6,7** |
| **cota desperdiçada** (linhas lidas sem texto) | **22.223 = 60,2%** |
| janelas com **zero** conteúdo | **120** (descartadas sem gerar episódio) |
| janelas com **≤2** mensagens de conteúdo | **577 = 26,3%** |
| janelas enviadas sem nenhuma linha `user` | **996 / 2.072 = 48,1%** |
| razão `assistant:user` entre as renderizadas | **~9,7 : 1** |

### 6.1 A fatia não perde conteúdo — mas fragmenta o turno

Medido, para responder à pergunta "já perdemos conteúdo na fatia de
`batch_size`?":

| Pergunta | Resposta medida |
|---|---|
| alguma mensagem **com texto** fica fora de todos os lotes? | **Não.** 14.699 de 14.699 aparecem em algum lote enviável (0 fora) |
| janelas com zero conteúdo são descartadas? | Sim, 120 — mas não há conteúdo nelas para perder |
| o fatiamento perde conteúdo? | **Não.** O cursor avança sobre linhas lidas e a janela seguinte continua |

O problema da fatia não é perda, é **coesão**:

| Sintoma | Valor |
|---|---|
| lotes enviados | 2.072 |
| lotes que **começam no meio de um turno** | **1.387 = 66,9%** |
| lotes que **terminam em `assistant`** (turno cortado) | 1.800 = 86,9% |
| lotes cujo turno final **continua** no lote seguinte | **1.304 = 62,9%** |
| turnos partidos em **>1 lote** | **590 / 1.589 = 37,1%** (p90 3 lotes, p99 13, máx **22**) |
| turnos inteiros em 1 lote | 999 = 62,9% |
| lotes que misturam **>1 turno** | 507 = 24,5% |
| lotes sem `user` que começam no meio do turno | **996 / 996 = 100%** |

A ligação com o sintoma da §7 é exata: **todo** lote sem `user` começa no meio de
um turno. Não são dois problemas, é um: o corte por 20 linhas atravessa a
fronteira do turno, e o `user` que abriu o turno ficou no lote anterior.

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

> **Achado central da Parte 2 (corrigido em 2026-11-13):** o problema não é
> "o lote não tem `user`", e **não** é "o contexto vem do projeto errado". Em
> 83,2% dos casos o contexto do turno **está** a ≤10 episódios de distância,
> dentro da janela que o graphiti já usa — e essa janela é do `group_id`, que
> **é o projeto**. Como a intenção declarada é memória de **projeto** (a
> ingestão é assíncrona, então memória de sessão não ficaria disponível a tempo),
> contexto de outras sessões do mesmo projeto é **característica desejada**, não
> defeito. O problema real é mais estreito: o lote não carrega a própria âncora,
> e **1,6%** dos lotes têm sessão estrangeira ativa ao mesmo tempo — aí sim o
> extrator pode confundir "quem pediu o quê".

## 8. A janela de contexto: característica, não defeito

> **Correção de 2026-11-13.** Esta seção nasceu (rev. 1–4) como "poluição entre
> sessões" e concluía que 15,8% dos lotes recebiam *"desambiguação com o projeto
> errado"*. **Estava errado.** A janela é `ORDER BY e.valid_at DESC LIMIT 10`
> dentro do `group_id`, e `group_id = {programa}--{workspace}`
> (`iam.py:3358-3365`): a janela é **do projeto**. Sessões diferentes do mesmo
> projeto são exatamente o que a intenção declarada pede — memória completa do
> projeto, não da sessão, porque a ingestão é assíncrona e memória de sessão não
> ficaria disponível a tempo. Mantida a medição; corrigida a interpretação.

Linha do tempo **por projeto** (corpus B), **1.595** lotes com janela prévia
(6 sem janela). Recomputado em 2026-11-13:

| Composição da janela dos 10 episódios anteriores | Lotes | % |
|---|---|---|
| **100% da mesma sessão** | 454 | 28,5% |
| mista (mesma sessão + outras) | 920 | **57,7%** |
| **0% da mesma sessão** (só outras sessões) | 221 | **13,9%** |

O que separa "contexto útil de projeto" de "risco de confusão" não é a proporção
de sessões estrangeiras, é a **concorrência temporal**:

| Métrica (lotes com sessão estrangeira na janela) | Valor |
|---|---|
| lotes com sessão estrangeira na janela | 71,5% (1.141 / 1.595) |
| lotes com sessão estrangeira **ativa no mesmo momento** (±15 min) | **1,6%** (25 / 1.595) |
| lotes com sessão estrangeira ativa em ±60 min | 3,6% (57) |
| idade do episódio estrangeiro | p10 **13 min**, p50 **64 min**, p90 3.511 min (58 h) |
| episódios estrangeiros com < 1 dia | **82,4%** |

Leitura: a janela de 10 entrega **histórico recente do mesmo projeto**, quase
sempre de minutos a horas atrás. É a memória de projeto funcionando. O risco real
é estreito — **1,6%** dos lotes, onde duas sessões do mesmo projeto rodam ao
mesmo tempo e o extrator pode atribuir a decisão à sessão errada. Não é motivo
para escopar a janela por sessão (ver P6).

### 8.1 Por que o `saga` não escopa a janela (e não deve)

O plugin **nunca envia `saga`**: 0 ocorrências em `src/` e `tests/`. A cadeia
existe e é fiel até o último elo, onde para:

| Camada | Comportamento | Veredito |
|---|---|---|
| Plugin | não envia `saga` | correto — nunca prometeu |
| Memtier (borda) | `IngestBody.saga` (≤256 chars, `main.py:960`) → `queue.py:197` | correto |
| Memtier (worker) | repassa `saga` a `ingest_episode` (`worker.py:476`) | correto |
| Memtier (use case) | `add_episode(..., saga=saga_name)` (`memory.py:584`) | correto |
| graphiti-core | cria `SagaNode` + `HAS_EPISODE` + `NEXT_EPISODE`, grava first/last | **grava, não lê** |
| graphiti-core | `add_episode` chama `retrieve_episodes()` **sem `saga=`** (`graphiti.py:1144-1151`) | **elo quebrado** |
| graphiti-core | `retrieve_episodes(saga=…)` **já implementado** (`graph_data_operations.py:96-139`, `falkordb/.../episode_node_ops.py:240+`) | pronto, não usado |

Isto é limitação do **graphiti-core 0.30.2**, não bug do plugin nem do memtier.
Dois contornos existem na API e não são expostos pelo memtier:

- `previous_episode_uuids` (`graphiti.py:1053`) — permite passar a janela exata;
  `IngestBody` não o expõe (só `body`/`name`/`saga`).
- `saga=` no `retrieve_episodes` — implementado, basta repassar de
  `add_episode`; não depende do cliente.

**Sob a intenção declarada, isto não deve ser "consertado".** Escopar por sessão
trocaria 1,6% de risco por perda do contexto de projeto em 71,6% dos lotes. O
`saga` hoje é metadado de escrita: custa escrita, não rende recuperação. O
`recall` filtra **só** por `group_id` (`memory.py:476`) — o `saga` não participa
da recuperação.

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
   corpo" (métrica de forma), não que o lote carregue a **própria âncora**
   (métrica de conteúdo). Ele reintroduz uma âncora velha — p50 24 min, 21% acima
   de 1 h — em vez de fechar o lote no `user` que de fato abriu o turno.

Do lado positivo: o prepend **não** estoura o limite de corpo. Máximo medido
com prepend: **25.169 bytes** (p99 18.642), contra
`MAX_INGEST_BODY_BYTES = 64 KB` (`memory.py:501`). O limite não é o obstáculo.

## 10. Propostas — Parte 2

### P5 — (recomendada) Lote alinhado a turno, com split que carrega o pedido do turno

Um turno começa na mensagem de `user`. Em vez de cortar a cada 20 **linhas**,
fechar o lote no **próximo `user`** (ou em `session.idle`/`drainAll`).

Medido no **banco inteiro** (599 sessões, 36.877 linhas de `message`; substitui
o corpus A da rev. 3):

| Estratégia | Episódios | sem `user` | bytes p50 | p90 | p99 | máx | >64 KB |
|---|---|---|---|---|---|---|---|
| A) janela de 20 linhas (hoje) | **2.088** | **48,0%** | 2.358 | 11.064 | 22.273 | 43.206 | 0 |
| B) alinhado a turno (cap 60) | **1.595** | **0,1%** (1 de 1.595) | 4.388 | 13.235 | 22.273 | 35.366 | 0 |

Ganhos: **−23,6% de episódios** (menos chamadas `add_episode`), 0,1% sem `user`,
**zero duplicação de âncora**, **zero staleness** (o `user` é o primeiro item por
construção), e o corpo continua abaixo de 64 KB. O 0,1% é **1** sessão que começa
sem `user` — não há o que alinhar.

> **Definição de "lote" (fixada, porque muda o número).** Lote = janela de **20
> linhas** consecutivas a partir do cursor, avançando de 20 em 20, contando só as
> **enviáveis** (≥1 mensagem com conteúdo) — a semântica de `readBatch` com
> `batch_size = 20`. Uma versão anterior desta tabela usou 2.070 lotes e **59,7%
> sem `user`**: aquele número **não se reproduz** sob esta definição e vinha de
> contar também lotes vazios no denominador de outra forma. Os valores acima são
> os re-medidos em 2026-11-13 (snapshot: 37.153 linhas, 602 sessões).

Custo/risco a tratar na spec, não escondido aqui:

- **Corte governado por LINHAS, não por mensagens.** `readBatch` lê linhas com
  `LIMIT batch_size`. A distribuição por turno é muito diferente nos dois eixos:

  | por turno | p50 | p90 | p99 | máx | > 20 |
  |---|---|---|---|---|---|
  | linhas lidas | **10** | 45 | 252 | **470** | **27,5%** |
  | mensagens com texto | 4 | 17 | 101 | 261 | 8,3% |

  São **27,5%** dos turnos acima de 20 linhas — não os 13,0% da rev. 3 (corpus A,
  só as 120 sessões mais longas). Turno grande precisa split por linhas **e**
  limite de bytes. Nesse caso — e **só** nesse caso — o pedaço de continuação
  leva um cabeçalho curto com o pedido do turno. Isso é o prepend da §9 aplicado
  **na minoria** e **imediatamente depois do `user`** (idade ≈ 0), não a cada 20
  linhas com âncora de 24 min.
- **Latência de disponibilidade.** O lote só fecha no próximo `user` ou em
  `session.idle`. A memória de um turno passa a entrar **no fim do turno**, não
  no meio. Como a ingestão já é assíncrona e posterior ao turno, o RAG do mesmo
  turno já não a via; o que muda é a janela do **próximo** turno.
- **Cursor.** O cursor continua por `(time_created, id)` sobre **linhas lidas**
  (ADR-008 intacto); muda só **onde** o lote fecha. Um turno incompleto não pode
  ser enviado e perdido — a decisão "fechar no `session.idle`" precisa ser
  explícita.
- **Idempotência — ver §10.2.** O cursor é a defesa primária e **não** muda com
  a estratégia: migrar não reingere nada. O `batchHash` é defesa secundária e
  **precisa** ser fortalecido sob turnos (medido: 42 episódios afetados por
  colisão, maior grupo 4, 16 de 19 grupos cross-session).

### 10.1 [DECIDIDO em 2026-11-13] Especificação do lote alinhado a turno

Decisões do dono nesta data, todas com medição de apoio (§6.1, §10.3):

1. **`batch_size` passa a contar mensagens COM CONTEÚDO**, não linhas de
   `message`. "Com conteúdo" é exatamente o critério de `readBatch`
   (`db.ts:417-419`): `content !== ""` depois de `reconstructContent` — isto é,
   `part.type === "text"` com `text.trim()` **mais** o marcador
   `[session compacted]` do assistente em `mode: "compaction"`. Tudo o mais
   (`tool`, `reasoning`, `step-start`, `patch`, `file`) não conta.
   No banco real: **14.717 contam, 22.237 não**.
2. **O turno abre na primeira mensagem de `user` COM CONTEÚDO.** Um `user` sem
   texto (4,2%: 67 de 1.590 — slash-commands e controle) **não** abre turno novo
   e não serve de âncora. Ele permanece dentro do turno corrente.
3. **O lote fecha** ao encontrar o próximo `user` com conteúdo (fronteira de
   turno), **ou** ao acumular `batch_size` mensagens com conteúdo, **ou** em
   `session.idle`/`drainAll` (turno aberto).
4. **O split nunca corta dentro de uma mensagem.** Corta sempre entre
   mensagens. A mensagem entra inteira ou vai inteira para a fatia seguinte.
5. **A fatia de continuação leva o pedido do turno no topo**, com o texto
   **completo** da `user` que abriu o turno — não truncado. Truncar em 200 chars
   cobriria só 23,4% dos casos (o p50 das mensagens de `user` é 419 bytes).
   A fatia começa na mensagem imediatamente após o corte.
6. **`batch_size` = teto de mensagens com conteúdo por episódio**, default
   **60**. Não é mais leitura por vez nem limiar de gatilho (ver 6a).
   Justificativa do valor em §10.3.

**Precisões obrigatórias (2026-11-13, revisão do desenho):**

- **6a. `batch_size` muda de SIGNIFICADO, e só isso: de "quantas linhas ler da
  sessão" para "quantas mensagens com conteúdo cabem num episódio".**
  Hoje o mesmo número serve a dois papéis: limiar de gatilho (`shouldSend(rows >=
  batch)`, `routine.ts:198`) e tamanho do lote. Na P5 o primeiro papel
  **desaparece** — quem decide enviar é a fronteira de turno — e o segundo
  permanece, com o objeto trocado: máximo **por episódio**, não por leitura.

  | | hoje | P5 |
  |---|---|---|
  | significado | quantas linhas ler da sessão | quantas mensagens com conteúdo cabem num episódio |
  | papel | limiar de gatilho **e** tamanho do lote | **só** tamanho máximo |
  | quem manda enviar | `rows >= batch` | fronteira de turno |

  **Por que o papel de limiar precisa sair:** **91,0%** dos turnos têm menos de
  20 mensagens de conteúdo (p50 = **4**). Mantido o limiar, esses turnos
  esperariam `session.idle` para sair, e a memória do turno entraria muito depois
  do fim do turno — o oposto do que a P5 busca. `session.idle`/`drainAll`
  continua fechando o turno **aberto**.

  **Releitura enquanto o turno está aberto (custo real):** sem cursor a avançar
  dentro do turno, cada `message.updated` reavalia o turno inteiro. Medido:
  **55,3×** de amplificação (2.047.013 leituras para 36.988 linhas). Duas saídas
  para a spec: (a) aceitar — SQLite local é barato; (b) cache em memória do turno
  aberto por sessão, reavaliando só as novas. A (b) é a correta e **precisa estar
  na spec**; não é brinde.
- **6b. O cursor NÃO pode ultrapassar a `user` de fronteira.** Para saber que a
  fronteira chegou, a leitura precisa **espiar** a próxima `user`. Hoje o cursor
  avança em toda linha lida (`db.ts:413`: `last = {…}` antes do `continue`).
  Se a espiada avançar o cursor, a `user` de fronteira é **perdida para sempre**
  (o próximo lote começa depois dela). A leitura precisa separar **janela lida**
  de **faixa consumida**: o cursor para na última linha do lote fechado, não na
  última linha espiada.
- **6c. Toda fatia de continuação repete o cabeçalho, inclusive a 2ª, 3ª…**
  O pior turno gera 5 fatias; sem repetir o cabeçalho em todas, as fatias 2+ não
  têm o pedido do turno. Custo já medido em §10.3 (+1.013 KB no total).

**Efeito medido (banco inteiro, 1.535 turnos com conteúdo, 2.088 episódios hoje):**

| cap | turnos fatiados | episódios | redução vs. hoje | continuações |
|---|---|---|---|---|
| 20 | 133 (8,7%) | 1.861 | −10,9% | 326 (17,5%) |
| 40 | 72 (4,7%) | 1.651 | −20,9% | 116 (7,0%) |
| **60** | **43 (2,8%)** | **1.595** | **−23,6%** | **60 (3,8%)** |

Com cap 60, **97,2% dos turnos nunca são fatiados**; o pior turno (261
mensagens) gera 5 fatias. O cabeçalho completo custa **+1.013 KB** no total
(contra os 2,62 MB do prepend rejeitado na §9) e o corpo máximo fica em
**35.366 bytes**, abaixo de `MAX_INGEST_BODY_BYTES = 64 KB` (o teto de fatia de
48 KB nunca chega a cortar neste corpus).

> **Correção de medição (2026-11-13).** A versão anterior desta tabela dizia
> 1.525 turnos e `−10,6% / −20,7% / −23,4%` contra uma base de **2.070**
> episódios. A base de 2.070 vinha da definição de lote que **não** batia com a
> semântica do código (janelas enviáveis de 20 linhas = **2.088**), e o corpo
> máximo de 20.229 B não incluía o cabeçalho em todas as fatias. Os valores acima
> são re-medidos sob a definição única.

**Testes que a P5 invalida (levantados por leitura do código, não por execução):**

| teste | por que quebra |
|---|---|
| `s3_owner_example_63_20` (`tests/ingest.test.ts:1334`) | fixture `genMsgs` alterna user/assistant ⇒ **32 turnos de 2 mensagens**, não "3 lotes de 20 + 1 de 3". O exemplo do dono descreve a janela por linhas; a P5 o substitui. |
| `s3_remainder_5` (`:1353`) | 5 mensagens alternadas ⇒ 3 turnos, não 1 lote de 5 |
| `batch_threshold` (`:197`) e `ingest_once_below_threshold` (`:435`) | pinam o **portão** por limiar, que a regra 6a remove |
| `ingest_once_sends_at_threshold` (`:412`) | idem |

Não é regressão: é mudança de contrato. Os testes precisam ser **reescritos para
o novo contrato**, não apenas ajustados nos números — e a fixture `genMsgs`
(user/assistant alternados) deixa de ser representativa, porque no banco real a
razão é ~9,7:1 e o turno tem p50 4 mensagens de conteúdo.

**Consequência de implementação (não é detalhe livre):** contar mensagens com
conteúdo exige **ler além do `LIMIT`** até acumular o cap ou encontrar a
fronteira. O `readBatch` atual faz uma query com `LIMIT` fixo e avança o cursor
em toda linha lida (`db.ts:361-365`); a P5 exige paginação interna. Custo medido:
p50 **21** linhas escaneadas por episódio, p90 111, máx 516, média **45,9**. É
uma mudança estrutural, não um ajuste de constante.

### 10.2 Idempotência na migração: cursor é a verdade, hash é reforço

Levantado pelo dono em 2026-11-13: *"se for usado turnos, esse mecanismo seria
quebrado e projetos já existentes poderiam ter mensagens reingeridas?"*

**Não. O hash nunca foi o mecanismo principal.** Quem impede reler é o cursor:

- `readBatch` lê `WHERE session_id = ? AND (time_created > ? OR (...))`
  (`db.ts:361-365`) e **nunca** relê linha já coberta pelo cursor.
- O cursor é por `(time_created, id)` — **independente do agrupamento**. Ele não
  sabe se o lote tem 20 linhas ou um turno. Trocar a estratégia **não move o
  cursor**.
- `batchHash = djb2(role\0content)` (`batch.ts:31-39`) não inclui ids nem
  sessão; é prova de idempotência para **releitura**, não para reagrupamento.

**Migração — resíduo medido:**

| Métrica | Valor |
|---|---|
| sessões que migram (já têm cursor) | 217 |
| mensagens pendentes após o cursor antigo | p50 6, p90 16, máx 19, total 1.534 |
| cauda antes do próximo `user` | p50 5, p90 14, máx **19** |
| 1º lote pós-migração **sem** `user` | 210 de 217 |

O resíduo é de uma vez, ≤19 mensagens por sessão, e cai no mesmo caminho de
código que a P5 já exige (lote de continuação com cabeçalho). **Não há
reingestão de lote já enviado.**

**O que está fraco de fato (e já está fraco hoje):** colisão do hash sob turnos.
Contagem sobre lotes **enviáveis**:

| chave | episódios | grupos colididos | episódios afetados | maior grupo |
|---|---|---|---|---|
| conteúdo só, 20 linhas (hoje) | 2.088 | 14 | 32 | 4 |
| **conteúdo só, turno (cap 60)** | 1.595 | **19** | **42 (2,6%)** | **4** |
| sessão + ids de borda, turno | 1.595 | **0** | 0 | 0 |
| sessão + todos os ids, turno | 1.595 | **0** | 0 | 0 |

Com hash só de conteúdo, **41 dos 42 episódios colididos seriam pulados em
silêncio** (perda, não duplicação — o modo de falha é o inverso do que se teme).
Os grupos são **conversas curtas repetidas** ("Responda APENAS: OK", "diga OK",
"Pode commitar"), e **16 dos 19 grupos são cross-session** — exatamente o que o
`sessionId` na chave elimina.

> **Correção de medição (2026-11-13).** Uma versão anterior desta tabela dizia
> **108 lotes afetados, 20 grupos, maior grupo 66** (`assistant: [session
> compacted]`). Aquele número foi obtido tratando `assistant` em
> `mode: "compaction"` como **abridor de turno** — definição que a P5 **não** usa
> (o turno abre no primeiro `user` **com conteúdo**). Sob a definição oficial os
> afetados são **42** e o maior grupo é **4**. A conclusão não muda (o hash de
> conteúdo perde episódios em silêncio e `session+ids` elimina a colisão), mas o
> problema é **2,6× menor** do que se registrou.

**Plano, em ordem de custo:**

1. **Não tocar no cursor.** Ele é a garantia de não-reingestão.
2. **Versionar a estratégia** no `graph-ingest.json`: campo
   `strategy: "lines20-v1" | "turn-v1"`. Hashes de estratégias diferentes não se
   comparam; o campo torna a migração auditável.
3. **Fortalecer a chave** para `session\0firstId\0lastId\0role\0content…`.
   Medido: **0 colisões**. São ~3 linhas em `batch.ts:31-39` + pin em
   `tests/ingest.test.ts:168-175`.
4. **Registrar no ADR-008** que cursor e hashes vivem no **mesmo arquivo**
   (`state.ts`): corromper o estado zera os dois, portanto o hash nunca protegeu
   contra reset de estado. Se essa proteção for desejada, é um **ledger de ids**
   separado — custo medido: 64 KB (2.000 ids), 161 KB (5.000), 473 KB (histórico
   inteiro), contra os 90 KB atuais do arquivo de estado.

### 10.3 Por que o cap default é 60 (e não 20)

A curva satura. Medido, cap = mensagens com conteúdo por episódio:

| cap | turnos fatiados | episódios | continuações | chunks no pior turno |
|---|---|---|---|---|
| 20 | 132 (8,7%) | 1.850 | 325 (17,6%) | 14 |
| 40 | 72 (4,7%) | 1.641 | 116 (7,1%) | 7 |
| **60** | **43 (2,8%)** | **1.585** | **60 (3,8%)** | 5 |

De 40 para 60 o ganho é modesto em episódios (−56) mas as continuações caem
quase pela metade (116 → 60), e o custo do cabeçalho cai na mesma proporção. Acima
de 60 o retorno é marginal: o maior turno do corpus tem 261 mensagens, então
sempre existirá um resíduo de fatias.

**Por que não cap 20:** gera **5,4×** mais continuações (325 contra 60) para um
ganho de episódios 2,2× menor (−10,6% contra −23,4%). Como cada continuação
carrega o cabeçalho completo e substitui parte do contexto por uma repetição, o
custo por episódio sobe.

**Por que não ilimitado:** 43 turnos produzem 5 fatias no pior caso; sem cap o
corpo ainda caberia em 64 KB (máx medido 37,3 KB), mas cada `add_episode` pagaria
extração de até 261 mensagens de uma vez, com risco de timeout e de diluição do
sinal — o mesmo argumento da §9 contra o episódio-monólito.

**Sensibilidade:** o resultado é estável para o critério de fronteira. Com
"qualquer `user`" o cap 60 dá 1.650 episódios (−20,3%); com "`user` com
conteúdo" (a regra decidida), 1.585 (−23,4%). A diferença de 65 episódios vem dos
67 `user` sem texto, espalhados por 1.591 turnos.

### P6 — (rebaixada a "não recomendada") Escopar os 10 episódios anteriores por sessão

Expor no ingest uma forma de a janela de contexto ser **da sessão**: (a) repassar
`previous_episode_uuids` ao `add_episode`, ou (b) fazer o `retrieve_episodes`
filtrar por `saga` quando `saga` vier preenchido. Ambos são mudança de memtier
(`main.py:957-960`, `memory.py:577-585`) e reduziria só os **1,6%** de lotes com
sessão estrangeira concorrente — ao custo de descartar o contexto de projeto em
**71,6%** dos lotes.

**Custo:** mudança em outro repositório, exige ADR no memtier.

> **Rebaixada em 2026-11-13.** A premissa da rev. 1–4 era que as janelas de
> "outras sessões" eram poluição. Não são: a janela é do `group_id`, isto é,
> **do projeto**, e a intenção declarada é memória de **projeto** — porque a
> ingestão é assíncrona, e memória de sessão não ficaria disponível a tempo.
> Medido: apenas **1,6%** dos lotes têm sessão estrangeira **concorrente**
> (±15 min), contra **71,6%** de lotes que recebem contexto útil de outras
> sessões do mesmo projeto (§8). Escopar por sessão resolveria 1,6% ao custo de
> descartar o contexto de projeto em 71,6%. **Não vale.**

Se ainda se quiser atacar o resíduo de 1,6%, a via barata é **outra**, sem
mudança de memtier: a P5 já faz o lote carregar a própria âncora (`user`), o que
reduz a dependência da janela de 10 de 100% dos lotes para uma minoria. Depois da
P5, re-medir; com âncora própria presente, a janela vira reforço, não fonte
primária de contexto.

### P7 — (rejeitada) Prepend sempre da última mensagem de `user`

Rejeitada pelos números da §9: duplicação em 58,7% dos âncoras (até 21×),
staleness p50 24 min e 21% acima de 1 h, **+57%** de volume, e **não** corrige o
defeito de sessão errada. É tratamento de sintoma com efeito colateral
mensurável.

### P8 — (rejeitada) Aumentar `batch_size` ou contar só mensagens com texto

Contar só as com texto (`shouldSend`) trava o gatilho numa janela sem texto —
está registrado em `batch.ts:78-84` e é comportamento pinado por teste. Aumentar
o número não muda a razão `assistant:user` (8,8:1) nem faz o lote carregar a
própria âncora — que é o que a P5 corrige.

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

**Q6.** ~~A P6 (escopo por sessão) entra como pré-requisito da P5?~~
**RESOLVIDA (2026-11-13):** a premissa estava errada. A janela é do **projeto**
(`group_id`), o que é intenção declarada, e só **1,6%** dos lotes têm sessão
estrangeira concorrente. A P6 foi rebaixada a não recomendada (§10/P6). A P5
resolve a âncora no próprio lote **sem** P6.

**Q7.** ~~Qual estratégia de corte governa o split quando o turno excede
`batch_size`?~~ **RESOLVIDA (2026-11-13):** cap por **mensagens com conteúdo**,
default **60**, com split entre mensagens e cabeçalho completo do `user` do
turno. Especificação na §10.1; justificativa em §10.3.

**Q8.** ~~Migrar o hash para `session+ids+content` (§10.2) antes ou depois da
P5?~~ **RESOLVIDA (2026-11-13): junto com a P5, na mesma story de estado.**
Uma migração só: `strategy` versiona `lines20-v1 → turn-v1`, o cursor é
**preservado** e `sentBatchHashes` é **limpo** na troca (não por causa de
colisão entre as funções, mas para o arquivo não carregar 5.000 hashes mortos).
Como o cursor é independente do agrupamento, limpar não reingere nada.
Spec: [`specs/e4-s7`](../../specs/e4-s7-lote-alinhado-a-turno-stories.md) S7b.

**Q9.** ~~O que acontece com o turno aberto que nunca recebe `user` novo?~~
**RESOLVIDA (2026-11-13): flush por idade, default 30 min.** Medido: **43,6%**
de todo o conteúdo do corpus está no **último turno** de cada sessão (599
turnos), e **96,7%** desses têm <60 mensagens de conteúdo — não saem por teto.
O achado que decide: **`session.idle` não é observável no `kilo.db`** — 0
ocorrências em **586.461** eventos persistidos (`event.type`), embora
o SDK o defina e o `TRIGGER-INGESTAO` tenha medido 1. Depender dele é apostar num
sinal que ninguém consegue demonstrar.

| flush | turnos fechados cedo (não-finais) |
|---|---|
| 15 min | 103 (**11,1%**) |
| **30 min** | **41 (4,4%)** |
| 60 min | 21 (2,3%), mas até 1 h de cauda |

O silêncio real de fim de turno é p50 **2,7 min**, p90 **16,6**, p99 140,4 — o
p90 abaixo de 30 min é o que torna o corte prematuro raro. Antes da P5, **176 de
599** últimos turnos (29,4%) disparam por `>=20 linhas` e deixariam de disparar.
Spec: [`specs/e4-s7`](../../specs/e4-s7-lote-alinhado-a-turno-stories.md) S7d.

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

- **2026-11-13 — rev. 11 (revisão adversarial: números re-medidos).** Três lentes
  adversariais sobre a spec [`E4-S7`](../../specs/e4-s7-lote-alinhado-a-turno-stories.md)
  encontraram **dois números que não se reproduziam** e três furos de desenho.
  **Números:** (a) "**59,7%** dos lotes sem `user`" era **48,0%** — a definição de
  lote não estava escrita e o denominador incluía lotes vazios de forma
  inconsistente; (b) o hash "**108 episódios / maior grupo 66**" só se reproduzia
  tratando `assistant` em `mode: "compaction"` como **abridor de turno**, o que a
  P5 **não** faz — sob a definição oficial são **42 episódios / 19 grupos / maior
  grupo 4**, e **16 dos 19 grupos são cross-session**. Também corrigidos: turnos
  partidos 37,1% → **42,0%** (p99 14, máx **24**), base de episódios 2.070 →
  **2.088**, cap 60 → **1.595** episódios (**−23,6%**), e um **erro de sinal** na
  tabela de caps (mostrava redução onde o cálculo era aumento). **Desenho:** o
  `last` da decisão 6 (só conteúdo) criava **deadlock** com cauda só-de-tool
  (`messages: []`, `last: null`, `rows > 0` para sempre) — passa a incluir a cauda;
  o teto e a fronteira coincidindo faziam `more` **mentir** — a fronteira vence; o
  turno **herdado** da migração saía sem pedido — o cursor **recua ao abridor**;
  e `closed`×`more` ganhou as **3 combinações válidas**. Duas decisões novas
  (11, 12) e uma revisão da 10 (bytes, não chars; cabeçalho que estoura 64 KB).
  Spec e stories reescritas; nenhuma conclusão da P5 mudou.
- **2026-11-13 — rev. 10 (spec derivada; Q8/Q9 fechadas).** A Parte 2 virou a
  spec [`specs/e4-s7-lote-alinhado-a-turno-stories.md`](../../specs/e4-s7-lote-alinhado-a-turno-stories.md)
  (S7a–S7e). **Q8**: o hash migra **junto** com a P5 (cursor preservado, hashes
  limpos na troca de `strategy`). **Q9**: **flush por idade, 30 min** — decisivo
  porque `session.idle` **não aparece** nos 586.461 eventos do `kilo.db` (0
  ocorrências) e **43,6%** do conteúdo está no último turno de cada sessão.
  Medições novas: corpo do episódio (cap 60 + cabeçalho) p50 **4.309** bytes, máx
  **35.366**, **0** acima de 64 KB; teto de 48 KB nunca chega a cortar; custo de
  releitura **9,9× hoje → 55,4×** com turno (**5,58×**), mas **10–248 linhas por
  evento** (sub-milissegundo) rejeita o cache em memória; fixture 1:1 `genMsgs`
  invalidada (mundo irreal de 32 turnos em 63 msgs).
- **2026-11-13 — rev. 9 (semântica de `batch_size`).** Corrigida uma imprecisão da
  rev. 8: `batch_size` **não deixa de existir** — muda de significado, de
  "quantas linhas ler da sessão" para **"teto de mensagens com conteúdo por
  episódio"** (default 60). O que cai é apenas o papel de **limiar de gatilho**,
  porque 91,0% dos turnos têm <20 mensagens de conteúdo e ficariam presos até o
  `session.idle`. Novo custo medido: **55,3× de amplificação de leitura**
  (2.047.013 leituras para 36.988 linhas) enquanto o turno está aberto, porque
  não há cursor a avançar; a spec precisa decidir entre aceitar ou manter cache
  em memória do turno aberto.
- **2026-11-13 — rev. 8 (precisões do desenho).** Revisão do dono sobre as
  regras da P5 revelou duas contradições internas, agora registradas como 6a–6c
  na §10.1: (a) **o portão por limiar sai** — manter `shouldSend` faria **91,0%**
  dos turnos esperarem `session.idle`, porque o turno mediano tem 4 mensagens de
  conteúdo; (b) **o cursor não pode ultrapassar a `user` de fronteira** — a
  espiada para detectar a fronteira não pode avançar o ponteiro, senão a própria
  `user` é perdida; (c) **toda fatia repetitiva leva o cabeçalho**, não só a
  primeira. Documentados os **4 testes que a P5 invalida** (`s3_owner_example_63_20`,
  `s3_remainder_5`, `batch_threshold`, `ingest_once_below_threshold`): a fixture
  `genMsgs` (user/assistant 1:1) deixa de representar o corpus real (~9,7:1).
  Nova **Q9** sobre turno aberto que nunca fica idle.
- **2026-11-13 — rev. 7 (desenho da P5 decidido).** O dono fechou as regras da
  Parte 2: **`batch_size` conta mensagens com conteúdo** (critério exato do
  `readBatch`: `content !== ""`, incluindo o marcador `[session compacted]`);
  **o turno abre no primeiro `user` com conteúdo** (4,2% dos `user` não têm
  texto e não servem de âncora); **o split nunca corta dentro de uma mensagem**;
  a continuação leva o **pedido do turno completo** no topo; **cap default 60**.
  Especificação na **§10.1**, justificativa do cap na **§10.3**. Corrigida a
  medição da rev. 6: a contagem anterior (1.584 episódios) descartava as
  mensagens vazias antes de detectar a fronteira; com a linha do tempo completa o
  cap 60 dá **1.585 episódios (−23,4%)** e 60 continuações. Q7 resolvida.
- **2026-11-13 — rev. 6 (semântica da fatia).** Esclarecido, com medição, que
  `batch_size` conta **linhas de `message`**, não mensagens: 60,2% das linhas
  lidas não têm `part.text` (o Kilo grava uma linha por passo do assistente;
  `mode: "code"` tem 63% sem texto). **A fatia não perde conteúdo** — 14.699 de
  14.699 mensagens com texto aparecem em algum lote. O defeito real é
  **coesão**: 66,9% dos lotes começam no meio de um turno, 86,9% terminam em
  `assistant`, 37,1% dos turnos são partidos em >1 lote (p90 3, máx **22**) e
  **100%** dos lotes sem `user` começam no meio do turno. Isso liga §6 a §7: não
  são dois sintomas, é um só. Nova §6.1.
- **2026-11-13 — rev. 5 (correção de premissa + idempotência).** O dono corrigiu
  a intenção: **memória de projeto, não de sessão** (a ingestão é assíncrona;
  memória de sessão não ficaria disponível a tempo). Isso derruba a conclusão da
  §8 da rev. 1–4: a janela de 10 é do `group_id` — **do projeto** — e o que eu
  chamei de "desambiguação com o projeto errado" é contexto desejado. Medições
  novas: **1,6%** dos lotes com sessão estrangeira concorrente (±15 min); idade
  do contexto estrangeiro p50 64 min, 82% em <1 dia; 13,9% de janelas 100%
  estrangeiras (não 15,8%). **P6 rebaixada** a não recomendada. Detalhada a
  cadeia do `saga`: plugin não envia → memtier repassa fielmente → graphiti
  **grava mas não lê** (`retrieve_episodes` chamado sem `saga=`), e o filtro
  **já existe** na lib (`graph_data_operations.py:96-139`). Limitação do
  graphiti-core 0.30.2, não bug de plugin nem de memtier. Números da P5
  refeitos no banco inteiro: **−23,3%** de episódios (não −32%), 0,3% sem `user`
  (não 0,1%), e o eixo do split é **linhas** (27,5% dos turnos > 20), não
  mensagens renderizadas (13,0% era corpus A). Nova seção sobre idempotência (hoje §10.2):
  o cursor — não o hash — é a defesa primária e não muda com a estratégia, logo
  **migrar não reingere nada**; o hash sob turnos tem 42 episódios afetados (maior
  grupo 66, `[session compacted]`) e deve ser reforçado para
  `session+ids+content` (0 colisões). Q6 resolvida; Q7/Q8 abertas.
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
  ausência de `user` (83,2% cobertos pela janela de 10 do graphiti), e **não** é
  "contexto de outra sessão": a janela é do `group_id`, isto é, **do projeto**, o
  que é a intenção declarada. O resíduo real é estreito — **1,6%** dos lotes com
  sessão estrangeira concorrente (±15 min), contra **71,6%** que recebem
  contexto útil. O prepend proposto é a pior correção (58,7% de âncoras
  duplicados até 21×, staleness p50 de 24 min, +57% de volume). Recomendadas
  P1/P2 (pull com gatilho e ordem) e P5 (lote alinhado a turno: **−23,3%** de
  episódios, 0,3% sem `user`). **P6 rebaixada**: escopar por sessão trocaria
  1,6% de risco por perda de contexto de projeto em 71,6% dos lotes.
