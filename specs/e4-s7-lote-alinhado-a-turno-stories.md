# E4-S7 — Lote de ingestão alinhado a turno (plano de stories)

**Data:** 2026-11-13

**Fonte:** [RFC-005 rev. 9](../docs/rfc/005-episodios-no-rag-e-contexto-de-lote.md)
§6, §6.1, §10 (P5), **§10.1** (especificação decidida: 6 regras + 6a–6c), §10.2
(idempotência) e §10.3 (justificativa do cap) · [ADR-007](../docs/adr/007-gatilho-da-ingestao.md)
(gatilho; `drainAll`) · [ADR-008](../docs/adr/008-idempotencia-e-cursor.md)
(cursor por identidade; `sentBatchHashes`) · `src/ingest/{db,batch,routine,state}.ts`
· `src/hooks/ingest.ts` · `src/config.ts` (`ingest.*`) · [E4](e4-stories.md) (S1–S5,
fechadas) · `docs/ARCHITECTURE.md` §5 · `docs/PRD.md` FR-204

**Natureza:** **mudança de contrato** da montagem do lote, não ajuste de constante.
`batch_size` **muda de significado**; o limiar de gatilho **sai**; `readBatch` passa
a paginar e a separar *janela lida* de *faixa consumida*; o estado ganha
versionamento de estratégia. O memtier **não muda** — nenhuma rota, campo ou
validação nova. O cursor **não é tocado** (ADR-008 intacto), então **migrar não
reingere nada** (§10.2).

**Tracer bullet:** **não** para a epic. Nenhuma camada **externa** nova é
atravessada: banco → lote → HTTP → estado já são o caminho da E4 desde 2026-10-15.
Há, porém, uma **fatia vertical mínima** embutida na S7a (um turno real do banco
até o `202`), que existe para provar a disciplina de cursor antes de qualquer
split — e é **código de produção** desde o começo, não protótipo.

**Marcadores `TODO(tracer-bullet):`:** **nenhum**. Cada story entrega o caminho
completo; não há fatia mínima que deixe pontos deliberadamente abertos.

**Depende de:**

- **E4** ✅ (S1–S5) — `readBatch`, `buildBatch`, `runIngest`, cursor por
  `(time_created, id)`, `drainAll`.
- **ADR-007** ✅ — os dois eventos acordam a mesma rotina; o evento não é fonte de
  dado.
- **ADR-008** ✅ — idempotência no plugin; cujo `sentBatchHashes` é defesa
  **secundária**.
- **Nada do memtier.** `MAX_INGEST_BODY_BYTES = 65536` já existe
  (`graphiti-daemon/src/memtier/main.py:957`); a spec só precisa **respeitá-lo**.

**Ambiente de dev:** `bunx tsc --noEmit` · `bun test`
(`node --test "tests/**/*.test.ts"`) · E2E gated `E2E=1` com o memtier de pé.

**Baseline medido antes da epic:** `bun test` = **752 testes, 721 pass, 31 skip,
0 fail** (46 arquivos); `bunx tsc --noEmit` limpo.

> **Snapshot do corpus.** Todos os números de lote/turno desta spec vêm de um
> snapshot do `kilo.db` de **2026-11-13**, com **37.153 linhas de `message`**
> (14.784 com conteúdo), **602 sessões** com mensagens e **586.461 eventos**.
> O banco é vivo: ele cresce entre medições, e por isso os **absolutos** variam
> ±2% de uma execução para outra. Os **derivados** (percentuais, p50/p90, razões)
> são estáveis e são o que a spec usa para decidir. Ao implementar, re-meça e
> espere valores próximos — não exija igualdade byte a byte. A definição de
> "conteúdo" e de "lote" está fixada abaixo e **é parte do contrato**, porque os
> mesmos dados dão números diferentes sob definições diferentes.

**Ordem de execução:** S7a → S7b → S7c → S7d → S7e (linear; S7c depende de S7a,
S7d depende de S7c).

---

## Problema

`batch_size` conta **linhas** de `message`, não mensagens com conteúdo. Medido no
`kilo.db` real: **14.784 linhas têm conteúdo** (39,8%) e **22.369 não**; a razão é
`assistant:user` = **8,6:1**. Uma janela de 20 linhas costuma render **2
mensagens** no episódio.

**Definição de "lote" usada aqui — e ela importa.** Lote = janela de **20
linhas** consecutivas a partir do cursor, avançando de 20 em 20, **contando só as
enviáveis** (≥1 mensagem com conteúdo). Isso reproduz `readBatch` com
`batch_size = 20` (`db.ts:351-429`, `LIMIT` sobre `message`). Medido: **2.086
lotes enviáveis**. Trocar a definição (todas as janelas, só as cheias, ou janela
deslizante) muda cada percentual abaixo em até 10 pontos — por isso a definição
está escrita aqui e não fica implícita.

| Defeito | Medição |
|---|---|
| lote **sem `user`** (sem âncora de turno) | **48,0%** (1.002 de 2.086) |
| lote começa **no meio de um turno** | **69,2%** (1.443 de 2.086); e **100%** dos lotes sem `user` |
| turno **partido** em >1 lote | **42,0%** dos turnos (p90 3, p99 14, máx **24**) |

A fatia **não perde conteúdo** — toda mensagem com texto aparece em algum lote. O
defeito é de **coesão**: o episódio que o memtier recebe não corresponde a uma
unidade de conversa.

O contrário também é verdadeiro e é a parte que o dono corrigiu na rev. 9:
`batch_size` **não** é só tamanho de leitura — ele é lido como **limiar de
gatilho** (`shouldSend(rows >= batch)`, `routine.ts:198`). **91,0%** dos turnos têm
menos de 20 mensagens de conteúdo (p50 = **4**); mantido o limiar, esses turnos
esperariam `session.idle` para sair, e a memória do turno entraria muito depois do
fim do turno.

Há ainda um **terceiro achado**, novo nesta spec, que muda o desenho:

> **`session.idle` não é observável no `kilo.db`.** A tabela `event` tem
> **586.461** linhas e **zero** com `session.idle` no `type`. Os tipos existentes
> são `message.part.updated.1` (~419k), `message.updated.1` (~129k),
> `session.updated.1` (~35k), `message.part.removed.1` (1.255),
> `session.created.1` (565), `message.removed.1` (151) e `session.next.*` (11).
> **Cuidado com a formulação:** buscar a *substring* `idle` no payload retorna
> ~9,2 mil falsos positivos (texto de conversa que menciona "idle"). O que vale é:
> **0 eventos cujo `type` seja `session.idle`** e **0 payloads com
> `"type":"session.idle"`**.

Isso **não prova** que o evento nunca dispara: o SDK o define
(`EventSessionIdle`, `node_modules/@kilocode/sdk/dist/gen/types.gen.d.ts:413`) e o
`docs/TRIGGER-INGESTAO.md` mediu **1** ocorrência. Mas prova que ele **não é um
sinal com que se possa contar**: em **602** sessões, ninguém consegue demonstrar
que o fallback do ADR-007 disparou. Consequência para esta epic: **o flush do
turno aberto não pode depender de `session.idle`** (ver S7d). Sem isso, o último
turno de cada sessão — **43,6% de todo o conteúdo do corpus** (602 turnos) —
ficaria sem ingestão.

---

## Decisões de design fixadas nesta decomposição

Estas decisões são **contrato das stories**. Mudá-las exige registrar o porquê no
commit.

### 1. `batch_size` é **teto de mensagens com conteúdo por episódio**, não limiar

| | hoje | E4-S7 |
|---|---|---|
| significado | quantas **linhas** ler da sessão | quantas **mensagens com conteúdo** cabem num episódio |
| papel | limiar de gatilho **e** tamanho do lote | **só** tamanho máximo |
| quem decide enviar | `rows >= batch` | fronteira de turno, teto, idade, `idle`/CLI |

**"Com conteúdo" é exatamente o critério de `readBatch`** (`db.ts:417-419`):
`content !== ""` depois de `reconstructContent` — isto é, `part.type === "text"`
com `text.trim()` **mais** o marcador `[session compacted]` do assistente em
`mode: "compaction"` (`db.ts:308`). Tudo o mais (`tool`, `reasoning`, `step-start`,
`patch`, `file`) não conta.

Default **60**. Justificativa em §10.3 da RFC: de 40 para 60 as continuações caem
quase pela metade (116 → 60) enquanto os episódios caem só 56; acima de 60 o
retorno é marginal.

