# E4-S6 — Seleção de sessões no CLI de ingestão (`--ingest`)

**Data:** 2026-11-13 (revisão 3, mesma data)

**Fonte:** `src/cli.ts` (implementação atual de `--ingest`: header 10-21,
`parseArgs` 98-167, `runIngestSessions` 276-373) · `src/ingest/db.ts`
(`lookupSessionScope` 459, `sessionBelongsToWorkspace` 516, `listWorkspaceSessions`
560, `coerceEpoch` 629) · `src/ingest/routine.ts` (`ingestOnce` 161, `runIngest`
283) · [`specs/e4-stories.md`](e4-stories.md) (a rotina de ingestão, E4-S1..S5,
base sobre a qual esta story atua) · [`specs/e3a-s6-stories.md`](e3a-s6-stories.md)
e [`specs/e9-contrato-de-uso-das-tools-stories.md`](e9-contrato-de-uso-das-tools-stories.md)
(formato desta série) · [`docs/adr/007`](../docs/adr/007-gatilho-da-ingestao.md)
(o `kilo.db` é a fonte de verdade) · [`docs/adr/008`](../docs/adr/008-idempotencia-e-cursor.md)
(cursor por identidade) · [`docs/adr/010`](../docs/adr/010-fonte-do-kilo-db.md)
(de onde vem o banco)

**Depende de:** E4-S1..S5 (implementadas) · `src/ingest/routine.ts` (`runIngest`,
`drainAll`) · o schema real do `kilo.db` (`session.time_created`,
`session.time_updated`)

**Protocolo:** **sem tracer bullet**. Nenhuma camada externa nova é atravessada —
o caminho **CLI → `runIngestSessions` → `runIngest` → `POST /v1/ingest`** já está
provado de ponta a ponta pelo `--ingest --all` (E4-S3/S5). `resolveIngestTargets`
é um **contrato interno novo** (S6b), ainda inexistente no código — o que se prova
aqui é a fase de resolução ("validar TUDO antes de agir") encaixada entre o CLI e
a rotina já provada, e é por isso que a S6b pede um teste que prova a ausência de
escrita de estado em execução rejeitada. Marcadores `TODO(tracer-bullet):`
previstos: **zero**.

**Stories:** três, coesas e em cadeia (S6a → S6b → S6c). S6a muda o tipo de
`CliArgs.ingest` e a gramática; S6b introduz a resolução tudo-ou-nada e a ordem;
S6c fecha docs. S6a **preserva** a semântica antiga (ação parcial) até S6b trocar
a fase de resolução — o comportamento só muda no ponto em que a resolução nasce,
e os dois commits podem ser revisados juntos se preferido.

**Sem ADR.** As decisões aqui são de **superfície de CLI** (gramática, códigos de
saída, ordem de chamadas, atomicidade de log). Não mudam contrato persistido,
protocolo do memtier nem o cursor do ADR-008 — e nenhuma delas inverte uma decisão
anterior. Ficam registradas nesta spec, como a E9 fez.

**Status:** **especificado, não implementado.**

**Ambiente de dev:** `bun run typecheck` · `npm test`
(`node --test "tests/**/*.test.ts"`).

**Baseline medido antes da story (2026-11-13):** `npm test` = **748 testes, 717
pass, 31 skip, 0 fail**; `bun run typecheck` limpo.

**Definição operacional de baseline/delta (obrigatória no fechamento):**
`delta = (pass_after − pass_before)`; testes **novos** e testes **migrados** são
contados **separadamente**; **skips não contam como pass**. O fechamento (S6c)
exige `bun run typecheck` limpo e `rg "TODO\(tracer-bullet\)" src/` = 0, além do
delta reportado nessas unidades.

---

## Problema

O CLI manual de ingestão hoje aceita exatamente dois modos: **um id por flag,
repetível**, ou **todas as sessões do workspace**.

```
node src/cli.ts --workspace <dir> --ingest <id> [--ingest <id2> ...]
node src/cli.ts --workspace <dir> --ingest --all
```

Três defeitos concretos, medidos por leitura de `parseArgs`:

1. **Lista por espaço não funciona, silenciosamente.** `--ingest a b c` consome
   só `a`; `b` e `c` caem no ramo final do laço (`cli.ts:155`,
   "flags desconhecidas são ignoradas"). O usuário pede três sessões, recebe uma,
   e **exit 0** — sem aviso. É o pior tipo de defeito: sucesso falso.
2. **Não há como pedir "as mais recentes".** O caso de uso mais comum — depois de
   uma sessão longa, ingerir as últimas N sessões deste workspace — exige abrir o
   `kilo.db` ou copiar ids à mão. `--all` reingere tudo (custo de worker).
3. **Lote misto tem ação parcial.** Com `--ingest <própria> --ingest <alheia>`, a
   alheia é recusada com log, a própria é drenada, **exit 0**
   (`cli.ts:339-345`). Não há como o operador exigir "ou tudo, ou nada".

Além disso, a ordem de ingestão **não é garantida**: para ids explícitos a ordem
é a do argv (`cli.ts:306`, `[...new Set(ingest.ids)]`). Ingerir fora da ordem
cronológica distorce a resolução de entidades do memtier, que é sensível à ordem
temporal dos episódios. Esse é o ponto que o requisito do dono fixa: **sempre da
mais antiga para a mais nova**, qualquer que seja o seletor.

---

## Decisões de design fixadas nesta decomposição

Mudá-las exige registrar o porquê no commit.

### 1. Gramática

```
--ingest <id> [<id> ...]       # 1+ ids separados por espaço; a flag é repetível
--ingest recent                # 1 sessão: a criada mais recentemente (≡ recent~1)
--ingest recent~3              # as 3 sessões mais recentes NO TOTAL (a mais nova + as 2 anteriores)
--ingest --all                 # todas as do workspace (inalterado)
```

- Após `--ingest`, consomem-se **todos** os tokens consecutivos até o próximo que
  comece com `--` (ou até o fim do argv). É a correção do defeito 1.
- Um token que casa `^recent$` ou `^recent~\d+$` é **seletor**; qualquer outro
  token é **id de sessão**.
- Um token que comece com `recent` mas **não** case a forma válida
  (`recent~`, `recent~abc`, `recent~-1`, `recent~3x`) é **erro**, não id — e esse
  erro tem **precedência sobre a busca por id** (§9). Sem isso, um erro de
  digitação viraria "sessão não existe", que é uma mensagem enganosa.
- **Limitação declarada:** um id de sessão real que comece com `recent` não pode
  ser selecionado por esta gramática (seria interpretado como seletor inválido).
  Ids do Kilo são `ses_*`, então a colisão **não ocorre hoje**; fica registrada
  como limitação, não como impossibilidade lógica. A alternativa `id:<token>`
  (prefixo explícito) é **fora de escopo** (§Fora de escopo).
- `--ingest --all` (o `--all` na posição do valor) continua valendo como atalho,
  preservando o contrato atual.
- **A forma `--ingest=<valor>` (com `=`) é ERRO de parse**:
  `--ingest não aceita a forma --ingest=<valor>; use --ingest <valor>`. Hoje ela
  cai no ramo de flag desconhecida e é **silenciosamente descartada** — a forma
  com `=` deve ser explicitamente rejeitada em qualquer posição do argv, para que
  o defeito da classe "sucesso falso" não resucite por outra porta.
- `--all` encerra a lista: um token solto **depois** dele
  (`--ingest --all ses_x`) é **erro** (`token inesperado após --all: ses_x`), não
  um id ignorado. É a mesma classe do defeito 1 — nada pode cair em silêncio.
- **Token vazio/branco:** **dentro** da janela do `--ingest` ⇒ erro
  (`session_id vazio`); **fora** da janela ⇒ **ignorado**, comportamento
  inalterado de passthrough do hook (o script repassa `"$@"`; `cli.ts:155`).
- **Tokens que começam com um único `-`** (ex.: `-a`) **são ids** dentro da
  janela (não casam o guard `--*`). **Um `--` solto e `---all`** terminam a
  janela do `--ingest` (começam com `--`) e, fora dela, são flags desconhecidas
  **ignoradas** — com uma exceção: `---all` não é o `--all`, não ativa lote.
- Tokens avulsos fora de `--ingest` continuam ignorados (o script do hook
  repassa `"$@"`; `cli.ts:155`). Isso é intencional e fica **inalterado**.

### 2. `recent~N` — janela (leitura TOTAL, sem contradição)

- **`N` é o número TOTAL de sessões** na janela. **`recent` ≡ `recent~1`** (1
  sessão: a mais nova). **`recent~3` = as 3 mais recentes** (a mais nova + as 2
  anteriores = 3 sessões no total).
