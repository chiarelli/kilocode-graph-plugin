/**
 * `ingest/batch.ts` — montagem do lote que vai para `/v1/ingest` (E4-S1).
 *
 * Um lote é `{ id, role, content, time_created }[]` lido do banco. Daqui saem:
 *   - `renderBody` — o texto do episódio (o memtier ingere **uma** string);
 *   - `batchHash` — djb2 sobre `session\0ids\0role\0content` (idempotência, ADR-008);
 *   - `latestReferenceTime` — a data da mensagem **mais atual** do lote
 *     (decisão do dono; a fila atrasa e a data do envio quebraria a supersessão).
 *
 * Puro (sem I/O): tudo testável isoladamente.
 */

import type { IngestMessage } from "./db.ts";

/** Separador interno do hash (`\0`, o mesmo do antecessor). */
export const HASH_SEP = "\u0000";

/** Lote pronto para envio. */
export interface Batch {
  body: string;
  hash: string;
  /** ISO-8601 da mensagem mais atual do lote. */
  referenceTime: string;
}

/**
 * Hash determinístico do lote (djb2, `openviking-memory.js:1195`). Devolve a
 * representação decimal do inteiro **sem sinal** (uint32) — estável entre
 * execuções e independente do backend SQLite.
 *
 * A entrada é `sessionId\0firstId\0lastId\0role\0content…` (E4-S7b). Só
 * `role\0content` colidia: conversas curtas repetidas ("Responda APENAS:
 * OK") são **cross-session** em 16 de 19 grupos medidos, e o modo de falha era
 * perda silenciosa (o lote seria pulado por `hasSentBatch`). O `sessionId` é
 * parâmetro explícito e não campo de `IngestMessage`: duplicá-lo em cada item
 * cresceria o lote 60× e obrigaria a mudar toda fixture.
 */
export function batchHash(messages: IngestMessage[], sessionId: string): string {
  const first = messages[0];
  const last = messages[messages.length - 1];
  const head = `${sessionId}${HASH_SEP}${first?.id ?? ""}${HASH_SEP}${last?.id ?? ""}`;
  const combined = `${head}${HASH_SEP}${messages
    .map((m) => `${m.role}${HASH_SEP}${m.content}`)
    .join(HASH_SEP)}`;
  let hash = 5381;
  for (let i = 0; i < combined.length; i++) {
    hash = ((hash << 5) + hash + combined.charCodeAt(i)) | 0;
  }
  return String(hash >>> 0);
}

/**
 * Teto de bytes de uma fatia (E4-S7c, decisão 10): **48 KB = 49.152**, medido
 * com `Buffer.byteLength(body, "utf8")` — nunca `body.length`, que conta
 * unidades UTF-16 e subestima multibyte em até 2×.
 *
 * É guarda de segurança, não regra de negócio: no corpus medido (cap 60 +
 * cabeçalho) o p99 do corpo é 21.889 B e o máximo 35.366 B, então o teto
 * **nunca chega a cortar**. Constante, e não config, por isso.
 */
export const MAX_SLICE_BYTES = 48 * 1024;

/** Teto do servidor (`MAX_INGEST_BODY_BYTES`, `main.py`), em bytes. */
export const MAX_BODY_BYTES = 64 * 1024;

/** Marca do truncamento do cabeçalho (decisão 10). */
export function truncationMark(dropped: number): string {
  return `… [pedido truncado: ${dropped} chars]`;
}

/** Bytes UTF-8 de um texto. */
export function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/** Linha renderizada de uma mensagem/abridor. */
function renderLine(m: IngestMessage): string {
  return `${m.role}: ${m.content}`;
}

/**
 * Texto do episódio (E4-S7c).
 *
 * - `isContinuation = false`: corpo = `messages` — a 1ª fatia já começa no
 *   `opener`, então o chamador **não** o repete.
 * - `isContinuation = true`: corpo = texto **integral** do `opener` no topo +
 *   `messages`. A continuação perdeu o pedido na 1ª fatia; sem ele o extrator
 *   lê uma sequência de respostas sem contexto (decisão 5).
 */