**`shouldSend` é removido.** Não fica como legado "para o caso de": uma função que
existe e não é chamada é convite a reintroduzir o limiar. O teste que a pinava
(`tests/ingest.test.ts:1534`) é substituído por um que pina a **ausência** de
limiar (S7d).

### 2. O turno abre no primeiro `user` **com conteúdo**

Um `user` sem texto (**4,2%**: 68 de 1.601 — slash-commands e controle) **não**
abre turno novo e não serve de âncora. Ele permanece dentro do turno corrente.

As mensagens antes do primeiro `user` com conteúdo de uma sessão formam um turno
**sem cabeçalho** (não há pedido a repetir). São **4 de 602 sessões** —
não há o que alinhar, e descartá-las perderia conteúdo. Elas entram como qualquer
outro turno e nunca geram cabeçalho de continuação.

### 3. O lote fecha em **cinco** condições, não duas

| condição | resultado |
|---|---|
| próximo `user` **com conteúdo** | turno **fechado** (fronteira) |
| `batch_size` mensagens com conteúdo | fatia **fechada**; `more = true` (continuação) |
| teto de bytes da fatia | fatia **fechada**; `more = true` |
| idade do turno aberto > `turn_max_age_ms` | turno **fechado** (ver decisão 7) |
| `session.idle` / CLI `--ingest` | turno **fechado** (`drainAll`) |

As três primeiras são **fronteiras do turno**; as duas últimas são **resgates**
(nada fica preso).

**Prioridade entre as condições, que a versão anterior não fixava:** quando o teto
e a fronteira coincidem, **a fronteira vence**. Um turno com exatamente 60
mensagens de conteúdo seguido de um `user` novo **não** é continuação — é um turno
inteiro, e `more` deve ser `false`. Sem essa regra, `more` mentiria e a fatia
seguinte sairia com o cabeçalho errado.

**Consequência para `more`, e ela exige uma espiada extra:** depois de bater o
teto, é preciso **ler 1 mensagem além** para saber se há continuação. Se a
próxima mensagem com conteúdo for a `user` de fronteira (ou o fim da sessão),
`more = false`; caso contrário, `more = true`. A espiada **não** é consumida e
**não** conta em `maxMessages`; ela conta em `rows`, porque foi lida.

**`closed` × `more` não são independentes — só três combinações existem:**

| `closed` | `more` | significado |
|---|---|---|
| `true` | `false` | turno terminou (fronteira, teto na última fatia, idade, `drainAll`) |
| `true` | `true` | fatia intermediária de um turno grande; a próxima é continuação |
| `false` | `false` | turno **aberto** (ainda pode receber mais); não enviar em `message.updated` |

`closed = false` com `more = true` é **proibido por construção** (`more` é a
resposta a "fechou e ainda há mais"), e a implementação deve garantir isso por
tipo ou por invariante testada — não por convenção.

### 4. O split nunca corta dentro de uma mensagem

Corta sempre **entre** mensagens. A mensagem entra inteira ou vai inteira para a
fatia seguinte. Corolário: **uma fatia tem no mínimo 1 mensagem**, mesmo que essa
mensagem sozinha exceda o teto de bytes — a alternativa seria picar a mensagem,
que é pior (perde a unidade semântica e o `role:`).

Medido: a maior mensagem do corpus tem **32.056 bytes**; o teto de bytes da fatia
é 48 KB, e o do servidor é 64 KB. Uma mensagem sozinha **sempre cabe** no
servidor.

### 5. Toda fatia de continuação leva o pedido do turno **completo**

O texto **integral** da `user` que abriu o turno — **não** truncado. Truncar em
200 chars cobriria só **23,4%** dos casos (o p50 das mensagens de `user` é 419
bytes). A fatia começa na mensagem imediatamente após o corte.

Repete-se em **todas** as fatias, inclusive na 2ª, 3ª… (§10.1, regra 6c). O pior
turno do corpus (261 mensagens de conteúdo) gera **5** fatias.

Custo medido do cabeçalho: **+1.013 KB** no corpus inteiro, contra os **2,62 MB**
do prepend rejeitado na §9 da RFC — porque é prepend **na minoria** e
imediatamente depois do `user` (idade ≈ 0), não a cada 20 linhas com âncora de
24 min.

### 6. O cursor separa **janela lida** de **faixa consumida** — e a cauda não-conteúdo é consumida

Para saber que a fronteira chegou, a leitura precisa **espiar** a próxima `user`.
Hoje o cursor avança em toda linha lida (`db.ts:423`: `last = {…}` antes do
`continue`). Se a espiada avançar o cursor, a `user` de fronteira é **perdida para
sempre** — o próximo lote começaria depois dela, e o turno seguinte nunca abriria
com o próprio pedido.

**Regra, em duas partes (as duas são obrigatórias):**

1. **`last` avança até a última linha ESCANEADA que pertence ao turno** —
   incluindo as linhas **sem conteúdo** da cauda (tool, reasoning, step-start).
   A `user` de fronteira e tudo depois dela ficam **fora**.
2. **O cursor só avança quando há progresso real**: ou a fatia fechou, ou ela
   consumiu ao menos uma linha. Nunca "avança zero" com `closed = false`.

**Por que a parte 1 não pode ser "última mensagem com conteúdo".** A versão
anterior desta spec dizia isso e criava um deadlock: um turno `[user, tool, tool,
…]` com 1 mensagem de conteúdo e 29 linhas sem conteúdo, após o envio, deixaria as
29 linhas como resíduo permanente. A próxima leitura devolveria `messages: []` e
`last: null` — sem conteúdo para enviar e sem cursor a avançar —, e o laço de
dreno sairia por "sem progresso" com `rows != 0` **para sempre**. Toda linha
escaneada que pertence ao turno é consumível; o que não se consome é só a
**fronteira**.

**Portanto o critério de "terminou" deixa de ser `rows === 0` e passa a ser
"a query após o cursor volta vazia"** (ver decisão 12). `rows` continua existindo
como métrica de leitura, mas **não** é condição de parada.

### 7. O flush por idade é o que substitui o limiar — **não é opcional**

**Decisão do dono (Q9, 2026-11-13): flush por idade, 30 min.**

Removido o limiar (decisão 1), um turno que não recebe `user` novo só sairia em
`session.idle`/CLI. Medido:

| | medido |
|---|---|
| conteúdo no **último turno** de cada sessão | **602 turnos = 43,6%** do conteúdo do corpus |
| desses, com <60 mensagens de conteúdo (não saem por teto) | **96,7%** |
| últimos turnos que **hoje** disparam por `>=20 linhas` e deixariam de disparar | **175 de 602 (29,1%)** |
| silêncio real de fim de turno até a próxima `user` | p50 **2,7 min**, p90 **16,6**, p99 **127** |

Com 30 min, o flush dispara em **41 de 932 turnos não-finais (4,4%)** — o p90 do
silêncio é 16,6 min, então o corte prematuro é raro. Alternativas medidas e
rejeitadas: 15 min (103 turnos, **11,1%**) e 60 min (21 turnos, 2,3%, mas até 1 h
de cauda).

Isto **não substitui** o `session.idle`/`drainAll`: continua sendo o fecho normal
de `session.idle` e do CLI `--ingest`. O timer é a rede que garante que um turno
abandonado não fique em memória indefinidamente.

### 8. A idempotência migra **junto**, e o cursor não é tocado

**Decisão do dono (Q8, 2026-11-13): junto com a P5, na S7b.**

Sob turnos, a chave `batchHash = djb2(role\0content)` (`batch.ts:31-39`) colide.
Medido **sob a definição oficial** (turno abre só em `user` com conteúdo, cap 60):

| chave | episódios | grupos colididos | episódios afetados | maior grupo |
|---|---|---|---|---|
| conteúdo só, janela de 20 linhas (hoje) | 2.086 | 14 | 32 | 4 |
| **conteúdo só, turno** | 1.594 | **19** | **42 (2,6%)** | **4** |
| **sessão + ids + conteúdo** | 1.594 | **0** | **0** | — |

O modo de falha é **perda silenciosa**, não duplicação: 41 dos 42 episódios
colididos seriam pulados por `hasSentBatch`. Os grupos são **conversas curtas
repetidas** ("Responda APENAS: OK", "diga OK", "Pode commitar") — e **16 dos 19
grupos são cross-session**, o que é precisamente o que o `sessionId` na chave
resolve. A marca `[session compacted]` (19 chars) **não** é o maior grupo sob a
definição oficial: o maior tem **4**.