- **`recent~0` é ERRO de parse**, como `recent~-1`, `recent~abc`, `recent~` e
  `recent~3x`: `N` deve ser inteiro seguro **≥ 1** (validado com
  `Number.isSafeInteger` **antes de qualquer uso** — a preocupação de overflow de
  `count + 1` é obsoleta sob esta leitura, pois a janela é `slice(-count)`).
- `N` maior que o disponível ⇒ **clamp** (usa o que existe) com aviso; não é
  erro. Pedir `recent~9` num workspace com 2 sessões é intenção legítima.
- Workspace **sem** sessões ⇒ erro (exit 2). Não há janela vazia válida.
- A janela é **`listWorkspaceSessions(...).slice(-count)`** sobre a lista já
  ascendente — as `count` sessões mais novas, devolvidas em ordem
  antiga → nova (§4).

> Esta leitura **TOTAL** substitui a revisão 1, que era **autocontraditória**:
> o §1 dizia "recent~3 = as 3 mais recentes", o §2 dizia "total = N + 1" e o
> critério de aceite 3 dizia "até 3". Fica a leitura TOTAL em **todos** os
> pontos, inclusive no `BACKLOG.md`.

### 3. Chave de recência e de ordenação: `time_created`

**Decisão:** `session.time_created` define tanto *quem é recente* quanto *a ordem
de ingestão*. Uma chave só.

Rationale: a ordem de ingestão existe para preservar a **cronologia do
conteúdo**, porque o memtier resolve entidades na ordem em que os episódios
chegam. `time_created` é o início real da conversa; `time_updated` é a última
atividade. Uma sessão criada há 3 dias e retomada hoje contém mensagens de 3 dias
atrás — colocá-la em **último** (por `time_updated`) faria essas mensagens
antigas entrarem no grafo depois das de uma sessão nova, quebrando a cronologia.
`time_created` ASC mantém a coerência e é a convenção já usada por
`listWorkspaceSessions` (`db.ts:612`), portanto `--all` não muda.

> **Alternativa registrada, não escolhida:** "recente = última atividade"
> (`time_updated`). Se o dono a quiser, muda em dois pontos que **devem** mudar
> juntos (`listWorkspaceSessions` e `lookupSessionScope`), e a ordem do `--all`
> passa a ser por atividade. Custo de uma coluna; risco de cronologia acima.

### 4. Ordem de ingestão: sempre da mais antiga para a mais nova

**Requisito do dono.** Vale para os **três** seletores, sem exceção:

| seletor | ordem |
|---|---|
| ids explícitos | `time_created ASC`, desempate `id ASC` (argv ignorado para a ordem; o argv só ordena os **erros**, §9) |
| `recent[~N]` | subconjunto de `listWorkspaceSessions` já ascendente ⇒ `slice(-count)` |
| `--all` | `listWorkspaceSessions` (inalterado) |

O comparador vira uma função exportada (`compareSessionsOldestFirst`) e é o
**único** ponto de ordenação — `listWorkspaceSessions` passa a usá-lo também.
**Requisito de comparador:** deve ser um comparador **próprio** — devolve `0`
quando `time_created` e `id` são iguais (a versão inline atual devolve `1`
qualquer coisa em empate de id, o que confunde `Array.sort` estável e impede
asserções de sinal). Um comparador que nunca devolve `0` não é um comparador.

### 5. Seletores mutuamente exclusivos — TODAS as combinações

`ids`, `recent[~N]` e `--all` são **mutuamente excludentes** (decisão do dono).
**Todas** as combinações inválidas são enumeradas e rejeitadas com exit 2:

| combinação inválida | exemplo |
|---|---|
| ids + recent | `--ingest ses_a --ingest recent` |
| ids + all | `--ingest ses_a --ingest --all` |
| recent + all | `--ingest recent --ingest --all` |
| ids + recent + all | `--ingest ses_a recent --all` |
| `--all` duas vezes | `--ingest --all --all` · `--all --ingest --all` |
| `recent` duas vezes | `--ingest recent recent~2` |

- **`--all` repetido é ERRO** (`--ingest aceita apenas um --all`), por
  consistência com o `recent` duplicado — nota: isso torna a *segunda* metade do
  teste atual `parseArgs_ingest_all` (`--all --ingest --all` ⇒ ok) um **erro**
  na forma nova; o teste migra.
- **Acumulação cruzada** (`--ingest a --ingest recent`) é erro de exclusividade:
  a flag repetida acumula tokens, e o conjunto acumulado contém dois seletores.
- Representação: **união discriminada**, não três campos soltos. Torna o estado
  inválido **inexpressável** — o parse não consegue produzir `ids + all`:

```ts
export type IngestSelection =
  | { kind: "ids"; ids: string[] }
  | { kind: "recent"; count: number }   // count = TOTAL de sessões (>= 1)
  | { kind: "all" };
```

### 6. Tudo-ou-nada

**Decisão do dono.** A resolução é uma **fase separada e completa** antes de
qualquer efeito:

- Qualquer id inexistente ⇒ exit 2, **zero** chamadas a `runIngest`.
- Qualquer id de outro workspace ⇒ exit 2, **zero** chamadas.
- Nenhum alvo elegível ⇒ exit 2, **zero** chamadas.
- **"Zero elegível" é só sobre o SELETOR**: workspace vazio para `--all`/`recent`,
  ou todos os ids inválidos. **Sessão vazia NÃO é "zero elegível"**: sessão
  encontrada, pertencente ao workspace e com **0 mensagens** é **SUCESSO** —
  drenada, `rows=0`, exit 0, contada no resumo (`sessões=`).
- **Falha de abertura do `kilo.db`** ⇒ exit `1` (comportamento atual,
  `cli.ts:296-301`).
- **Falha de leitura durante a resolução** é **indistinguível** de "sessão não
  existe" nesta camada: `lookupSessionScope` engole o erro e devolve
  `found:false` por desenho fail-closed (`db.ts:504-506`), e `listWorkspaceSessions`
  devolve `[]` (`db.ts:613-615`). Portanto mapeia para exit 2 com a mensagem de
  "não existe / nenhuma sessão". É uma **limitação declarada**, não um bug novo;
  distinguir exigiria mudar o contrato de `db.ts` (fora de escopo).
- **A pré-validação NÃO lê NEM escreve o arquivo de estado.**
  `.kilo/graph-ingest.json` só é tocado dentro de `runIngest` (via
  `ingestOnce` → `loadState`/`saveState`); um estado **corrompido** continua
  sendo tratado **apenas** ali (reset registrado da rotina, comportamento
  existente) e **não** é remapeado para exit 2. A resolução nunca o abre.
- **Precedência de erro (dois níveis — verificado empiricamente no código atual):**
  - **Erro inline** (token branco `session_id vazio`, `recent~N inválido`, forma
    `--ingest=<valor>`, `--ingest` sem valor) é detectado **durante o laço** e
    **vence** o `--workspace`. Evidência: `parseArgs(["--ingest",""])` ⇒
    `--ingest exige um session_id`, não `--workspace é obrigatório`.
  - **Erro de fim de parse** é detectado **depois** do laço e **perde** para o
    `--workspace`, que é checado primeiro no fim. São exatamente três: `!workspace`,
    exclusividade de seletores (mais de um presente) e `--all` sem `--ingest`.
  - **`recent` duplicado e `--all` duplicado são INLINE** (o algoritmo os detecta
    dentro do laço) e, portanto, **vencem** o `--workspace` — como qualquer erro
    inline. Não os classifique como "fim de parse".
  O teste `parseArgs_ingest_workspace_error_wins` usa exclusividade (fim de
  parse); `parseArgs_ingest_inline_error_beats_workspace` usa `recent~0` (inline).

Consequência de projeto: **a guarda por item sai do laço de ingestão**
(`cli.ts:339`) e passa a ser pré-condição da lista. O laço fica sem recusa
parcial — o contador `recusadas` desaparece do resumo. O ramo morto
"nenhum session_id informado" (`cli.ts:307-314`) fica **inalcançável** após a
nova gramática (`--ingest` com 0 tokens é erro de parse) e é **deletado** na
S6b: `--all`/`recent` vazios usam **só** a mensagem "nenhuma sessão".

"Zero chamadas" também significa **zero escritas de estado**:
`.kilo/graph-ingest.json` não é tocado — as chamadas a `saveState` estão
**dentro de `ingestOnce`**, invocado por `runIngest` (`routine.ts:212,226,251`),
e ele não chega a ser chamado.

### 7. Atomicidade de log no abort (nova, explícita)

