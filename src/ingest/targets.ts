/**
 * `ingest/targets.ts` — seleção e resolução de alvos da ingestão manual (E4-S6).
 *
 * O CLI aceita três seletores **mutuamente exclusivos** (§5 da spec): lista de
 * `session_id`s, `recent[~N]` (as N mais recentes, `N` = TOTAL) e `--all`.
 * A união discriminada abaixo torna o estado inválido **inexpressável** — o
 * parse não consegue produzir, por exemplo, `ids + all`.
 *
 * Nesta story (S6a) vive apenas o **tipo**; `resolveIngestTargets` e
 * `ResolveResult` nascem na S6b, junto da fase tudo-ou-nada.
 */

/** Seleção pedida no `--ingest` (união discriminada, §5). */
export type IngestSelection =
  | { kind: "ids"; ids: string[] }
  | { kind: "recent"; count: number } // count = TOTAL de sessões (>= 1)
  | { kind: "all" };