> **Correção de uma medição anterior.** Uma versão anterior desta spec citou
> **108 episódios afetados, 20 grupos, maior grupo 66**. Aquele número foi obtido
> tratando `assistant` em `mode: "compaction"` como **abridor de turno** — uma
> definição que a própria spec **não** adota (decisão 2: só `user` com conteúdo
> abre turno). Sob a definição oficial, os episódios afetados são **42** e o maior
> grupo é **4**. A conclusão não muda (a chave de conteúdo perde episódios em
> silêncio, e `session+ids` elimina a colisão), mas o **tamanho** do problema cai
> 2,6×, e a spec não deve dimensionar trabalho por um número que ela mesma não
> reproduz.

**O cursor é a defesa primária e não muda** (§10.2): ele é por
`(time_created, id)`. Mas **atenção**: "independente do agrupamento" vale para
**não reler**, e **não** vale para o **cabeçalho** — ver a decisão 11, que trata o
turno herdado parcial. O resíduo da migração é de uma vez só: ~**226 sessões**
têm resto não consumido (o resto de `% 20` tem no máximo 19 linhas por
construção; pendentes de conteúdo p50 6 / p90 13).

Campo `strategy: "lines20-v1" | "turn-v1"` no `graph-ingest.json`, e **limpeza de
`sentBatchHashes` na troca de estratégia**. Não é por causa da colisão teórica de
djb2 entre as duas funções: é para que o arquivo não carregue 5.000 hashes mortos
que nunca mais serão comparados. Como o cursor está intacto, limpar não causa
reenvio.

### 9. **Sem cache em memória do turno aberto** — o custo medido não o justifica

Enquanto o turno está aberto, cada `message.updated` reavalia o turno inteiro.
Medido no corpus:

| | leituras | por linha |
|---|---|---|
| **hoje** (janela de 20 linhas, re-scan por evento) | 368.131 | **9,9×** |
| **com turno** (re-scan por evento) | 2.053.742 | **55,4×** |

São **5,58×** o custo de hoje — mas o custo **absoluto por evento** é o tamanho do
turno aberto: p50 **10** linhas, p90 45, p99 248, máx 470. Um `SELECT` indexado
(`message_session_time_created_id_idx`) de 10–248 linhas é sub-milissegundo.

O cache em memória por sessão eliminaria a releitura ao custo de um estado que
**duplica** o que o cursor já dá, e que se perde no restart — momento em que a
rotina teria de reconstruir o turno aberto de qualquer forma. Não se paga.
**Decisão: aceitar a releitura, sem cache.**

### 10. Teto de bytes da fatia: **48 KB**, constante, não config

O servidor recusa `body` acima de **65.536 bytes**
(`MAX_INGEST_BODY_BYTES`, `main.py:957`, checado em bytes, não chars). O cap de 60
mensagens **não** garante o teto: o p99 das mensagens é 9.418 bytes, então 60
delas podem passar de 500 KB. Medido com o cap de 60 e cabeçalho:

| métrica do corpo | valor |
|---|---|
| p50 | **4.309** bytes |
| p90 | 13.134 |
| p99 | 21.889 |
| máx | **35.366** |
| acima de 64 KB | **0** |

Com o teto de **48 KB** aplicado como critério de split: **0** fatias estouram e a
maior fica em **35.368 bytes**; o teto **nunca chega a cortar** neste corpus. É
guarda de segurança, não regra de negócio — daí ser constante e não config.

O cabeçalho de continuação **conta** no orçamento de bytes da fatia, porque ele
vai no corpo enviado.

**As unidades são bytes, e "KB" é 1024.** O teto é `MAX_SLICE_BYTES = 48 * 1024 =
49.152`, medido com `Buffer.byteLength(body, "utf8")` — **não** `body.length`, que
conta unidades UTF-16 e subestima texto multibyte em até 2×. O servidor também
checa bytes, então medir em chars deixaria passar corpo que ele recusa.

**O teto de 48 KB não é garantia de caber em 64 KB — e o cabeçalho quebra a
exceção da decisão 4.** A exceção "1 mensagem sozinha pode exceder o teto" foi
escrita pensando na mensagem *sem* cabeçalho. Com cabeçalho:

- cabeçalho de 40 KB + mensagem de 20 KB ≈ **61 KB** — acima do teto de 48 KB,
  abaixo dos 64 KB do servidor;
- cabeçalho de 50 KB + mensagem de 20 KB ≈ **71 KB** — **acima de 65.536**, e o
  servidor devolve **422**.

Medido: **0** mensagens de `user` acima de 40 KB e **1** acima de 20 KB no corpus
(maior `user` = **24.908 B**), então o caso **não ocorre hoje** — mas o corpus não
é um limite imposto, e nada impede um `user` grande amanhã. **Regra:** o
cabeçalho entra no orçamento; se `cabeçalho + 1 mensagem` exceder
`MAX_SLICE_BYTES` mas couber em 65.536, a fatia leva **só a mensagem**, com o
cabeçalho, e é aceita (é o caso legítimo de "1 mensagem sozinha"); se exceder
65.536, o cabeçalho é **truncado** com marca explícita
(`… [pedido truncado: N chars]`) até caber, e o truncamento é **logado**. O corpo
enviado **nunca** passa de 65.536 bytes — esta é a garantia, e ela tem teste.

### 11. O turno **herdado** da migração não tem cabeçalho — e isso é tratado

O cursor preservado garante que a migração não relê nada. Mas ele pode estar **no
meio de um turno**: o estado legado `lines20-v1` avança de 20 em 20 linhas e
**não** respeita fronteira. Exemplo real: cursor em `msg_019`, turno aberto em
`msg_000` (a `user`), com `msg_020..msg_024` pendentes.

Na primeira leitura em `turn-v1`, a `user` de `msg_000` está **antes** do cursor e
é invisível. A fatia sairia só com `assistant`, sem cabeçalho — violando a decisão
5 (continuação leva o pedido) e produzindo um episódio que a nova estratégia
jamais geraria.

**Regra: ao migrar, o cursor da sessão recua até o abridor do turno corrente.** A
migração é o único momento em que "andar para trás" é correto, e ela é segura
porque roda **uma vez**, com o estado ainda em disco e antes de qualquer envio:

1. para cada sessão em `sessions`, procurar para trás a última `user` **com
   conteúdo** com `(time_created, id) <= cursor`;
2. se existir, o cursor passa a apontar para a linha **anterior** a ela — assim a
   `user` volta a ser lida e o turno é remontado inteiro;
3. se não existir (sessão começa com `assistant`), o cursor fica como está.

**Custo medido:** ~**226 sessões** têm resto não consumido, com pendência de
conteúdo p50 **6** / p90 **13**. O recuo relê essas mensagens uma vez. Elas **não**
são reenviadas, porque o hash novo (`session+ids+content`) também muda com o
recuo — o que muda é que o episódio passa a ser o turno **inteiro** com o pedido,
não um fragmento. O reenvio de conteúdo já aceito só ocorreria se o mesmo
intervalo de ids fosse enviado duas vezes; não é o caso, porque o cursor recuado
produz um intervalo **maior** e o hash é diferente.

### 12. Terminação do dreno: **query vazia**, não `rows === 0`

O laço de `drainAll` hoje termina em `rows === 0` (`routine.ts:325`). Com a
decisão 6, `rows` pode ser `> 0` e ainda assim não haver nada a enviar nem a
consumir (só linhas não-conteúdo já consumidas). A condição correta é: **a leitura
após o cursor não devolve nenhuma linha**. `rows` fica só como métrica de log.

O laço também precisa de um teto de passadas (o `guard` atual, 10.000) como
proteção contra bug de progresso — mas o teto **não substitui** a garantia de
progresso: toda passada que devolve linhas deve consumir ao menos uma, senão o
`readTurn` está errado e o teste com turno só-de-tool deve pegá-lo.

---

## Stories

### E4-S7a — Leitura por turno: contagem por conteúdo e cursor janela≠consumida

**Entrega:** `src/ingest/db.ts` — `readTurn` substitui `readBatch` no caminho da
rotina; `src/ingest/routine.ts` usa a nova leitura e envia **um turno** por
passada.

**Por que uma leitura nova e não um parâmetro de `readBatch`.** O contrato muda em
três eixos ao mesmo tempo: (a) a unidade de parada deixa de ser `LIMIT` de linhas
e passa a ser fronteira de turno; (b) `last` deixa de ser "última linha lida" e
passa a ser "última linha consumida"; (c) o resultado precisa de `closed`/`more`.
Mudar três coisas num nome só esconde a migração. `readBatch` **é removida** —
não fica como wrapper.