"Zero efeito" no abort significa **nada disso acontece**: nenhum `runIngest`,
nenhum `saveState`, **nenhuma linha de sucesso** ("sessão drenada"), **nenhuma
linha de resumo** ("concluído"). O que **é permitido E exigido** no abort:

- exatamente **um `log` + um `reportError` por erro agregado** (mesma mensagem
  nos dois canais, como hoje);
- **nada no stdout** — `reportError` vai para stderr e `log` para o arquivo.

Se o arquivo de estado **já existia**, ele deve permanecer **byte-idêntico**
(conteúdo e mtime) após um abort. O teste que prova isso é não-vacuum (S6b).

### 8. Ciclo de vida do backend no abort (nova, explícita)

A resolução roda **dentro do bloco `try` existente** de `runIngestSessions`, de
modo que o `finally { provider.close() }` continua executando quando a resolução
devolve `ok:false`. Se **`provider.get()`** em si falha, mantém-se o comportamento
atual (`return 1`, `cli.ts:296-301` — nada a fechar). Para que o ciclo seja
**observável em teste**, o wrapper sobre `deps.ingestBackend` passa a delegar
`close` ao backend injetado (hoje é `close: () => {}`, `cli.ts:289-290`), e um teste prova que o
`close` do backend falso é chamado numa seleção rejeitada.

### 9. Erros agregados, não fail-fast — com ordem e dedupe definidos

- Se **vários** ids forem inválidos, todos os motivos são reportados (um por
  linha) numa única execução. O exit code é o mesmo (2). Um erro por vez
  obrigaria o operador a corrigir em N tentativas.
- **Dedupe acontece ANTES da validação**, exato e **case-sensitive**
  (`ses_A ≠ ses_a`), preservando a ordem da **primeira ocorrência** no argv.
- **Um id inválido duplicado emite UM erro** (uma entrada dedupeada, um motivo).
- **Vários erros saem na ordem de primeira ocorrência no argv** — um `log` + um
  `reportError` por id errado dedupeado (§7).

### 10. Dedupe com `Set`

Ids repetidos são deduplicados **antes** da resolução, preservando a primeira
ocorrência como chave. Como a ordem final é por `time_created`, o efeito do
dedupe é só remover chamadas duplicadas a `runIngest` (e o `locked`/`pendingDrain`
da rotina nunca vê o mesmo id duas vezes na mesma passada). O dedupe é provado
**no nível da chamada** (CLI) e do `ResolveResult` (targets) — ambos.

### 11. `time_created` disponível sem query nova — com coerção PARITÁRIA

`lookupSessionScope` já faz `SELECT ... FROM session ... WHERE s.id = ?`
(`db.ts:471-474`). Ele passa a projetar também `s.time_created AS time_created` e
a devolver `SessionScope.timeCreated: number` (`0` quando ausente). Consequência:

- a resolução dos ids explícitos **não** faz query adicional;
- **não** há query nova com `IN (...)` — os fakes de teste existentes
  (`fakeBackend("FROM session")`) continuam reconhecendo a forma da query;
- **`coerceEpoch` passa a ser EXPORTADA de `db.ts`** (hoje é privada,
  `db.ts:629`) e **`listWorkspaceSessions` passa a usar
  `coerceEpoch(r.time_created) ?? 0`** no lugar do check inline
  `typeof === "number"` (`db.ts:606-608`). Sem isso um timestamp como **string
  numérica** (`"7"`) viraria `0` no caminho de listagem (`--all`/`recent`) mas
  `7` no caminho de ids explícitos — a mesma sessão ordenaria diferente conforme
  o seletor. **A coerção deve ser IDÊNTICA nos dois caminhos**, com teste de
  string numérica nos DOIS.

### 12. Pertencimento puro (`scopeBelongsToWorkspace`) — regra inalterada

- Nova função **pura** `scopeBelongsToWorkspace(scope, workspaceDir)`: pula
  candidatos vazios e usa o **mesmo** `resolve` + `isPathInside`
  (`db.ts:523-533`), sobre um escopo já lido.
- `sessionBelongsToWorkspace(backend, id, dir)` **mantém a assinatura atual** e
  passa a delegar a ela — os **6 testes `scope_belongs_*`/`scope_rejects_*` existentes
  (`tests/ingest.test.ts:1586-1623`) continuam compilando sem mudança**.
- O chamador único de hoje (`cli.ts:339`) **deixa de existir**: é substituído
  pela pré-validação em `targets.ts` (não "nenhum chamador migra").
- Na listagem, o `LIKE` SQL é apenas **pré-filtro conservador**; a decisão final
  é o `isPathInside` em JS (`db.ts:601-604`). A regra de fronteira para
  worktrees secundárias (`project_directory`) permanece **exatamente** a mesma.
- **Caso órfão:** sessão `found` mas com **zero âncoras não-vazias** ⇒
  `false` (mapeia para "não pertence"), documentado e com teste.

### 13. Interação com `--mode`/`--source` (nova, explícita)

`--mode` e `--source` continuam sendo **parseados** (validação de valor
inalterada), mas são **IGNORADOS para a coleta** quando `--ingest` está presente:
o curto-circuito existente (`if (args.ingest) return runIngestSessions(...)`,
`cli.ts:234-236`) é **preservado** — o CLI ingere **somente sessões, nunca
código**, na mesma execução. O resumo de ingestão **não** ganha campo `source`.

### 14. Clamp e rótulo do resumo (canal e canonicalização)

- **Clamp/notes vão para o stdout** (via `reportLine`) **e para o arquivo de
  log; nunca para stderr; exit 0**.
- **Canonicalização do rótulo:** `count === 1` ⇒ rótulo **`recent`**, seja qual
  for a grafia (`recent`, `recent~1`, `recent~01`); caso contrário
  `recent~<Number(count)>` (`recent~007` ⇒ `recent~7`).
- Linha de resumo: `ingest cli: concluído (seleção=<label> sessões=<n>
  lotes_enviados=<n> rows=<n> job_id=<id>)`, com
  `label` ∈ `ids=<n>` | `recent` | `recent~<N>` | `all`.

### 15. Concorrência cross-process: FORA DE ESCOPO (declarada)

Duas execuções `--ingest` **concorrentes não são serializadas**: não existe
trava de ingestão **entre processos** (a `withWorkspaceLock` da rotina é
in-process). A escrita de estado é **last-writer-wins**; a garantia "mais antiga
→ mais nova" vale **dentro de uma única invocação**, não entre invocações
concorrentes. Registrada como risco (§Riscos) e fora de escopo (§Fora de
escopo); nenhuma trava nova é adicionada nesta story.

---

## Stories

**Arquivos tocados (previsto):**

| arquivo | natureza | story |
|---|---|---|
| `src/ingest/targets.ts` | **novo** — `IngestSelection` (S6a) e `resolveIngestTargets` (S6b) | S6a, S6b |
| `src/cli.ts` | `parseArgs` (gramática) e `runIngestSessions` (fase de resolução) | S6a, S6b, S6c |
| `src/ingest/db.ts` | `SessionScope.timeCreated`, `compareSessionsOldestFirst`, `scopeBelongsToWorkspace`, `coerceEpoch` exportada | S6b |
| `tests/cli.test.ts` | parse (S6a): **24 linhas** (3 migram, 19 novas, 2 passam) · runtime (S6b): **21 linhas** (4 migram, 1 reescreve, 12 novas, 3 passam) | S6a, S6b |
| `tests/ingest.test.ts` | **7 linhas**: 4 novos (`scope_lookup_time_created`, `scope_lookup_time_missing`, `scope_belongs_pure`, `list_time_created_numeric_string`) + 3 linhas de regressão | S6b |
| `tests/targets.test.ts` | **novo** — **19 testes** de resolução e comparador | S6b |
| `tests/e2e/test_e2e_ingest.test.ts` | **intocado** — deve permanecer verde (regressão, §E2E) | — |
| `src/README.md`, `README.md`, `docs/ARCHITECTURE.md`, `BACKLOG.md` | docs | S6c |

Nenhum arquivo de `src/ingest/{batch,state,routine}.ts` é tocado. Nenhum arquivo
do memtier.

### E2E (explícito)

**Nenhuma suíte E2E nova.** A suíte existente
`tests/e2e/test_e2e_ingest.test.ts` deve **permanecer verde** como guarda de
regressão do caminho automático (`message.updated`/`session.idle` →
`hooks/ingest.ts`): o motivo de mantê-la no escopo de verificação é que **`db.ts`
é compartilhado** entre o caminho automático e o CLI — as mudanças de S6b
(`coerceEpoch`, comparador, escopo) tocam o mesmo módulo que a ingestão
automática usa.

### E4-S6a — Gramática do `--ingest` (parse puro)

