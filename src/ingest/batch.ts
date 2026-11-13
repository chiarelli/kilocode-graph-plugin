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
 * Texto do episódio: cada mensagem vira `role: content`, separadas por linha em
 * branco. O `role` dá contexto ao extrator do memtier (a conversa tem dois lados).
 */
export function renderBody(messages: IngestMessage[]): string {
  return messages.map((m) => `${m.role}: ${m.content}`).join("\n\n");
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

/** Monta o lote a partir das mensagens já lidas. */
export function buildBatch(messages: IngestMessage[], sessionId: string): Batch {
  return {
    body: renderBody(messages),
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