```ts
/** Fatia de um turno, pronta para virar episódio. */
export interface TurnRead {
  /** Mensagens COM CONTEÚDO da fatia, na ordem do banco. Nunca vazio se `last` mudou. */
  messages: IngestMessage[];
  /** `user` que abriu o turno. Presente sempre que o abridor foi lido (inclui a 1ª fatia). */
  opener: IngestMessage | null;
  /** `true` = esta fatia é continuação (o abridor NÃO está em `messages`). */
  isContinuation: boolean;
  /** Cursor da última linha do turno ESCANEADA e consumível (inclui cauda sem conteúdo). */
  last: SessionCursor | null;
  /** Linhas escaneadas nesta passada (inclui sem conteúdo e a espiada de `more`). */
  rows: number;
  /** Ver a tabela de decisão 3: (true,false) | (true,true) | (false,false). */
  closed: boolean;
  /** `true` ⇒ o turno fechou e ainda há mais conteúdo dele. */
  more: boolean;
}

export interface TurnLimits {
  /** Teto de mensagens COM CONTEÚDO na fatia. */
  maxMessages: number;
  /** Teto de BYTES do corpo (inclui cabeçalho). */
  maxBytes: number;
  /** `true` = tratar o turno aberto como fechado (idade vencida). */
  closedByAge: boolean;
}

export function readTurn(
  backend: SqliteBackend,
  sessionId: string,
  cursor: SessionCursor,
  limits: TurnLimits,
  onPoison?: (msgId: string) => void,
): TurnRead;

/** `true` quando não há NENHUMA linha após o cursor (fim da sessão). */
export function isExhausted(
  backend: SqliteBackend,
  sessionId: string,
  cursor: SessionCursor,
): boolean;
```

**`opener` × `isContinuation`: por que dois campos.** A versão anterior tinha
`header` fazendo dois papéis ao mesmo tempo — "quem abriu o turno" e "esta fatia é
continuação" —, e as duas coisas não coincidem: na 1ª fatia há abridor e **não**
há continuação. Separar elimina a ambiguidade de `renderBody` (que recebe
`opener` e decide pelo `isContinuation`) e a de `closed`/`more`.

**Paginação interna.** A query continua `WHERE session_id = ? AND (time_created >
? OR (time_created = ? AND id > ?)) ORDER BY time_created ASC, id ASC`, com
`LIMIT` de **página = 256** — mas agora em **laço**, porque o tamanho do turno não
é conhecido a priori. O laço para em: fronteira (próximo `user` com conteúdo),
`maxMessages`, `maxBytes`, ou fim da sessão. Custo medido de linhas escaneadas por
episódio: p50 **21**, p90 111, p99 **381**, máx **516** — 256 cobre ~90% em uma
query e no máximo 3 no p99.

**Disciplina do cursor (decisão 6).** `last` recebe a última linha **escaneada e
consumível** do turno — **inclui a cauda sem conteúdo**, exclui a `user` de
fronteira e tudo depois dela. Este é o ponto mais fácil de errar da epic, e por
isso tem dois testes dedicados: fronteira não consumida **e** cauda só-de-tool
avançando.

**Critérios de aceite:**

- Um turno real do banco vira **um** corpo, começando por `user:`.
- O cursor nunca ultrapassa a `user` de fronteira.
- O cursor **sempre** avança quando há linha do turno lida, inclusive quando não
  há conteúdo (senão a cauda trava o dreno).
- Mensagem sem conteúdo **não** conta para `maxMessages`, mas **conta** em `rows`.
- `[session compacted]` conta como conteúdo (é o único caso de assistente sem
  `part` textual que entra).
- Turno sem `user` (início de sessão, ou herdado sem recuo) lê normalmente com
  `opener = null` e `isContinuation = false`.
- `closed = false` **nunca** vem com `more = true`.
- `IngestReadError` continua sem avançar o cursor.

**Testes:**

| teste | arquivo | caso | esperado |
|---|---|---|---|
| `s7a_turn_read_single` | `tests/ingest.test.ts` | 1 user + 3 assistant, 1 turno | `messages.length = 4`, `closed = true`, `more = false`, `opener` é o `user`, `isContinuation = false` |
| `s7a_turn_open_at_tail` | idem | user + 2 assistant, sem próximo user | `closed = false`, `more = false` |
| `s7a_turn_frontier_stops` | idem | 2 turnos completos | a 1ª leitura para no 1º turno; o 2º turno **não** entra |
| `s7a_frontier_user_not_consumed` | idem | 2 turnos | `last` = última linha do 1º turno; 2ª leitura **começa** na `user` do 2º |
| `s7a_tail_noncontent_consumed` | idem | user + assistant + 29 linhas `tool` | `messages.length = 2` **e** `last` na 29ª linha `tool`; 2ª leitura devolve 0 linhas |
| `s7a_tail_only_turn_no_deadlock` | idem | turno cujo conteúdo já foi consumido, resta só `tool` | 1ª leitura: `messages = []`, `last` avança; `isExhausted` = `true` na seguinte |
| `s7a_content_count_ignores_nontext` | idem | 30 linhas, só 4 com texto | `maxMessages = 4` não corta; `rows = 30` |
| `s7a_user_without_text_does_not_open` | idem | `user` sem texto no meio do turno | não divide o turno; não vira `opener` |
| `s7a_opener_null_before_first_user` | idem | assistant antes de qualquer `user` | turno lido, `opener = null` |
| `s7a_pagination_internal` | idem | turno de 300 linhas com `maxMessages = 200` | `rows > 256` (paginação), `messages.length = 200`, `more = true` |
| `s7a_compaction_counts_as_content` | idem | `assistant` com `mode: "compaction"` | entra nas `messages` |
| `s7a_read_error_no_advance` | idem (migra `s2_read_error_does_not_advance`) | falha em `part` | lança; cursor intacto |

---

### E4-S7b — Estado versionado e hash `session+ids+content`

**Entrega:** `src/ingest/state.ts` (`strategy` em `IngestState`, `emptyState`,
`loadState`, `saveState`), `src/ingest/batch.ts` (`batchHash`),
`src/ingest/routine.ts` (migração na carga, **fora** do `onReset`) e
`src/ingest/db.ts` (lookup reverso do abridor para o recuo do cursor).

```ts
export type IngestStrategy = "lines20-v1" | "turn-v1";

export interface IngestState {
  strategy?: IngestStrategy;      // ausente = "lines20-v1" (estado legado)
  sessions: Record<string, SessionCursor>;
  sentBatchHashes: string[];
  sentBatches?: SentBatchAudit[];
}
```

```ts
// batch.ts — djb2 inalterado; a ENTRADA muda.
// chave: session\0firstId\0lastId\0role\0content…  (marcador de episódio novo)
export function batchHash(messages: IngestMessage[], sessionId: string): string;
```

**Por que `sessionId` como parâmetro e não campo de `IngestMessage`.**
`IngestMessage` já é por sessão; acrescentar `session_id` em cada item duplicaria
o dado 60× por lote e obrigaria a mudar a fixture inteira. O parâmetro é explícito
e o compilador **obriga** quem chama a passar a sessão — que é exatamente a
propriedade que faltava na chave antiga.

**`loadState`/`emptyState` precisam mudar — sem isso `strategy` não persiste.**
O `loadState` atual **descarta campos desconhecidos** (`state.ts:101-122` devolve
um objeto novo com `sessions`/`sentBatchHashes`/`sentBatches`, sem repassar nada
mais), e `emptyState()` não tem `strategy`. Se só a interface mudar, `strategy`
seria lida e **perdida** no `return`, e a migração rodaria a cada passada. A S7b
entrega, portanto:

- `emptyState()` devolve `{ strategy: "turn-v1", sessions: {}, sentBatchHashes: [],
  sentBatches: [] }` — estado **novo** já nasce na estratégia nova;
- `loadState` lê `strategy` e o preserva no retorno, normalizando ausente ⇒
  `"lines20-v1"` e valor inválido ⇒ `"lines20-v1"` (com log de shape, não reset);
- `saveState` já serializa o objeto recebido — nada a fazer.

**Migração (na carga do estado, dentro do mutex do workspace):**

1. `strategy` ausente ou inválido ⇒ tratado como `"lines20-v1"`.
2. `strategy === "lines20-v1"` ⇒ grava `"turn-v1"`, **limpa
   `sentBatchHashes`**, **preserva `sessions`** e `sentBatches`, **recua o cursor
   de cada sessão até o abridor do turno** (decisão 11) e loga **uma vez**
   `ingest: estratégia migrada lines20-v1 → turn-v1 (cursor recuado ao abridor,
   hashes limpos)`.