**Objetivo:** o parse aceita a lista por espaço e `recent[~N]`, rejeita
combinações, rejeita a forma `--ingest=<valor>` e não deixa nenhum token cair em
silêncio.

**Entregável:**

- `src/ingest/targets.ts` (novo): **nesta story**, só o tipo `IngestSelection`.
  `ResolveResult` e `resolveIngestTargets` nascem na S6b.
- `src/cli.ts`:
  - `CliArgs.ingest?: IngestSelection` (substitui `{ ids, all }`);
  - `parseArgs`: consumo de **todos** os tokens após `--ingest` (até `--*`);
    reconhecimento de `recent[~N]` com **N ≥ 1 inteiro seguro**; erro para token
    `recent`-like inválido (com precedência sobre id); erro de exclusividade
    mútua (todas as 6 combinações da §5); erro de `recent` duplicado; erro de
    `--all` duplicado; **erro para `--ingest=<valor>`**; atalho
    `--ingest --all` preservado;
  - `--all` sozinho continua erro (`--all exige --ingest (--ingest --all)`) —
    inalterado; e se `--workspace` também estiver ausente, **o erro do
    `--workspace` vence** (§6) — válido apenas para erros **de fim de parse**
    (exclusividade e `--all` sem `--ingest`); um erro **inline** (`recent~N
    inválido`, token branco, forma `=`, `recent` duplicado, `--all` duplicado)
    vence o `--workspace`.
- `runIngestSessions` é ajustado no **mínimo** para consumir o tipo novo:
  `kind:"all"` ⇒ `listWorkspaceSessions`; `kind:"recent"` ⇒
  `listWorkspaceSessions(...).slice(-count)` **inline** (3 linhas, sem
  clamp nem aviso ainda); `kind:"ids"` ⇒ `[...new Set(ids)]` na ordem do argv.
  A guarda por item e o contador `recusadas` **permanecem** nesta story — a
  virada tudo-ou-nada é a S6b, que move essa lógica para `targets.ts`.

**Algoritmo de parse (fixado):**

```
acumuladores: sawIngest, allCount: number, recentCount: number | null, ids: string[]

para cada token a de argv (como hoje):
  --workspace/--mode/--source: consumo de valor inalterado
  a.startsWith("--ingest="): erro "--ingest não aceita a forma --ingest=<valor>; use --ingest <valor>"
  --all (fora do consumo abaixo): allCount += 1; se allCount > 1: erro "--ingest aceita apenas um --all"
  --ingest:
     sawIngest = true
     j = i + 1

     // (1) atalho: --ingest --all
     se argv[j] === "--all":
        allCount += 1; se allCount > 1: erro "--ingest aceita apenas um --all"
        j += 1
        se argv[j] existe e não começa com "--":
           erro "token inesperado após --all: <argv[j]>"
        i = j - 1; continue

     // (2) lista de ids/recent até o próximo "--*"
     consumidos = 0
     enquanto j < argv.length e argv[j] não começa com "--":
        tok = argv[j]
        se tok.trim() === "": erro "session_id vazio"
        m = /^recent(?:~(\d+))?$/.exec(tok)
        se m != null:
           se recentCount !== null: erro "aceita apenas um recent[~N] por execução"
           recentCount = (m[1] === undefined) ? 1 : Number(m[1])   // TOTAL de sessões
           se !Number.isSafeInteger(recentCount) || recentCount < 1:
              erro "recent~N inválido: <tok> (use recent ou recent~<n>, com n ≥ 1)"
        senão se tok.startsWith("recent"): erro "recent~N inválido: <tok> (use recent ou recent~<n>, com n ≥ 1)"
        senão: ids.push(tok)
        j += 1; consumidos += 1

     se consumidos === 0:
        erro "exige ao menos um session_id, recent[~N] ou --all"
     i = j - 1
  demais tokens (inclui `--` solto e `---all`): ignorados

no fim:
  // ATENÇÃO: os checks abaixo são de FIM de parse e perdem para `!workspace`.
  // Erros inline (token branco, recent~N inválido, forma `=`, --ingest sem
  // valor) já retornaram DURANTE o laço e vencem o `--workspace` (§6).
  se !workspace: erro "--workspace é obrigatório"
  se allCount >= 1 && !sawIngest: erro "--all exige --ingest (--ingest --all)"
  seletores presentes = {ids: ids.length > 0, recent: recentCount !== null, all: allCount >= 1}
  se mais de um presente: erro "--ingest aceita apenas um seletor: session_id(s), recent[~N] ou --all (mutuamente exclusivos)"
  seleção = all ? {kind:"all"}
          : recent ? {kind:"recent", count: recentCount}
          : {kind:"ids", ids}
```

> `--all` casa `começa com "--"`, então **nunca** entra no laço de ids: é o
> atalho do passo (1) ou é o `--all` global. Por isso a regra "token após
> `--all` é erro" é explícita no passo (1). O `--all` duplicado é contado em
> **ambos** os caminhos (atalho e flag global).

**Mensagens (texto exato; `reportError` prefixa `[graph]`):**

| caso | mensagem | exit |
|---|---|---|
| `--ingest` sem token | `--ingest exige ao menos um session_id, recent[~N] ou --all` | 2 |
| `--ingest` seguido de `--mode` | idem acima | 2 |
| forma com `=` | `--ingest não aceita a forma --ingest=<valor>; use --ingest <valor>` | 2 |
| `--all` duas vezes | `--ingest aceita apenas um --all` | 2 |
| combinação de seletores (6 casos da §5) | `--ingest aceita apenas um seletor: session_id(s), recent[~N] ou --all (mutuamente exclusivos)` | 2 |
| dois `recent[~N]` | `--ingest aceita apenas um recent[~N] por execução` | 2 |
| `recent~`/`recent~0`/`recent~abc`/`recent~-1`/`recent~3x`/`recent~>MAX_SAFE` | `recent~N inválido: <token> (use recent ou recent~<n>, com n ≥ 1)` | 2 |
| token após `--all` | `token inesperado após --all: <token>` | 2 |
| token só de espaço (na janela) | `session_id vazio` | 2 |

**Testes** (`tests/cli.test.ts`):

| teste | caso | esperado |
|---|---|---|
| `parseArgs_ingest_single` **(migra)** | `--ingest ses_abc123` | `{ kind:"ids", ids:["ses_abc123"] }` |
| `parseArgs_ingest_multi` **(migra)** | `--ingest ses_a --ingest ses_b` | `{ kind:"ids", ids:["ses_a","ses_b"] }` |
| `parseArgs_ingest_all` **(migra)** | `--ingest --all` ⇒ `{kind:"all"}`; `--all --ingest --all` ⇒ **erro** (dup `--all`, §5) | — |
| `parseArgs_ingest_list` **(novo)** | `--ingest a b c` | `{ kind:"ids", ids:["a","b","c"] }` |
| `parseArgs_ingest_list_stops_at_flag` **(novo)** | `--ingest a b --mode full` | ids `[a,b]`, `mode:"full"` |
| `parseArgs_ingest_list_repeated` **(novo)** | `--ingest a b --ingest c` | ids `[a,b,c]` |
| `parseArgs_ingest_recent` **(novo)** | `recent` ⇒ count 1; `recent~1` ⇒ 1; `recent~3` ⇒ 3; `recent~01` ⇒ 1 | `{kind:"recent",count:...}` |
| `parseArgs_ingest_recent_zero_invalid` **(novo)** | `recent~0` | `error` (`n ≥ 1`) |
| `parseArgs_ingest_recent_invalid` **(novo)** | `recent~`, `recent~abc`, `recent~-1`, `recent~3x`, `recent~99999999999999999999` (> `MAX_SAFE_INTEGER`) | `error` com `recent~N inválido` |
| `parseArgs_ingest_recent_twice` **(novo)** | `--ingest recent~2 recent~3` e `--ingest recent recent` | `error` |
| `parseArgs_ingest_all_twice` **(novo)** | `--ingest --all --all` e `--all --ingest --all` | `error` `apenas um --all` |
| `parseArgs_ingest_exclusive` **(novo)** | {ids+recent}, {ids+all}, {recent+all}, {ids+recent+all} | `error` em todos |
| `parseArgs_ingest_cross_flag_accumulation` **(novo)** | `--ingest a --ingest recent` | `error` (exclusividade) |
| `parseArgs_ingest_equals_form` **(novo)** | `--ingest=ses_a` (em qualquer posição) | `error` com mensagem da forma equals |
| `parseArgs_ingest_prefix_collision` **(novo)** | `recently`, `recent_x` | `error` (precede a busca por id, §1/§9) |
| `parseArgs_ingest_all_with_trailing_id` **(novo)** | `--ingest --all ses_x` | `error` (token solto após `--all`) — ver §1 |
| `parseArgs_ingest_blank_in_window` **(novo)** | `--ingest a "  "` | `error` `session_id vazio` |
| `parseArgs_ingest_blank_outside_ignored` **(novo)** | token branco fora da janela | ignorado (sem erro) |
| `parseArgs_ingest_lone_dashdash` **(novo)** | `--ingest a -- b` | ids `[a]`; `--` encerra a janela; `--` e `b` fora dela ignorados |
| `parseArgs_ingest_single_dash_is_id` **(novo)** | `--ingest -a` | id `"-a"` |
| `parseArgs_ingest_workspace_error_wins` **(novo)** | sem `--workspace` e com erro **de fim de parse** (`--ingest a --all` ⇒ exclusividade) | erro do `--workspace` |
| `parseArgs_ingest_inline_error_beats_workspace` **(novo)** | sem `--workspace` e com erro **inline** (`--ingest ""`, `--ingest recent~0`, `--ingest recent recent`, `--all --all --ingest a`) | erro do `--ingest` (§6) |
| `parseArgs_ingest_all_needs_ingest` | **passa** (inalterado) | `error` |
| `parseArgs_ingest_empty` | **passa** (mensagem nova, mesma semântica) | `error` |