export function renderBody(
  messages: IngestMessage[],
  opener: IngestMessage | null = null,
  isContinuation = false,
): string {
  const lines = isContinuation && opener ? [opener, ...messages] : messages;
  return lines.map(renderLine).join("\n\n");
}

/**
 * Timestamp de referência = **mensagem mais atual** do lote (ISO-8601). Lote
 * vazio lança — o chamador nunca deve montar um lote vazio (`body` tem
 * `min_length=1` no memtier).
 */
export function latestReferenceTime(messages: IngestMessage[]): string {
  let max = Number.NEGATIVE_INFINITY;
  for (const m of messages) {
    if (Number.isFinite(m.time_created) && m.time_created > max) max = m.time_created;
  }
  if (max === Number.NEGATIVE_INFINITY) {
    throw new Error("lote sem time_created válido");
  }
  return new Date(max).toISOString();
}

/**
 * Texto do episódio que cabe em `MAX_BODY_BYTES`. Se o corpo passar do teto do
 * servidor, o **cabeçalho** é truncado com marca explícita (decisão 10) — a
 * mensagem nunca é picada. Devolve também quanto foi cortado (0 = nada), para o
 * chamador logar o truncamento.
 *
 * O cabeçalho é a linha do `opener`: na continuação ele é prefixado ao corpo;
 * na 1ª fatia ele é a **primeira mensagem** (a `user` que abriu o turno). As
 * duas são truncadas se necessário, porque a garantia da decisão 10 ("o corpo
 * enviado nunca passa de 65.536 bytes") é absoluta e falha com 422 no servidor.
 * Linhas de `assistant` sem abridor não são truncadas: o split por bytes da
 * S7c garante que só uma mensagem sozinha pode exceder, e picar a mensagem
 * feriria a decisão 4.
 */
export function renderBodyWithinLimit(
  messages: IngestMessage[],
  opener: IngestMessage | null,
  isContinuation: boolean,
): { body: string; truncatedChars: number } {
  const full = renderBody(messages, opener, isContinuation);
  if (utf8Bytes(full) <= MAX_BODY_BYTES) return { body: full, truncatedChars: 0 };

  // Qual linha é o cabeçalho truncável: o `opener` prefixado (continuação) ou a
  // 1ª mensagem, quando ela é a própria `user` abridora.
  let head: IngestMessage | null = null;
  let rest: string;
  if (isContinuation && opener) {
    head = opener;
    rest = messages.map(renderLine).join("\n\n");
  } else if (opener && messages[0]?.id === opener.id) {
    head = opener;
    rest = messages.slice(1).map(renderLine).join("\n\n");
  } else {
    rest = "";
  }
  // Sem cabeçalho truncável (turno sem `user`, decisão 2) a garantia de
  // 65.536 B continua absoluta: o último recurso corta o FIM do corpo com
  // marca. Devolver `full` aqui emitiria > 64 KB e o servidor responderia 422.
  if (!head) return { body: hardTruncate(full), truncatedChars: -1 };

  const separator = rest ? "\n\n" : "";
  const budget = MAX_BODY_BYTES - utf8Bytes(rest) - utf8Bytes(separator);
  const prefix = `${head.role}: `;
  if (budget <= utf8Bytes(prefix)) {
    // Nem zerar o cabeçalho cabe: as próprias mensagens excedem o limite do
    // servidor. Último recurso (corpo truncado no fim, com marca).
    return { body: hardTruncate(full), truncatedChars: -1 };
  }
  // Binária sobre o prefixo do conteúdo do cabeçalho (nunca parte um code point:
  // `slice` por unidade UTF-16 pode partir um par surrogado; o `Buffer` conta
  // bytes e o passo decide pelo tamanho, então recuamos até um limite seguro).
  let lo = 0;
  let hi = head.content.length;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const dropped = head.content.length - mid;
    const candidate = `${prefix}${head.content.slice(0, mid)}${truncationMark(dropped)}${separator}${rest}`;
    if (utf8Bytes(candidate) <= MAX_BODY_BYTES) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (best < 0) return { body: hardTruncate(full), truncatedChars: -1 };
  // Não parte um par surrogado: `slice` indexa unidades UTF-16, e o corte pode
  // cair entre o high e o low surrogate de um emoji.
  if (best > 0 && best < head.content.length) {
    const unit = head.content.charCodeAt(best - 1);
    if (unit >= 0xd800 && unit <= 0xdbff) best -= 1;
  }
  const truncatedChars = head.content.length - best;
  const body =
    `${prefix}${head.content.slice(0, best)}${truncationMark(truncatedChars)}` +
    `${separator}${rest}`;
  if (utf8Bytes(body) <= MAX_BODY_BYTES) return { body, truncatedChars };
  return { body: hardTruncate(body), truncatedChars: -1 };
}