3. `strategy === "turn-v1"` ⇒ nada.

**O predicado é `strategy`, e só ele — não a config.** A versão anterior dizia
"se a config tem `batch_size` no regime novo", o que é indecidível: um operador com
`batch_size = 20` explícito (o limiar antigo) ficaria indistinguível de um teto 20
novo. A versão de estratégia é a única fonte de verdade.

**O log da migração NÃO usa `onReset`.** O canal atual (`loadState(path, undefined,
reason => …)`, `routine.ts:173-178`) classifica tudo como reset e deduplica por
`resetClass`, então uma migração apareceria como `estado resetado (…)` — o
operador leria "perda" quando o cursor foi preservado. A migração é feita **em
`ingestOnce`, após o `loadState`**, com `saveState` próprio e **dedup próprio por
`statePath`** (um `Set` irmão do `resetLogged`), nunca passando por `onReset`.

**Trade-off da limpeza de hashes (assumido).** Limpar `sentBatchHashes` remove a
barreira secundária que hoje segura reenvio depois de um **L-3 futuro** (estado
perdido ou corrompido): com o arquivo perdido, o cursor volta ao início e os hashes
antigos não existem mais para barrar. O L-1 já aceita perda; isto aumenta a
**duplicação** num cenário de reset, não a perda. O teste pina
`sessions` preservado + `sentBatchHashes = []` + `sentBatches` preservado, para que
a decisão seja explícita.

**Critérios de aceite:**

- Estado legado sem `strategy` carrega como `lines20-v1` e migra uma vez.
- `loadState` **preserva** `strategy`; `emptyState()` já vem com `turn-v1`.
- Migrar **preserva** `sessions` e `sentBatches`, **zera** `sentBatchHashes` e
  **recua** cada cursor ao abridor do turno corrente.
- A migração é logada **uma vez por `statePath`**, com texto de migração — **nunca**
  com a mensagem de "estado resetado".
- Dois lotes de conteúdo idêntico em sessões diferentes **não** colidem.
- Dois lotes com o mesmo conteúdo no **mesmo** turno **não** colidem, porque
  `firstId`/`lastId` diferem.
- Um lote de sessão A e outro de sessão B com conteúdo idêntico (o caso real:
  "Responda APENAS: OK") **não** colidem — 16 dos 19 grupos medidos são
  cross-session.
- A migração é **idempotente**: rodar de novo sobre `turn-v1` não muda nada.

**Testes:**

| teste | arquivo | caso | esperado |
|---|---|---|---|
| `s7b_strategy_default_legacy` | `tests/ingest.test.ts` | estado sem `strategy` | lê como `lines20-v1` |
| `s7b_state_load_preserves_strategy` | idem | JSON com `strategy: "turn-v1"` | `loadState().strategy === "turn-v1"` |
| `s7b_state_invalid_strategy_falls_back` | idem | `strategy: "v9"` | vira `lines20-v1`, sem reset |
| `s7b_strategy_migrates_once` | idem | carrega + salva | `turn-v1`; `sessions`/`sentBatches` intactos; hashes vazios; log 1× |
| `s7b_strategy_no_remigrate` | idem | já `turn-v1` | nada muda; sem log |
| `s7b_migration_log_is_not_reset` | idem | migração | log contém "migrada" e **não** contém "resetado" |
| `s7b_migration_rewinds_to_opener` | idem | cursor no meio de turno | cursor recua para antes do `user` abridor; turno remonta inteiro com `opener` |
| `s7b_migration_no_opener_keeps_cursor` | idem | sessão começa com `assistant` | cursor inalterado |
| `s7b_hash_no_collision_across_sessions` | idem | mesmo conteúdo, 2 sessões | hashes diferentes |
| `s7b_hash_same_content_diff_ids` | idem | 4 lotes com o mesmo texto e ids distintos | 4 hashes distintos |
| `s7b_hash_cross_session` | idem | mesmo conteúdo em 2 sessões | hashes distintos (16 grupos reais são assim) |
| `s7b_hash_deterministic` | idem (migra `batch_hash_deterministic`) | mesmo lote/sessão | hash igual; conteúdo, role ou id muda ⇒ muda |
| `s7b_hash_ids_matter` | idem | mesmo conteúdo, ids diferentes | hashes diferentes |

---

### E4-S7c — Split: teto de mensagens, teto de bytes e cabeçalho em toda fatia

**Entrega:** `src/ingest/batch.ts` (`renderBody` com cabeçalho),
`src/ingest/routine.ts` (laço de fatias), `src/config.ts` + `src/types.ts` +
`src/config.ts:configStateFrom` (`batch_size` 60), `src/index.ts` e
`src/cli.ts` (repasse da config).

```ts
/**
 * Corpo do episódio.
 * - `isContinuation = false`: corpo = `messages` (a 1ª já começa no `opener`).
 * - `isContinuation = true`: corpo = `opener` (texto integral) + `messages`.
 * O chamador não passa `opener` duas vezes: a 1ª fatia não o repete.
 */
export function renderBody(
  messages: IngestMessage[],
  opener: IngestMessage | null,
  isContinuation: boolean,
): string;
```

**Regra do laço** (substitui o laço por `pendentes`):

- `message.updated` (`drainAll = false`): laço **enquanto `closed`** — envia todas
  as fatias fechadas e **para** na primeira fatia de turno aberto.
- `session.idle` / CLI (`drainAll = true`, `closedByAge = true`): envia tudo,
  inclusive o turno aberto, até `isExhausted` (decisão 12).
- Timer de idade: `drainAll = true` **e** `closedByAge` checado pelo relógio — o
  turno só fecha se a idade venceu (decisão 7).

**O laço de `!drainAll` hoje faz UMA passada** (`routine.ts:315-322`). A S7c muda
isso: com turno fatiado, uma única passada deixaria 4 fatias de um turno de 261
mensagens para 4 eventos futuros. O laço passa a continuar enquanto `closed`.

Isso resolve o turno de 261 mensagens: as 5 fatias saem na **mesma** sequência de
passadas do evento que detectou o excesso.

**Critérios de aceite:**

- Cap 60: nenhuma fatia tem mais de **60** mensagens com conteúdo.
- Teto 48 KB: nenhuma fatia tem mais de **49.152 bytes**, exceto a fatia de **1**
  mensagem que sozinha excede — e o corpo **nunca** passa de **65.536 bytes**
  (cabeçalho truncado com marca se necessário; decisão 10).
- Fatia de continuação (2ª em diante) contém o texto **integral** da `user` do
  turno no topo.
- A 1ª fatia **não** repete o `user`.
- `more = true` ⇒ a próxima leitura é continuação com o mesmo `opener` e
  `isContinuation = true`.
- Teto e fronteira coincidindo (exatamente 60 msgs) ⇒ `more = false`.
- `batch_size = 60` é o default; `0`/negativo/inválido cai no default.

**Testes:**

| teste | arquivo | caso | esperado |
|---|---|---|---|
| `s7c_cap_sixty` | `tests/ingest.test.ts` | turno com 130 msgs de conteúdo | 3 fatias (60/60/10); `more` true nas duas primeiras |
| `s7c_cap_exact_no_false_more` | idem | turno com exatamente 60 msgs + `user` seguinte | 1 fatia, `more = false`, `closed = true` |
| `s7c_cap_counts_content_only` | idem | turno com 200 linhas e 60 com texto | 1 fatia; não parte |
| `s7c_byte_cap_splits` | idem | 3 msgs de 20 KB | 2 fatias; nenhuma acima de 49.152 B |
| `s7c_single_message_over_cap` | idem | 1 msg de 50 KB | 1 fatia; **não** pica a mensagem |
| `s7c_header_full_text` | idem | `user` de 5.000 chars | cabeçalho com os 5.000 chars, sem truncar |
| `s7c_header_every_slice` | idem | 130 msgs ⇒ 3 fatias | as fatias 2 e 3 **ambas** contêm o `user` |
| `s7c_header_counts_toward_bytes` | idem | `user` de 40 KB + msg de 20 KB | corpo ≈61 KB: aceito (1 msg sozinha), **não** dividido |
| `s7c_header_too_big_truncates` | idem | `user` de 50 KB + msg de 20 KB | cabeçalho truncado com marca; corpo ≤ 65.536 B; log emitido |
| `s7c_body_never_exceeds_64k` | idem (propriedade) | varredura de tamanhos | todo corpo ≤ 65.536 B |
| `s7c_utf8_bytes_not_chars` | idem | 20 KB de emoji (40k units UTF-16) | medido em bytes (`Buffer.byteLength`) |
| `config_ingest_defaults` | `tests/config.test.ts` (migra) | — | `batch_size = 60` |
| `config_ingest_env` | `tests/config.test.ts` | env `BATCH_SIZE=60` | honrado end-to-end |
| `config_state_from_batch` | `tests/config.test.ts` | `configStateFrom` | repassa `batch_size` |