**Critério de aceite:** `--ingest a b c` produz **três** ids; nenhum token é
descartado em silêncio; toda combinação de seletores falha com mensagem; a forma
`--ingest=<valor>` é erro explícito.

> **Nota de migração (S6a):** como `CliArgs.ingest` muda de forma, os testes de
> runtime `cli_ingest_*` e o helper `ingestDeps` precisam da forma nova no
> **mesmo commit** (senão não compilam): `{ ids, all:false }` →
> `{ kind:"ids", ids }`, `{ ids:[], all:true }` → `{ kind:"all" }`. A
> **semântica** desses testes só muda na S6b.

---

### E4-S6b — Resolução, validação tudo-ou-nada e ordem

**Objetivo:** transformar a seleção numa lista **ordenada** de sessões elegíveis,
ou num conjunto de erros — nunca num lote parcial.

**Entregável:**

- `src/ingest/db.ts`:
  - `SessionScope.timeCreated: number` (`0` quando ausente; via `coerceEpoch`,
    agora **exportada**);
  - `export function compareSessionsOldestFirst(a: WorkspaceSession, b:
    WorkspaceSession): number` — `time_created ASC`, desempate `id ASC`,
    devolvendo **`0` no empate total** (comparador próprio, §4);
  - `export function scopeBelongsToWorkspace(scope: SessionScope, workspaceDir:
    string): boolean` — a decisão de pertencimento **pura** sobre um escopo já
    lido (pula candidatos vazios; `resolve` + `isPathInside` intocados);
    `sessionBelongsToWorkspace(backend, id, dir)` **mantém a assinatura** e
    delega: `scope.found && scopeBelongsToWorkspace(scope, dir)`;
  - `listWorkspaceSessions` passa a ordenar por `compareSessionsOldestFirst`
    (sem duplicar a lógica do comparador) e a coerção passa por
    `coerceEpoch(r.time_created) ?? 0` (§11).
- `src/ingest/targets.ts` (completa):

```ts
export type IngestSelection =
  | { kind: "ids"; ids: string[] }
  | { kind: "recent"; count: number }   // count = TOTAL de sessões (>= 1)
  | { kind: "all" };

export type ResolveResult =
  | { ok: true; targets: WorkspaceSession[]; notes: string[] }
  | { ok: false; errors: string[] };

export function resolveIngestTargets(
  backend: SqliteBackend,
  workspaceDir: string,
  selection: IngestSelection,
): ResolveResult;
```

- `src/cli.ts` / `runIngestSessions`:
  - a resolução roda **dentro do `try` existente** (§8): `ok:false` ⇒
    um `log` + um `reportError` por erro, `return 2`, **nenhum** `runIngest`,
    **nenhuma** linha de sucesso/resumo, **nada no stdout** (§7);
  - `notes` (clamp de `recent`) ⇒ `log` + `reportLine` (**stdout**, nunca
    stderr, §14);
  - remove a guarda por item (`sessionBelongsToWorkspace`) e o contador
    `recusadas` do laço e do resumo; **deleta o ramo morto**
    "nenhum session_id informado" (`cli.ts:307-314` — inalcançável após S6a);
  - imports `listWorkspaceSessions` saem de `cli.ts` (passam a viver só em
    `targets.ts`, via `db.ts`); `sessionBelongsToWorkspace` deixa de ser
    importado;
  - o wrapper de `deps.ingestBackend` delega `close` ao backend injetado (§8);
  - resumo: `ingest cli: concluído (seleção=<label> sessões=<n>
    lotes_enviados=<n> rows=<n> job_id=<id>)`, com
    `label` ∈ `ids=<n>` | `recent` | `recent~<N>` | `all` (canonicalização §14).
- Mensagens de resolução:

| caso | mensagem | exit |
|---|---|---|
| id inexistente | `ingest cli: sessão <id> não existe no kilo.db` | 2 |
| id de outro workspace | `ingest cli: sessão <id> não pertence ao workspace <dir>` | 2 |
| `--all`/`recent` sem sessões | `ingest cli: nenhuma sessão do workspace <dir> para ingerir` | 2 |
| clamp de `recent` | `ingest cli: recent~<N> ajustado para <n> sessão(ões) disponível(is)` (aviso no **stdout**, não erro) | 0 |

**Regras de resolução (algoritmo fixado):**

1. `all` ⇒ `listWorkspaceSessions(backend, dir)`; vazio ⇒ erro.
2. `recent` ⇒ idem; vazio ⇒ erro; `targets = lista.slice(-count)` (janela TOTAL,
   §2); se `lista.length < count` ⇒ `notes.push(clamp)`.
3. `ids` ⇒ **dedupe por `Set` ANTES da validação** (exato, case-sensitive,
   primeira ocorrência, §9/§10); para **cada** id dedupeado,
   `lookupSessionScope(backend, id)` (uma consulta por id, já existente):
   - `!found` ⇒ acumula erro "não existe";
   - `found` mas `!scopeBelongsToWorkspace(scope, dir)` (inclui o caso órfão de
     zero âncoras, §12) ⇒ acumula erro "não pertence";
   - ok ⇒ acumula `{ id, timeCreated: scope.timeCreated }`.
   Qualquer erro acumulado ⇒ `{ ok:false, errors }` (sem alvos, sem notes),
   **erros na ordem de primeira ocorrência no argv**; id duplicado inválido
   emite **um** erro. Caso contrário, ordena com `compareSessionsOldestFirst`.
4. Banco que lança durante a resolução ⇒ `boolean`-safe: `lookupSessionScope`
   já devolve `found:false` (fail-closed) ⇒ vira "não existe".
   `listWorkspaceSessions` já devolve `[]` ⇒ vira "nenhuma sessão". Nenhum
   caminho lança.
5. A resolução **não lê nem escreve** `.kilo/graph-ingest.json` (§6): estado
   corrompido é assunto exclusivo de `runIngest`/`ingestOnce` (reset
   registrado, comportamento existente) e não é remapeado para exit 2.

**Testes** (`tests/targets.test.ts`, novo; fakes `fakeBackend` de `ingest/db.ts`):

| teste | caso | esperado |
|---|---|---|
| `compare_sessions_oldest_first` | pares (ts menor/maior/igual) | sinal correto; **empate total ⇒ `0`** (comparador próprio, §4) |
| `targets_all_sorted` | 3 sessões fora de ordem | ascendente |
| `targets_all_empty` | nenhuma | `ok:false`, 1 erro "nenhuma sessão" |
| `targets_recent_one` | `count:1`, 5 sessões | só a mais nova |
| `targets_recent_window` | `count:3`, 5 sessões | **exatamente as 3 mais novas**, ascendente (janela não-ambígua) |
| `targets_recent_clamp` | `count:9`, 2 sessões | 2 alvos + 1 note de clamp |
| `targets_recent_empty` | nenhuma | `ok:false` |
| `targets_ids_sorted_oldest_first` | argv `[new(300), old(100), mid(200)]` | `[old, mid, new]` (permutação não-trivial, não distinguível de `reverse()` com 2) |
| `targets_ids_tie_breaks_by_id` | 2 sessões com `time_created` igual, ids distintos | ordem `id ASC` |
| `targets_ids_dedup` | `[a, a, b]` | 2 alvos, ordem preservada |
| `targets_ids_dedup_invalid_once` | `[nope, nope]` | **1** erro só (duplicado emite um) |
| `targets_ids_missing_fails_all` | `[ok, nope]` | `ok:false`; erro cita `nope`; **sem** alvos |
| `targets_ids_missing_fails_all_invalid_first` | `[nope, ok]` | `ok:false`; **sem** alvos (inválido PRIMEIRO) |
| `targets_ids_foreign_fails_all` | `[ok, alheia]` | `ok:false`; erro cita a alheia; **sem** alvos |
| `targets_ids_reports_all_errors` | 2 inválidos distintos | 2 erros, na ordem de primeira ocorrência |
| `targets_ids_db_error` | backend lança | `ok:false` (nunca lança) |
| `targets_ids_numeric_time_created_string` | `time_created: "7"` | `timeCreated === 7` (coerção paritária, §11) |
| `targets_membership_secondary_dir` | âncora só em `extraDirectories` dentro do ws | pertence (regra das secundárias preservada, §12) |
| `targets_membership_empty_scope` | `found`, todas as âncoras vazias | não pertence (caso órfão, §12) |