/**
 * Último recurso do guard de 65.536 B (decisão 10). Chega aqui quando **nem**
 * zerar o cabeçalho resolve: o corpo já excede o teto só com as mensagens — o
 * caso é uma mensagem maior que o limite do servidor. Truncar é estritamente
 * melhor que enviar: o servidor devolveria **422** e o lote inteiro se perderia;
 * truncado, o episódio sai com a marca e o operador vê `truncatedChars = -1`.
 *
 * Operates on code-point boundaries: `Buffer` conta bytes, e `slice` por unidade
 * UTF-16 poderia partir um par surrogado — o loop recua até um ponto seguro.
 */
function hardTruncate(body: string): string {
  let cut = Math.min(body.length, MAX_BODY_BYTES); // unidade UTF-16; o laço corrige pelos bytes
  let candidate = `${body.slice(0, cut)}${truncationMark(-1)}`;
  while (utf8Bytes(candidate) > MAX_BODY_BYTES && cut > 0) {
    cut -= Math.max(1, Math.ceil((utf8Bytes(candidate) - MAX_BODY_BYTES) / 4));
    // Não parte um par surrogado.
    if (cut > 0 && /[\uD800-\uDBFF]/.test(body[cut - 1]!)) cut -= 1;
    candidate = `${body.slice(0, cut)}${truncationMark(-1)}`;
  }
  return candidate;
}

/** Monta o lote a partir das mensagens já lidas. */
export function buildBatch(
  messages: IngestMessage[],
  sessionId: string,
  opener: IngestMessage | null = null,
  isContinuation = false,
): Batch {
  return {
    body: renderBody(messages, opener, isContinuation),
    hash: batchHash(messages, sessionId),
    referenceTime: latestReferenceTime(messages),
  };
}

/**
 * Limiar do gatilho `message.updated`: só envia quando o banco tem lote **cheio**
 * (`rows >= batchSize`). Abaixo do limiar, nada é enviado — o resto é drenado no
 * `session.idle` (E4-S3).
 *
 * `rows` é o nº de **LINHAS** lidas (`message`), não de mensagens com texto —
 * sanção do ADR-007 §4.4 ("pendentes" = mensagens da sessão menos o cursor) e
 * idêntico ao antecessor (`messagesFromDb` lê linhas; `buildBatchItems` descarta
 * as sem texto **depois**). Contar só as com texto travaria o gatilho numa janela
 * sem texto. Consequência medida no `kilo.db` real (assistant:user ≈ 18:1; só
 * 7.998/16.728 linhas têm `text`): uma janela de 20 linhas costuma render ~2
 * mensagens no episódio — comportamento do antecessor, pinado por teste.
 */
export function shouldSend(rows: number, batchSize: number): boolean {
  return batchSize > 0 && rows >= batchSize;
}