---

### E4-S7d — Fim do limiar e flush por idade (30 min)

**Entrega:** `src/ingest/batch.ts` (remove `shouldSend`), `src/ingest/routine.ts`
(remove o portão; `closedByAge` no `readTurn`; `IngestOutcome.closed`),
`src/hooks/ingest.ts` (timer por sessão + `dispose`), `src/config.ts` +
`src/types.ts` (`ingest.turn_max_age_ms`), `src/index.ts` e `src/cli.ts` (repasse).

```ts
export interface IngestConfig {
  enabled: boolean;
  /** Teto de mensagens COM CONTEÚDO por episódio (não é limiar). */
  batch_size: number;
  /** Idade que fecha um turno aberto (default 1_800_000 = 30 min). */
  turn_max_age_ms: number;
  max_hashes: number;
}

export interface IngestOutcome {
  sent: boolean;
  /** Linhas escaneadas nesta passada (métrica; NÃO é condição de parada). */
  rows: number;
  /** `true` = a leitura terminou porque não há mais linha após o cursor. */
  exhausted?: boolean;
  /** `true` = a fatia fechou; o laço pode continuar drenando. */
  closed?: boolean;
  hash?: string;
  jobId?: string;
  msgs?: number;
  cursorAdvanced?: boolean;
}
```

**Portão removido.** Sai o bloco `if (!drainAll && !shouldSend(...))`
(`routine.ts:194-205`). A passada agora:

- lê o turno;
- se **aberto** e `closedByAge === false` → **não envia** e retorna
  `closed: false` (o laço de `message.updated` para);
- se **fechado** (fronteira, teto, `drainAll`, ou idade vencida) → envia e retorna
  `closed: true`.

**`closedByAge` × `drainAll` — a matriz que a versão anterior não tinha.** Os dois
parâmetros existem por motivos diferentes e não podem ser confundidos:

| origem | `drainAll` | `closedByAge` | efeito |
|---|---|---|---|
| `message.updated` | `false` | `false` | só turno **fechado**; para na fronteira |
| `session.idle` | `true` | **`true`** | fecha o turno aberto **agora** (o evento significa ocioso) |
| CLI `--ingest` | `true` | **`true`** | idem (dreno explícito do operador) |
| timer de idade | `true` | **`true`** | só dispara quando o relógio já venceu `turn_max_age_ms` |

A diferença entre as três últimas linhas é **quem decide que venceu**: `idle` e CLI
**afirmam** que o turno acabou; o timer **verifica** a idade. Todos passam
`closedByAge = true`; o timer só chama quando `now - turnStartedAt >=
turn_max_age_ms`. Sem essa matriz, `idle`/CLI com `closedByAge = false` deixariam o
turno aberto não enviado e logariam "drenado" sem ter enviado.

**Timer — onde vive e por quê.** O hook é instanciado **uma vez por boot, por
workspace** (`ingestHook({ cfg, dbPath, statePath, client })`,
`index.ts:209-219`). O `Map` fica na **closure do hook**, não em módulo: assim a
chave `sessionId` nunca cruza workspaces. Chave = `sessionId`; valor =
`{ timer, statePath, turnStartedAt }`. `statePath` é redundante com o hook mas
torna o timer auto-descritivo e o teste independente.

Ciclo de vida:

1. ao fim de uma passada, **ler o último `IngestOutcome`**: se `closed === false`
   (turno aberto), armar/rearmar o timer, **cancelando o anterior** se houver;
2. se `closed === true` (turno fechou), **cancelar** e remover a entrada;
3. `setTimeout(...).unref()` **sempre**;
4. `dispose()` percorre o `Map`, `clearTimeout` em todos e limpa;
5. **nunca** armar timer quando `outcome.rows === 0 && outcome.exhausted` (nada
   pendente) — evita timer perpétuo em sessão ociosa.

**Corrida com o mutex (obrigatório tratar).** `runIngest` serializa por
`withWorkspaceLock` e tem `pendingDrain: Set<string>` (`routine.ts:77,296,318`)
para consolidar um `idle` que chega durante uma passada. O timer é **mais um
chamador** e cai na mesma corrida. Duas regras:

1. `pendingDrain` passa de `Set<string>` para
   `Map<string, { closedByAge: boolean }>`, e o pedido consolidado **preserva o
   flag** — senão um timer perdido vira um dreno normal sem idade, e o turno jovem
   sai cedo.
2. Se quem segura a trava terminar com o turno **aberto**, ele **arma o timer**
   depois de consumir (ou não) o `pendingDrain`. Assim nenhum pedido de idade se
   perde.

O hash barra envio duplicado se, por qualquer motivo, o mesmo intervalo sair duas
vezes (timer + evento). Isso é **defesa secundária**: a garantia primária é o
cursor.

**Por que 30 min e não "espera o `idle`":** ver o achado do Problema. O `idle` não
é observável no `kilo.db` (0 eventos `session.idle`), então depender dele é apostar
num sinal que ninguém consegue demonstrar. O timer é determinístico e testável sem
esperar 30 minutos (o teste injeta o relógio).

**Config `turn_max_age_ms`:** `resolvePositiveInt` (0/negativo/inválido ⇒
**1.800.000**, nunca "desliga"), env
`KILOCODE_GRAPH_INGEST_TURN_MAX_AGE_MS`, e **clamp de máximo em 7 dias**
(604.800.000 ms) — acima disso o `setTimeout` estoura o limite de 32 bits do Node e
dispara **imediatamente**, que é o oposto do pedido. O clamp é logado.

**Critérios de aceite:**

- `shouldSend` **não existe** mais (`rg "shouldSend" src/` = 0).
- `message.updated` com turno **fechado** envia; com turno **aberto** não envia.
- `session.idle` e CLI fecham o turno aberto **mesmo jovem** (`closedByAge`).
- Nenhum turno fica preso mais de `turn_max_age_ms` + um ciclo de timer.
- Timer com `unref`; `dispose` limpa; nada arma timer sem pendência; um timer por
  sessão (o anterior é cancelado antes de armar outro).
- `pendingDrain` **preserva** o flag de idade.
- `KILOCODE_GRAPH_INGEST_TURN_MAX_AGE_MS` honrado; inválido ⇒ default;
  > 7 dias ⇒ clamp logado.
- `ingestOnce`, `runIngest`, `IngestConfig` e os **quatro** chamadores de config
  (`config.ts` DEFAULTS, `types.ts`, `configStateFrom`, `index.ts`, `cli.ts`)
  repassam `turn_max_age_ms` — sem isso o `tsc` quebra ou o CLI usa `undefined`.

**Testes:**

| teste | arquivo | caso | esperado |
|---|---|---|---|
| `s7d_no_threshold_open_turn` | `tests/ingest.test.ts` | 3 msgs, turno aberto, `drainAll=false` | **não** envia; `closed = false` |
| `s7d_frontier_sends` | idem | 2 turnos, `drainAll=false` | envia o 1º turno; para no aberto |
| `s7d_drain_sends_open` | idem | turno aberto, `drainAll=true, closedByAge=true` | envia |
| `s7d_drain_all_closed_slices` | idem | turno de 130 msgs, `drainAll=false` | envia as 3 fatias na **mesma** chamada |
| `s7d_drain_terminates_on_exhausted` | idem | turno só-de-tool após conteúdo | dreno termina (`exhausted`), sem girar |
| `s7d_age_flush` | idem | turno aberto, relógio +31 min | envia com `closedByAge` |
| `s7d_age_under_limit` | idem | turno aberto, +29 min | não envia |
| `s7d_pending_drain_keeps_age_flag` | idem | `idle` durante passada normal | o pedido consolidado leva `closedByAge = true` |
| `s7d_timer_unref` | idem | timer criado | `hasRef() === false` |
| `s7d_timer_rearmed_not_duplicated` | idem | 2 passadas com turno aberto | 1 timer vivo |
| `s7d_timer_cleared_on_close` | idem | turno fecha | timer cancelado |
| `s7d_dispose_clears_timers` | idem | `dispose` com turno aberto | nenhum timer vivo |
| `s7d_no_timer_without_pending` | idem | sessão sem pendência | nenhum timer armado |
| `s7d_timer_per_workspace` | idem | 2 hooks com `statePath` distintos | nenhum dispara no estado do outro |
| `config_ingest_turn_max_age` | `tests/config.test.ts` | default | 1.800.000 ms |
| `config_ingest_turn_max_age_invalid` | idem | `0`/`-5`/`abc`/`2.5` | default |
| `config_ingest_turn_max_age_clamp` | idem | `999999999` | clamp 7 dias + log |