**Testes** (`tests/ingest.test.ts`, junto dos blocos de escopo/listagem):

| teste | caso | esperado |
|---|---|---|
| `scope_lookup_time_created` **(novo)** | linha com `time_created: 7` | `scope.timeCreated === 7` |
| `scope_lookup_time_missing` **(novo)** | linha sem `time_created` | `scope.timeCreated === 0` |
| `scope_belongs_pure` **(novo)** | `scopeBelongsToWorkspace(scope, dir)` com escopo montado à mão | `true`/`false` sem tocar no backend |
| `list_time_created_numeric_string` **(novo)** | linha com `time_created: "7"` na listagem | ordena/valor como `7` — igual ao caminho de ids (§11) |
| `scope_lookup_found` / `scope_*` | **passam** (campo novo, asserções antigas intactas) | — |
| `scope_belongs_*` (3) + `scope_rejects_*` (3) | **passam** (assinatura pública preservada) | — |
| `list_oldest_first` | **passa** (comparador extraído, mesma ordem) | — |

**Testes** (`tests/cli.test.ts`, runtime):

| teste | caso | esperado |
|---|---|---|
| `cli_ingest_multi_oldest_first` **(migra de `cli_ingest_multi`)** | `ses_a(ts=2)`, `ses_b(ts=1)` no argv `[a,b]` | chamadas `[b,a]` |
| `cli_ingest_multi_dedup_call_level` **(novo)** | argv `[ses_a, ses_b, ses_a]` | **exatamente 2** chamadas a `runIngest`, na ordem certa (dedupe provado no nível da chamada) |
| `cli_ingest_three_ids_chronological` **(novo)** | 3 sessões (`ts=100/200/300`), argv fora de ordem | **3** chamadas em ordem cronológica |
| `cli_ingest_mixed_aborts_all` **(migra de `cli_ingest_mixed`)** | `[própria, alheia]` | exit 2, `calls.length === 0` |
| `cli_ingest_mixed_aborts_all_invalid_first` **(novo)** | `[alheia, própria]` (inválido PRIMEIRO) | exit 2, `calls.length === 0` |
| `cli_ingest_unknown_aborts_all` **(migra de `cli_ingest_unknown`)** | `[ses_nope]` | exit 2, `calls.length === 0` |
| `cli_ingest_prefix_aborts_all` **(migra de `cli_ingest_prefix_attack`)** | `/ws-evil` | exit 2, `calls.length === 0` |
| `cli_ingest_same_workspace` | **passa** | exit 0, 1 chamada |
| `cli_ingest_all` | **passa** | ascendente |
| `cli_ingest_all_empty` | **passa** | exit 2 |
| `cli_ingest_recent` **(novo)** | `recent` com 3 sessões | 1 chamada, a mais nova |
| `cli_ingest_recent_window` **(novo)** | `recent~3` com 5 sessões | 3 chamadas com os **ids exatos da janela mais nova**; stdout e stderr capturados **separadamente** |
| `cli_ingest_recent_clamp` **(novo)** | `recent~9` com 2 sessões | exit 0, 2 chamadas, aviso do clamp **no stdout** (texto da tabela), **nada no stderr** |
| `cli_ingest_recent_empty` **(novo)** | `recent` em workspace sem sessões | exit 2 |
| `cli_ingest_rejected_writes_no_state` **(reescrito, não-vacuum)** | estado pré-criado com sentinela; `runIngestFn` stub que grava um marcador em `rt.statePath` **quando chamado**; seleção `[ok, nope]` | exit 2, `calls.length === 0`, arquivo **byte-idêntico** (conteúdo e mtime) |
| `cli_ingest_accepted_writes_state` **(novo, controle positivo)** | o MESMO stub de cima com seleção válida | stub É chamado e grava o marcador — prova que o teste de cima detectaria a escrita |
| `cli_ingest_close_called_on_abort` **(novo)** | backend falso cujo `close` incrementa contador; seleção rejeitada | `close` chamado (§8) |
| `cli_ingest_open_failure_exit_1` **(novo)** | `deps.dbPath` apontando para arquivo inexistente (sem `ingestBackend`) | exit **1**, nada em stdout, nenhum `runIngest` (caminho `provider.get()` falho, §8) |
| `cli_ingest_empty_session_success` **(novo)** | sessão encontrada, pertence, 0 mensagens | exit 0, drenada, `rows=0`, contada no resumo (§6: NÃO é "zero elegível") |
| `cli_ingest_exclusive_exit_2` **(novo)** | `main([...])` com `--ingest a --ingest recent` | exit **2** via `main`, mensagem no stderr (exclusividade além do parse) |
| `cli_ingest_summary_label` **(novo)** | stdout do resumo | `seleção=` correto: `ids=<n>`, `recent` (para `recent`/`recent~1`/`recent~01`), `recent~7` (para `recent~007`), `all` (§14) |

**Como a ordem é verificada:** `runIngestFn` é o stub de `tests/cli.test.ts`
(`ingestDeps`, linha 684) e empurra `{ sessionId, drainAll }` num array `calls`.
A asserção é sobre a **sequência de chamadas** (`calls.map(c => c.sessionId)`),
não sobre a ordem do array de alvos — é o contrato que importa (`runIngest` é
chamado uma vez por sessão, em série).

**Critério de aceite:** ids fora de ordem no argv são ingeridos em ordem
cronológica; qualquer id inválido aborta o lote inteiro sem escrita de estado
(prova não-vacuum), sem linha de sucesso/resumo e fechando o backend.

---

### Cobertura de aceite → teste

| critério de aceite (§Critérios) | testes que o provam |
|---|---|
| 1. `--ingest a b c` ⇒ 3 sessões, ordem cronológica | `parseArgs_ingest_list`, `cli_ingest_three_ids_chronological` |
| 2. `recent` ⇒ 1 sessão (a mais nova) | `parseArgs_ingest_recent`, `cli_ingest_recent`, `targets_recent_one` |
| 3. `recent~3` ⇒ 3 no total, clamp com aviso | `targets_recent_window`, `cli_ingest_recent_window`, `cli_ingest_recent_clamp`, `targets_recent_clamp` |
| 4. Ordem antiga→nova em todos os seletores, desempate `id` | `targets_ids_sorted_oldest_first` (3+), `targets_ids_tie_breaks_by_id`, `cli_ingest_three_ids_chronological` (3), `cli_ingest_multi_oldest_first` (migração, 2), `compare_sessions_oldest_first`, `list_oldest_first` |
| 5. Exclusividade (todas as 6 combinações) ⇒ exit 2 | `parseArgs_ingest_exclusive`, `parseArgs_ingest_all_twice`, `parseArgs_ingest_recent_twice`, `parseArgs_ingest_cross_flag_accumulation`, `cli_ingest_exclusive_exit_2` |
| 6. Tudo-ou-nada: exit 2, zero `runIngest`, estado byte-idêntico | `cli_ingest_unknown_aborts_all`, `cli_ingest_mixed_aborts_all`, `cli_ingest_mixed_aborts_all_invalid_first`, `cli_ingest_prefix_aborts_all`, `cli_ingest_rejected_writes_no_state`, `cli_ingest_all_empty`, `targets_ids_missing_fails_all(_invalid_first)`, `targets_ids_foreign_fails_all` |
| 7. Nenhum token descartado em silêncio; `--ingest=` é erro | `parseArgs_ingest_list`, `parseArgs_ingest_list_stops_at_flag`, `parseArgs_ingest_equals_form`, `parseArgs_ingest_all_with_trailing_id`, `parseArgs_ingest_blank_in_window` |
| 8. `recent`-like inválido ⇒ erro com precedência sobre id | `parseArgs_ingest_prefix_collision`, `parseArgs_ingest_recent_invalid`, `parseArgs_ingest_recent_zero_invalid` |
| 9. Sessão vazia (0 mensagens) ⇒ sucesso, `rows=0` | `cli_ingest_empty_session_success` |
| 10. Coerção `time_created` idêntica nos dois caminhos | `scope_lookup_time_created`, `list_time_created_numeric_string`, `targets_ids_numeric_time_created_string` |
| 11. Backend fechado após abort; exit 1 se a abertura falha | `cli_ingest_close_called_on_abort`, `cli_ingest_open_failure_exit_1` |
| 12. Clamp no stdout, rótulo canônico no resumo | `cli_ingest_recent_clamp`, `cli_ingest_summary_label` |
| 13. typecheck limpo; delta contado; zero `TODO` | verificação de build do E4-S6c |
| 14. E2E existente verde (`db.ts` compartilhado) | `tests/e2e/test_e2e_ingest.test.ts` (intocada; **gated `E2E=1`** — no `npm test` padrão aparece como **skip**, e skip NÃO conta como pass) |

