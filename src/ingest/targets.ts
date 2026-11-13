/**
 * `ingest/targets.ts` — seleção e resolução de alvos da ingestão manual (E4-S6).
 *
 * O CLI aceita três seletores **mutuamente exclusivos** (§5 da spec): lista de
 * `session_id`s, `recent[~N]` (as N mais recentes, `N` = TOTAL) e `--all`.
 * A união discriminada abaixo torna o estado inválido **inexpressável** — o
 * parse não consegue produzir, por exemplo, `ids + all`.
 *
 * `resolveIngestTargets` é a fase **tudo-ou-nada** (§6): valida TODOS os alvos
 * antes de qualquer efeito. Devolve os alvos ordenados (`time_created ASC`,
 * desempate `id`) ou o conjunto completo de erros — nunca um lote parcial.
 * **Nunca lança** e **nunca** lê/escreve `.kilo/graph-ingest.json` (estado
 * corrompido é assunto exclusivo de `runIngest`/`ingestOnce`).
 */

import {
  compareSessionsOldestFirst,
  listWorkspaceSessions,
  lookupSessionScope,
  scopeBelongsToWorkspace,
  type SqliteBackend,
  type WorkspaceSession,
} from "./db.ts";

/** Seleção pedida no `--ingest` (união discriminada, §5). */
export type IngestSelection =
  | { kind: "ids"; ids: string[] }
  | { kind: "recent"; count: number } // count = TOTAL de sessões (>= 1)
  | { kind: "all" };

/**
 * Resultado da resolução: alvos ordenados (+ avisos de clamp) ou os erros
 * agregados (na ordem de primeira ocorrência no argv, já dedupeados).
 */
export type ResolveResult =
  | { ok: true; targets: WorkspaceSession[]; notes: string[] }
  | { ok: false; errors: string[] };

/**
 * Resolve a seleção numa lista **ordenada** de sessões elegíveis do workspace,
 * ou num conjunto de erros. Qualquer erro ⇒ `{ ok:false }` **sem alvos** e
 * **sem notes** (nada é executado).
 *
 * - `all` ⇒ `listWorkspaceSessions`; vazio ⇒ erro.
 * - `recent[~N]` ⇒ `listWorkspaceSessions(...).slice(-count)` (janela TOTAL, §2);
 *   `N` acima do disponível ⇒ clamp com note (não é erro); vazio ⇒ erro.
 * - `ids` ⇒ dedupe por `Set` **antes** de validar (exato, case-sensitive,
 *   primeira ocorrência, §9/§10); cada id: `lookupSessionScope` (uma consulta
 *   por id) ⇒ `!found` = "não existe"; fora do workspace = "não pertence"
 *   (inclui o caso órfão de zero âncoras, §12); ok = alvo. Erros acumulados na
 *   ordem de primeira ocorrência no argv; duplicado inválido emite **um** erro.
 *
 * Banco que lança vira `found:false`/`[]` **dentro** de `db.ts` (fail-closed),
 * portanto mapeia para "não existe"/"nenhuma sessão" — este módulo não lança.
 */
export function resolveIngestTargets(
  backend: SqliteBackend,
  workspaceDir: string,
  selection: IngestSelection,
): ResolveResult {
  const noneMsg = `ingest cli: nenhuma sessão do workspace ${workspaceDir} para ingerir`;
  if (selection.kind === "all") {
    const targets = listWorkspaceSessions(backend, workspaceDir);
    if (targets.length === 0) return { ok: false, errors: [noneMsg] };
    return { ok: true, targets, notes: [] };
  }
  if (selection.kind === "recent") {
    // Invariante do parse (`src/cli.ts`) reafirmado na fronteira: `count` é o
    // TOTAL de sessões e vale >= 1. Sem o guard, `slice(-0)` devolveria a lista
    // INTEIRA (pedido de 0 drenaria tudo) e um `count` negativo cortaria pela
    // ponta errada — ambos silenciosos.
    if (!Number.isSafeInteger(selection.count) || selection.count < 1) {
      return {
        ok: false,
        errors: [
          `ingest cli: recent~${selection.count} inválido ` +
            `(use recent ou recent~<n>, com n ≥ 1)`,
        ],
      };
    }
    const all = listWorkspaceSessions(backend, workspaceDir);
    if (all.length === 0) return { ok: false, errors: [noneMsg] };
    const targets = all.slice(-selection.count);
    const notes: string[] =
      all.length < selection.count
        ? [
            `ingest cli: recent~${selection.count} ajustado para ${all.length} sessão(ões) disponível(is)`,
          ]
        : [];
    return { ok: true, targets, notes };
  }
  // Seleção de ids vazia é "nenhum alvo elegível" (§6), não sucesso vazio:
  // sem o guard o CLI concluiria com `sessões=0` e exit 0.
  if (selection.ids.length === 0) return { ok: false, errors: [noneMsg] };
  const seen = new Set<string>();
  const errors: string[] = [];
  const targets: WorkspaceSession[] = [];
  for (const id of selection.ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    const scope = lookupSessionScope(backend, id);
    if (!scope.found) {
      errors.push(`ingest cli: sessão ${id} não existe no kilo.db`);
      continue;
    }
    if (!scopeBelongsToWorkspace(scope, workspaceDir)) {
      errors.push(`ingest cli: sessão ${id} não pertence ao workspace ${workspaceDir}`);
      continue;
    }
    targets.push({ id, timeCreated: scope.timeCreated });
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, targets: targets.sort(compareSessionsOldestFirst), notes: [] };
}