---

### E4-S7e — Fechamento: E2E, fixture realista, docs e zero marcadores

**Entrega:** `tests/e2e/test_e2e_ingest.test.ts` migrado, fixture `genMsgs`
substituída, `docs/ARCHITECTURE.md`, `src/README.md`, `docs/PRD.md` (FR-204),
`BACKLOG.md`, `specs/e4-stories.md` (nota de emenda).

**A fixture `genMsgs` deixa de servir.** Ela alterna `user`/`assistant` 1:1
(`tests/ingest.test.ts:105`), o que dá **32 turnos** em 63 mensagens. O banco real
tem razão **8,6:1** e turno p50 de **4** mensagens de conteúdo. Uma fixture 1:1
testa um mundo que não existe: é por isso que os testes da janela por linhas
"passavam" com números que não se traduzem em produção.

**Substituta:** `genTurns(spec)` com descritores, não só `{users, perTurn}` — a
assinatura mínima **não expressa** os casos que a spec exige (turno sem `user`,
`user` sem texto no meio, mensagem gigante, `mode: "compaction"`, linhas de cauda
sem conteúdo). O contrato é:

```ts
interface TurnSpec {
  /** Texto (ou tamanho) do `user` abridor. `null` = turno sem abridor. */
  opener: { text?: string; bytes?: number } | null;
  /** Réplicas de `assistant` no turno, com texto de `bytes` cada. */
  assistants?: { count: number; bytes?: number }[];
  /** Linhas sem conteúdo (tool/reasoning) em posições declaradas. */
  nonContent?: { count: number; role?: "assistant" | "user"; mode?: string }[];
  /** `user` sem texto (não abre turno). */
  silentUser?: boolean;
}

function genTurns(specs: TurnSpec[]): { rows: DbRow[]; expected: { turns: number; episodes: number } };
```

Ela devolve as linhas **e** a expectativa calculada (nº de turnos e de episódios),
para o teste comparar contra o resultado em vez de repetir a lógica de split — que
é exatamente o erro que a fixture 1:1 cometia (o teste "sabia" o resultado por
alternância, não por turno).

**Superfície completa que a epic toca.** Nenhuma story anterior listava isto por
inteiro, e é onde a implementação quebra silenciosamente (`tsc` ou import). A S7e
confirma que **cada linha** foi tratada:

| ponto | arquivo:linha | story dona |
|---|---|---|
| `shouldSend` export | `batch.ts:86` | S7d (remove) |
| `shouldSend` import (rotina) | `routine.ts:23` | S7d |
| `shouldSend` import (teste) | `tests/ingest.test.ts:25` | S7e |
| `readBatch` export + tipo `ReadBatch` | `db.ts:130,351` | S7a |
| `readBatch` import (rotina) | `routine.ts:24` | S7a |
| `readBatch` import (teste) | `tests/ingest.test.ts:35` | S7e |
| `readBatch` documentado | `src/README.md:214` | S7e |
| `rows` em `IngestOutcome` | `routine.ts:107-122` | S7d (nova semântica) |
| log `ingest sent … rows=…` | `routine.ts:253-257` | S7d/S7e |
| `totalRows`/`rows` no CLI | `cli.ts:330,350,364` | S7d |
| `DEFAULTS.ingest` | `config.ts:150-160` | S7c (`batch_size`), S7d (`turn_max_age_ms`) |
| `Config.ingest` | `types.ts:347-356` | S7c/S7d |
| `configStateFrom().ingest` | `config.ts:960-997` | S7c/S7d |
| repasse no boot | `index.ts:209-214` | S7c/S7d |
| repasse no CLI | `cli.ts:317-322` | S7c/S7d |
| `IngestState` / `emptyState` / `loadState` | `state.ts:42,52,101-122` | S7b |
| `batchHash` chamadas (sem `sessionId`) | `routine.ts:222`, `tests` | S7b |
| `pendingDrain: Set` | `routine.ts:77` | S7d (`Map` com flag) |

**Testes quebrados e seu destino** (levantados por leitura do arquivo; a execução
confirma — **12 testes** chamam `readBatch` direto, além dos de limiar):

| teste | arquivo:linha | por que quebra | destino |
|---|---|---|---|
| `batch_threshold` | `ingest.test.ts:197` | pina `shouldSend` | **removido** (S7d) |
| `s2_rows_threshold_semantics` | `:1534` | pina o limiar por linhas | **removido** (S7d) |
| `ingest_once_sends_at_threshold` | `:412` | "lote cheio" | reescrito → `s7d_frontier_sends` |
| `ingest_once_below_threshold` | `:435` | envia nada abaixo do limiar | reescrito → `s7d_no_threshold_open_turn` |
| `db_read_batch` | `:278` | `readBatch` removida | reescrito → `s7a_turn_read_single` |
| `db_read_batch_cursor_advances` | `:291` | idem | reescrito → `s7a_frontier_user_not_consumed` |
| `db_read_batch_skips_nontext` | `:302` | idem | reescrito → `s7a_tail_noncontent_consumed` |
| `db_read_batch_other_session` | `:314` | idem | reescrito sobre `readTurn` |
| `s2_offset_regression` | `:731` | `readBatch` direto | migra para `readTurn` |
| `s2_read_error_does_not_advance` | `:762` | idem | → `s7a_read_error_no_advance` |
| `s2_poison_row_logged` | `:810` | idem | migra para `readTurn` |
| `s2_offset_regression_realsqlite` | `:907` | idem + guarda de shape (`OFFSET`) | migra; a guarda passa a valer para a query paginada |
| `adv_part_json_null_does_not_stick` | `:1046` | `readBatch` direto | migra para `readTurn` |
| `adv_message_data_scalar_poison` | `:1074` | idem | migra |
| `adv_null_timestamp_not_epoch_zero` | `:1098` | idem | migra |
| `state_empty_default` | `:327` | `deepEqual` sem `strategy` | atualiza para incluir `strategy: "turn-v1"` |
| `state_load_valid` / `s4_l3_reset_logged` | `:359,338` | shape sem `strategy` | atualiza |
| `s3_owner_example_63_20` | `:1334` | 63 alternadas = 32 turnos | reescrito com `genTurns` |
| `s3_remainder_5` | `:1353` | 5 alternadas = 3 turnos | reescrito com `genTurns` |
| `s3_trigger_difference` | `:1380` | pina a diferença por limiar | reescrito → turno aberto vs. drenado |
| `adv_dropped_idle_drain_is_coalesced` | `:1117` | 7 alternadas = 4 turnos; espera 2 lotes | reescrito com `genTurns` |
| `adv_config_batch_size_positive` | `:1210` | asserta `shouldSend` | passa a assertar só a config |
| `config_ingest_defaults` | `config.test.ts:293` | default 20 | default 60 |
| `config_ingest_env` | `config.test.ts:302` | `BATCH_SIZE` | atualiza |
| `config_ingest_batch_size_positive` | `config.test.ts:~320` | default 20 | default 60 |
| `e2e: … abaixo do limiar` | `e2e/test_e2e_ingest.test.ts:222` | pina o limiar | reescrito para turno aberto |
| `e2e: session.idle drena o resto` | `:289` | 23 alternadas = 12 turnos | reescrito com `genTurns` |
| `createKiloDb` / `BATCH = 20` | `:45,76` | fixture 1:1; asserts em `:207,257,332-346,459` | `genTurns` |

**E2E novo (gated) — o que só o servidor prova, e como evitar flakiness:**