### E4-S6c — Fechamento

**Entregável:**

- `src/cli.ts` — header do módulo (linhas 10-21): gramática nova, exclusividade,
  ordem e tudo-ou-nada.
- `src/README.md` — bloco `ingest/` (nova entrada `targets.ts`) e bloco `cli.ts`.
- `README.md` — seção do coletor/ingestão: uma frase sobre `--ingest recent[~N]`.
- `BACKLOG.md` — `E4-S6` com as sub-stories marcadas.
- `docs/ARCHITECTURE.md` §`ingest/` — mencionar a fase de resolução de alvos.
- Verificação: `bun run typecheck` limpo; `npm test` verde com o **delta
  contado** na definição operacional (§header: pass_after − pass_before, novos e
  migrados separados, skips não contam); `rg "TODO\(tracer-bullet\)" src/` = 0;
  checks de revisão (seção própria abaixo) todos verdes.

**Critério de aceite:** os três seletores documentados onde o CLI é documentado;
nenhuma doc afirma só o contrato antigo.

---

## Matriz de impacto nos testes existentes (verificada por leitura do código)

| teste | arquivo:linha | efeito |
|---|---|---|
| `parseArgs_ingest_single` | `tests/cli.test.ts:128` | **migra** (forma `{ ids, all }` → união) |
| `parseArgs_ingest_multi` | `tests/cli.test.ts:137` | **migra** (idem) |
| `parseArgs_ingest_all` | `tests/cli.test.ts:153` | **migra** (`{ kind:"all" }`; o 2º caso `--all --ingest --all` vira **erro** — dup `--all`, §5) |
| `parseArgs_ingest_all_needs_ingest` | `tests/cli.test.ts:166` | passa |
| `parseArgs_ingest_empty` | `tests/cli.test.ts:170` | passa (mensagem nova) |
| `cli_ingest_same_workspace` | `tests/cli.test.ts:722` | passa (fixture troca `{ids,all}` → união) |
| `cli_ingest_multi` | `tests/cli.test.ts:739` | **migra** → `cli_ingest_multi_oldest_first` (ordem por `time_created`) + novo `cli_ingest_multi_dedup_call_level` |
| `cli_ingest_mixed` | `tests/cli.test.ts:761` | **migra** → `cli_ingest_mixed_aborts_all`: exit 0 → 2, drena → nada |
| `cli_ingest_all` | `tests/cli.test.ts:788` | passa |
| `cli_ingest_all_empty` | `tests/cli.test.ts:821` | passa |
| `cli_ingest_unknown` | `tests/cli.test.ts:837` | **migra** → `cli_ingest_unknown_aborts_all`: exit 0 → 2 |
| `cli_ingest_prefix_attack` | `tests/cli.test.ts:855` | **migra** → `cli_ingest_prefix_aborts_all`: exit 0 → 2 |
| `ingestDeps` / `sessionsBackend` (helpers) | `tests/cli.test.ts:684,650` | **migra**: shape da seleção; o fake já traz `time_created`; `runIngestFn` (708-716) ganha os stubs não-vacuum |
| `scopeBackend` (helper) | `tests/ingest.test.ts:1547` | passa (sem `time_created` ⇒ 0) |
| `scope_lookup_found`/`_missing`/`_db_error` | `tests/ingest.test.ts:1562-1584` | passam (linha nova de projeção `time_created`, asserções antigas intactas) |
| `scope_belongs_*` (3) + `scope_rejects_*` (3) | `tests/ingest.test.ts:1586-1624` | passam (assinatura pública preservada, §12) |
| `listBackend` (helper) | `tests/ingest.test.ts:1635` | passa |
| `list_oldest_first`/`list_*` | `tests/ingest.test.ts:1654-1714` | passam (`list_db_error` termina em 1714) |
| suite E2E | `tests/e2e/test_e2e_ingest.test.ts` | **intocada**; verde quando rodada com `E2E=1`; skip no `npm test` padrão |

---

## Riscos

| risco | mitigação |
|---|---|
| **Token descartado em silêncio voltar** (a classe do defeito 1) | `parseArgs_ingest_list_stops_at_flag` + o laço de consumo conta tokens; `--ingest` com 0 tokens é erro; a forma `--ingest=` é erro explícito (não cai no ramo de flag desconhecida) |
| **Erro de digitação virar "sessão não existe"** | token `recent`-like inválido é erro de parse com mensagem própria e **precedência sobre id** |
| **Ação parcial reintroduzida** por alguém mover a guarda para dentro do laço | `cli_ingest_rejected_writes_no_state` **não-vacuum** (sentinela pré-criada + stub que grava ao ser chamado) + controle positivo `cli_ingest_accepted_writes_state` |
| **Ordem divergir entre seletores** | comparador único e **próprio** (`compareSessionsOldestFirst`, devolve `0` no empate) usado por `listWorkspaceSessions` e pela resolução de ids; teste de ordenação por seletor e de desempate |
| **`time_created` ausente/corrompido/numérico-string** divergir entre caminhos | `coerceEpoch` exportada e usada nos DOIS caminhos (ids e listagem), com testes de paridade; `0` é o fallback declarado, com desempate por `id` (ordem total, determinística) |
| **`recent` escolher por `time_created` quando o usuário pensa em "última atividade"** | decisão §3 fixada com rationale; alternativa registrada e o ponto de mudança declarado |
| **`--ingest --all` quebrar** por causa da regra de exclusividade | atalho preservado e coberto por `parseArgs_ingest_all` (1º caso) |
| **Clamp mascarar um workspace quase vazio** | o aviso vai para o **stdout** e para o log (nunca stderr); não é silencioso; testado |
| **Abort não-atômico** (linha de sucesso/resumo emitida, estado tocado) | §7 fixa a atomicidade de log; teste não-vacuum prova estado byte-idêntico e stdout vazio |
| **Backend vazado no abort** (sem `close`) | §8: resolução dentro do `try` existente, `finally { provider.close() }` sempre roda; `cli_ingest_close_called_on_abort` prova |
| **Concorrência cross-process** (`--ingest` em dois terminais) | **fora de escopo (§15)**: sem trava entre processos, escrita de estado last-writer-wins, garantia de ordem vale só dentro de uma invocação. Declarado aqui e no §Fora de escopo; nenhuma trava nova nesta story |
| **Id real começando com `recent`** | limitação declarada (§1): ids do Kilo são `ses_*`; erro de parse tem precedência e mensagem própria |

---

## Fora de escopo (registrado, não implementado)

- **Intervalo por data** (`--ingest since:2026-11-01`) e **filtro por slug/título**.
- **`--dry-run`** (listar os alvos e não ingerir). O resumo já publica
  `seleção=`/`sessões=`; um modo de pré-visualização é trabalho separado.
- **Prefixo explícito `id:<token>`** para ids que colidam com o prefixo `recent`
  — a limitação da §1 é declarada, não resolvida.
- **Trava de ingestão entre processos** — a concorrência cross-process fica
  declarada como risco (§15); serializar duas execuções `--ingest` é trabalho
  separado.
- **Ingestão por `time_updated`** — registrada como alternativa na §3, não
  implementada.
- **Mudar a ordem do `--all`** — preservada.
- **Qualquer mudança em `runIngest`, no cursor (ADR-008) ou no memtier.**
- **Ingestão de sessão de outro workspace** — continua proibida por desenho
  (ADR-007/isolamento); esta story apenas torna a recusa **total** em vez de
  parcial.

---

## Critérios de aceite da E4-S6 (apenas comportamento observável)

Cada critério mapeia para testes nomeados na tabela "Cobertura de aceite →
teste" (§Stories). Critérios de detalhe **interno** (comparador único, imports
removidos, memtier intocado) moram nos **Checks de revisão**, não aqui.

1. `--ingest a b c` ingere **três** sessões, em ordem cronológica (hoje: uma,
   silenciosamente).
2. `--ingest recent` ingere exatamente **1** sessão: a de maior `time_created`
   (≡ `recent~1`; `recent~01` idem).
3. `--ingest recent~3` ingere as **3 sessões mais recentes NO TOTAL** (a mais
   nova + as 2 anteriores), em ordem ascendente; `recent~N` com `N` acima do
   disponível faz clamp com aviso **no stdout** e exit 0; `recent~0` é erro de
   parse.
4. **Ordem:** em todos os seletores, `runIngest` é chamado com `time_created`
   não-decrescente (desempate `id`). O argv não altera a ordem (só a ordem dos
   erros, §9).
5. **Exclusividade:** todas as 6 combinações da §5 ⇒ exit 2 com mensagem
   explícita, inclusive via `main` (não só no `parseArgs`).
6. **Tudo-ou-nada:** um id inexistente (em qualquer posição do argv), um id de
   outro workspace, ou zero alvos ⇒ exit 2, **zero** chamadas a `runIngest`,
   **zero** linhas de sucesso/resumo no stdout, e `.kilo/graph-ingest.json`
   **byte-idêntico** (prova não-vacuum, com controle positivo).
7. Nenhum token após `--ingest` é descartado em silêncio; a forma
   `--ingest=<valor>` é erro explícito.
8. **Sessão vazia** (encontrada, pertencente, 0 mensagens) ⇒ **sucesso**
   (drenada, `rows=0`, exit 0).
9. **Coerção paritária:** um timestamp como string numérica ordena igual via
   ids e via `--all`/`recent`.
10. **Ciclo do backend:** o `close` do backend é chamado após um abort.
11. A suíte E2E existente (`tests/e2e/test_e2e_ingest.test.ts`) permanece verde
    quando rodada com `E2E=1`; no `npm test` padrão ela é **skip** (gated
    `E2E=1`, `tests/e2e/test_e2e_ingest.test.ts:151`) e skip não conta como pass.
12. `bun run typecheck` limpo; `npm test` verde com o delta reportado na
    definição operacional (§header); `rg "TODO\(tracer-bullet\)" src/` = 0.

---

## Checks de revisão (detalhes internos — NÃO são critérios de aceite)

Objetivos, comandáveis:

- `rg "compareSessionsOldestFirst" src/` — definida e usada em
  `src/ingest/db.ts` (incl. `listWorkspaceSessions`) e em
  `src/ingest/targets.ts`; nenhum outro ponto de ordenação de sessões.
- `rg "coerceEpoch" src/ingest/db.ts` — `export function coerceEpoch`; usada por
  `listWorkspaceSessions` (sem check inline `typeof === "number"` remanescente
  para `time_created`) e pela projeção de `SessionScope.timeCreated`.
- `rg "sessionBelongsToWorkspace" src/ tests/` — definição/delegação em
  `db.ts`; **nenhum** import em `src/cli.ts`; os 6 testes `scope_belongs_*`/`scope_rejects_*`
  de `tests/ingest.test.ts` sem mudança de assinatura.
- `rg "listWorkspaceSessions" src/cli.ts` — vazio (a listagem vive só em
  `targets.ts`).
- `rg "resolveIngestTargets|IngestSelection|ResolveResult" src/` — somente em
  `src/ingest/targets.ts` e nos pontos de consumo de `src/cli.ts`.
- `git diff --stat src/ingest/batch.ts src/ingest/state.ts src/ingest/routine.ts`
  — vazio (rotina intocada).
- `git diff --stat tests/e2e/` — vazio (nenhuma suíte E2E nova nem alterada).
- `rg "recusadas" src/cli.ts` — vazio (contador sai do resumo).
- `rg "nenhum session_id informado" src/cli.ts` — vazio (ramo morto deletado).
- `rg "TODO\(tracer-bullet\)" src/` — vazio.
- `rg "recusadas|sessão .* pulada" src/cli.ts` — vazio (nenhuma recusa por item
  remanescente no laço).

---

## Histórico de revisão

- **2026-11-13 (revisão 3)** — verificação pós-decomposição contra o código.
  Cinco resíduos corrigidos:
  1. **Precedência de erro classificada errado** — a spec tratava `recent`
     duplicado e `--all` duplicado como erros "de fim de parse" (que perdem para
     `--workspace`); no algoritmo eles são **inline** e vencem. Agora há dois
     níveis documentados com evidência empírica
     (`parseArgs(["--ingest",""])` ⇒ erro do `--ingest`), e
     `parseArgs_ingest_inline_error_beats_workspace` cobre o nível inline.
  2. **`isPathInside` citado em `db.ts:567-569`** (comentário do LIKE) — a
     decisão real está em `db.ts:601-604`. Corrigido.
  3. **Ranges de linha deslocados** — `cli.ts:294-300` ⇒ `296-301` (abertura do
     backend), `cli.ts:307-310` ⇒ `307-314` (ramo morto), ambos conferidos.
  4. **Contagens de teste infladas/inexatas** — "13 testes" e "12+" substituídos
     pelas contagens reais por tabela (24 parse / 21 runtime / 19 targets / 7
     ingest), e `scope_belongs_*` (que são 3) separado de `scope_rejects_*`
     (3), em vez de "6 `scope_belongs_*`".
  5. **Critério 11 sem teste e E2E tratada como se rodasse no `npm test`** —
     adicionado `cli_ingest_open_failure_exit_1` (exit 1 no `provider.get()`
     falho) e corrigido que a suíte E2E é **gated `E2E=1`**
     (`tests/e2e/test_e2e_ingest.test.ts:151`), aparecendo como **skip** na
     suíte padrão — skip não conta como pass.
- **2026-11-13 (revisão 2)** — reescrita após revisão adversarial (3 lentes).
  Cinco correções CRITICAL, pelo nome:
  1. **Off-by-one de `recent~N`** — as seções §1/§2 e o aceite 3 se
     contradiziam; unificado na leitura **TOTAL** (`recent` ≡ `recent~1`;
     `recent~3` = 3 sessões no total; `recent~0` é erro; janela
     `slice(-count)`), inclusive no `BACKLOG.md`.
  2. **Atomicidade de log no abort** — indefinida; agora explícita (§7): nenhum
     `runIngest`/`saveState`/linha de sucesso/resumo; um `log` + um
     `reportError` por erro; estado byte-idêntico.
  3. **Ciclo de vida do backend no abort** — indefinido; agora explícito (§8):
     resolução dentro do `try` existente, `close` sempre no `finally`,
     `provider.get()` falho mantém `return 1`; teste de `close` chamado.
  4. **Teste vacuum substituído** — `cli_ingest_rejected_writes_no_state` não
     provava nada (o stub nunca escrevia); reescrito com sentinela pré-criada,
     stub que grava ao ser chamado, e **controle positivo**.
  5. **Teste de ordem insuficiente** — 2 elementos não distinguem o comparador
     real de `reverse()`/DESC; substituído por permutação de 3 elementos e
     teste de desempate (comparador próprio que devolve `0`).
  Correções MAJOR/MINOR incorporadas: `coerceEpoch` exportada + paridade de
  coerção nos dois caminhos; "nenhum chamador migra" corrigido (o chamador único
  `cli.ts:339` é substituído pela resolução); forma `--ingest=` é erro; `--all`
  duplicado, triplo e acumulação cruzada enumerados; colisão de prefixo
  `recent` documentada como limitação com precedência; pureza do pertencimento
  + caso órfão; interação com `--mode`/`--source`; concorrência cross-process
  fora de escopo; sessão vazia vs zero elegível; dedupe ANTES da validação e
  ordem dos erros; clamp no stdout + rótulo canônico; baseline/delta
  operacional; critérios internos movidos para "Checks de revisão"; testes
  novos: inválido-primeiro, 3 ids no CLI, dedupe no nível da chamada, janela de
  5 sessões com ids exatos, exit 2 via `main`, token branco, N >
  `MAX_SAFE_INTEGER`, rótulo do resumo.
- **2026-11-13 (revisão 1)** — criada a partir do pedido do dono (lista por
  espaço + `recent[~N]`) e das decisões fixadas na mesma conversa:
  tudo-ou-nada na validação; seletores mutuamente exclusivos (`session_id`,
  `recent[~N]`, `--all`); `Set` para dedupe; erro explícito e parada imediata
  sem ação parcial; e **ordem sempre da mais antiga para a mais nova**,
  independente do seletor. Chave de recência fixada em `time_created` (§3), com
  a alternativa `time_updated` registrada e não escolhida.