| teste | o que faz | anti-flake |
|---|---|---|
| `e2e: turno inteiro vira um episódio com o pedido no topo` | 3 turnos; `message.updated` do 2º envia o 1º; corpo começa por `user:` | espera o **1º** fato aparecer antes de asserir ausência do 2º (o worker é serial, ~70–115 s/job) |
| `e2e: turno que excede o cap gera continuação com o cabeçalho` | 1 turno de 70 msgs de conteúdo; 2 lotes; 2º corpo contém o `user` | assere pelo **estado** (`sentBatches`) + `waitForFact` do marcador da 2ª fatia |
| `e2e: flush por idade envia o turno aberto` | turno aberto + `turn_max_age_ms` curto via `options.ingest` | usa `turn_max_age_ms: 1000` (a option é `Record<string, unknown>` e não tem schema que a rejeite) e `waitForFact` com timeout próprio |

**Docs a sincronizar** (a `ARCHITECTURE.md` é a autoridade única do "coerente"):

| arquivo | o que muda |
|---|---|
| `docs/ARCHITECTURE.md:327` | `batch.ts` — "limiar" → "teto por episódio" |
| `docs/ARCHITECTURE.md:444-464` | seção de ingest: remover djb2 `role\0content` e "limiar"; entrar `session+ids+content` e `strategy` |
| `docs/ARCHITECTURE.md:450` | tabela de gatilhos — `rows >= batch_size` → fronteira de turno |
| `docs/ARCHITECTURE.md:466-481` | fluxo do `message.updated` — "se o lote encheu" → "se o turno fechou" |
| `docs/ARCHITECTURE.md:600-656` | exemplos de config e lista de envs — entra `turn_max_age_ms`/`INGEST_TURN_MAX_AGE_MS` |
| `docs/ARCHITECTURE.md:712-725` | escopo das chaves de `ingest.*` |
| `docs/ARCHITECTURE.md:772-778` | exemplo de log — `rows`/`msgs` → `closed`/`exhausted` |
| `docs/PRD.md:96` | FR-204 — "a cada `batch_size` linhas" → "ao fechar o turno" |
| `src/README.md:191-238` | bloco `ingest/`: `readBatch`→`readTurn`, `shouldSend` removido, `strategy`, `renderBody` |
| `src/README.md:349-356` | tabela de env: default 60 + `INGEST_TURN_MAX_AGE_MS` |
| `docs/RUNBOOK-E2E.md:54-55,136-143` | 4 casos citam "abaixo do limiar" e "23 msgs batch 20 ⇒ 20+3" |
| `docs/DECISOES-segunda-onda.md:35-84` | §2 "batch=20 é ótimo" — emenda: o ótimo de custo continua, mas o **agrupamento** muda |
| `docs/TRIGGER-INGESTAO.md:240` | "limiar de valor" — emenda |
| `BACKLOG.md` | E4-S7 e sub-stories; bloco "DECIDIDO batch 20" ganha emenda |
| `specs/e4-stories.md` | nota de emenda: S1–S5 descrevem a janela por linhas; a S7 a substitui |
| **ADRs 007/008** | **não editados** (são registro datado). A mudança de semântica é registrada pela RFC-005 rev. 10 + emenda na E4 (ver abaixo) |

**Ordem e verde intermediário.** A cadeia S7a→S7e **não** deixa `tsc`/`test`
verdes em cada story isolada, porque `readBatch` é removida na S7a e ainda é
importada por 12 testes até a S7e, e `turn_max_age_ms` só é repassado na S7d.
Duas opções, e a spec **escolhe a primeira**:

1. **S7a mantém `readBatch` como wrapper `@deprecated`** que delega a `readTurn` com
   `maxMessages = batch_size` — os 12 testes antigos continuam compilando e
   passando (o comportamento por linha é o mesmo), e a S7e os migra e remove o
   wrapper. Verde em toda a cadeia.
2. Declarar S7a–S7d atômicas e exigir verde só na S7e — pior para revisão.

Com (1), a remoção de `readBatch` é o **último** passo da S7e, e o critério
`rg "readBatch" src/ = 0` vale no fechamento, não na S7a.

**Critérios de aceite:**

- `bunx tsc --noEmit` limpo **em cada story**; `bun test` verde em cada story;
  E2E verde com o comando do RUNBOOK na S7e.
- `rg "shouldSend" src/` = **0**; `rg "readBatch" src/` = **0** (na S7e).
- `rg "TODO\(tracer-bullet\)" src/` = **0**.
- Nenhum doc descreve a janela de 20 linhas como comportamento atual.

---

## Fora de escopo (explícito)

- **Alterar o contrato do memtier.** Nenhuma rota, campo ou validação. A
  idempotência fica no plugin (ADR-008). O `body` respeita o `65.536` que já
  existe.
- **`saga` para escopar a janela de 10 episódios.** A janela é do `group_id` — do
  **projeto** — e isso é a intenção declarada (RFC-005 §8). O graphiti-core grava
  `SagaNode` mas não lê (`retrieve_episodes` sem `saga=`); não é bug deste plugin
  nem do memtier (§8.1), e não é pré-requisito da P5.
- **Escopar os 10 episódios por sessão (P6).** Rebaixada na RFC-005: resolveria
  **1,6%** ao custo de descartar contexto de projeto em **71,6%** dos lotes.
- **Cache em memória do turno aberto.** Rejeitado com medição na decisão 9.
- **Reenvio, retry ou confirmação de processamento.** L-1 continua: o `202` é
  aceite, e o lote pode ser perdido (§ADR-008).
- **Mensagem atrasada** (`time_created` anterior ao cursor) continua pulada.
- **E5/E6/E7.** Inalterados.

---

## Riscos

| Risco | Mitigação |
|---|---|
| A espiada da fronteira avança o cursor e come o `user` do turno seguinte — perda silenciosa de âncora | Teste `s7a_frontier_user_not_consumed` compara o **início** da 2ª leitura com a `user` esperada, não só o fim da 1ª |
| Cauda sem conteúdo nunca é consumida ⇒ dreno trava com `rows > 0` | `last` inclui a cauda não-conteúdo (decisão 6) + terminação por `exhausted` (decisão 12) + `s7a_tail_noncontent_consumed` |
| Cabeçalho grande + mensagem estoura os 65.536 B do servidor | Decisão 10: cabeçalho entra no orçamento, truncado com marca acima do limite; `s7c_body_never_exceeds_64k` |
| Turno herdado da migração sai sem pedido | Decisão 11: recuo do cursor ao abridor na migração; `s7b_migration_rewinds_to_opener` |
| Timer dispara durante uma passada e o pedido de idade se perde | `pendingDrain` vira `Map` com o flag (S7d) + `s7d_pending_drain_keeps_age_flag` |
| Turno grande gera explosão de chamadas `add_episode` | Cap 60 medido: 97,2% dos turnos nunca fatiam; pior turno = 5 fatias |
| Split por bytes pica uma mensagem ao meio | Regra 4 com teste de 1 mensagem acima do teto |
| O timer mantém o processo do host vivo | `unref()` + `dispose` + teste de `hasRef()` |
| Dois hooks (dois workspaces) colidem no mesmo `sessionId` | Timer na closure do hook (por boot/workspace) + `s7d_timer_per_workspace` |
| Remover o limiar deixa a cauda sem ingestão | É exatamente o que a S7d resolve; medido: 43,6% do conteúdo está no último turno |
| Migração de estado reingere lotes | O cursor é a defesa primária; o recuo ao abridor muda o intervalo **para maior**, e o hash `session+ids+content` difere — nada é reenviado |
| Fixture antiga "prova" comportamento que não existe | `genMsgs` é substituída por `genTurns` com descritores; nenhuma story nova usa alternância 1:1 |

---

## Emenda ao registro da E4

A `specs/e4-stories.md` descreve, na S1–S5, um lote montado por **linhas** e um
gatilho por **limiar**. A partir da S7 isso deixa de valer. A emenda é **registro
histórico**, não reescrita: quem ler a E4-S1 encontrará "lote de 20 linhas" e
precisa do sinal de que o contrato mudou na S7, e por medição (RFC-005 §6.1), não
por preferência.

A E4-S7 **não** reabre as S1–S5: elas entregaram o que prometeram (cursor por
identidade, `drainAll`, L-1/L-2/L-3, E2E). O que muda é a **unidade** do lote.

**ADRs 007 e 008 não são editados.** São registro datado de decisão. O ADR-007
descreve `shouldSend` como o gatilho e o ADR-008 descreve o cursor por
`(time_created, id)`. O primeiro é **superado** pela decisão 1 desta spec; o
segundo **continua válido** e é a base da idempotência (a garantia primária é o
cursor, não o hash). O registro da mudança fica na RFC-005 rev. 10 e nesta emenda,
como já ocorreu nas revisões anteriores da E4.
