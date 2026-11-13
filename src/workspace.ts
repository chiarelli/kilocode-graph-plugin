/**
 * Resolução de diretório e nome lógico do workspace (E1-S1, decisão 4).
 *
 * A identidade do workspace é a do **PROJETO**, não a do diretório da sessão.
 * A fonte é `ctx.project.worktree` — a raiz do projeto no runtime do Kilo.
 *
 * **Sem fallback.** `ctx.directory`/`ctx.worktree` (diretório da SESSÃO) e
 * `process.cwd()` não são consultados. Antes desta regra o boot derivava o nome
 * do diretório da sessão; cada subpasta e cada worktree de sessão virava um
 * workspace memtier NOVO (nome = `<stem>-<sha1 do caminho>`), e com
 * `KILOCODE_GRAPH_MANAGER_TOKEN` no ambiente o provisionamento criava o
 * workspace no plano de controle. A âncora no projeto elimina essa classe de
 * duplicação na origem.
 *
 * Se `ctx.project.worktree` faltar ou for inválido, a resolução **falha**: lança
 * `WorkspaceRootError`. O boot loga e propaga — o plugin NÃO roda com identidade
 * derivada de um estado inválido (melhor não funcionar).
 *
 * O **nome lógico** precisa casar o charset da borda
 * (`^[a-z0-9][a-z0-9_-]{0,63}$`, sem `--` — `graphiti-daemon config.py:129`).
 * O mesmo caminho ⇒ o mesmo nome (determinístico).
 */

import { createHash } from "node:crypto";
import { basename, resolve } from "node:path";

import type { PluginCtx } from "./types.ts";

/** Charset aceito pela borda para o nome lógico do workspace. */
const WORKSPACE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** Nomes reservados pela borda (não podem ser usados como workspace). */
const RESERVED_NAMES = new Set(["_iam"]);

const MAX_LEN = 64;
/** Comprimento do hash curto (`shortHash`) usado como sufixo de desambiguação. */
const HASH_LEN = 8;

/**
 * `ctx.project.worktree` ausente ou inutilizável. É erro FATAL de boot: sem a
 * raiz do projeto não existe identidade de workspace confiável, e derivar de
 * outro campo é exatamente o defeito que esta regra corrige.
 */
export class WorkspaceRootError extends Error {
  constructor(detail: string) {
    super(
      `ctx.project.worktree indisponível (${detail}): sem a raiz do projeto não ` +
        `há identidade de workspace. O plugin não inicia (sem fallback para ` +
        `ctx.directory, ctx.worktree ou cwd).`,
    );
    this.name = "WorkspaceRootError";
  }
}

/**
 * Diretório do workspace do plugin — **sempre** `ctx.project.worktree`.
 *
 * @throws {WorkspaceRootError} quando o campo falta, não é string, é vazio ou é
 *   a raiz do filesystem (`"/"`).
 */
export function resolveWorkspaceDir(ctx: PluginCtx): string {
  const raw = ctx?.project?.worktree;
  if (typeof raw !== "string") {
    throw new WorkspaceRootError(
      raw === undefined || raw === null
        ? "campo ausente"
        : `tipo ${typeof raw} (esperado string)`,
    );
  }
  const trimmed = raw.trim();
  if (trimmed === "") throw new WorkspaceRootError("campo vazio");
  if (trimmed === "/") throw new WorkspaceRootError(`valor ${JSON.stringify(raw)}`);
  return resolve(trimmed);
}

/**
 * Normaliza um candidato bruto ao charset da borda: lowercase, não-`[a-z0-9_-]`
 * vira `-`, colapso de `-`, trim de `-` nas pontas, truncamento a 64.
 * Retorna `""` se o resultado for inválido (ex.: começa com não-alfanumérico).
 */
function sanitize(raw: string): string {
  const collapsed = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "");
  const truncated = collapsed.slice(0, MAX_LEN).replace(/-+$/g, "");
  return WORKSPACE_NAME_RE.test(truncated) ? truncated : "";
}

/** Hash curto e determinístico de um caminho (sha1 hex, 8 chars). */
function shortHash(dir: string): string {
  return createHash("sha1").update(dir).digest("hex").slice(0, 8);
}

/**
 * Nome lógico do workspace derivado do diretório: `<stem>-<sha1 8 do caminho>`.
 *
 * **SEMPRE** anexa o `sha1` curto (8 hex) do caminho **completo** resolvido —
 * ex.: `/home/u/kilocode-graph-plugin` ⇒ `kilocode-graph-plugin-<sha1 8>`. Isso
 * minimiza colisões: o `stem` vem do basename (saneado ao charset da borda),
 * mas dois diretórios distintos nunca compartilham o mesmo nome, mesmo com
 * basename idêntico (`/a/foo` vs `/b/foo`), com saneamento *lossy* (basenames
 * com símbolos/espaços) ou com truncamento (basename >64). Garante a
 * injetividade dir→workspace exigida pelo vínculo 1:1 Kilo↔memtier.
 *
 * Basename vazio ou reservado ⇒ `stem = "ws"` (o hash continua distinguindo).
 * Determinístico: o mesmo caminho sempre gera o mesmo nome. Teto de 64 chars
 * (o `stem` é truncado para caber o sufixo `-<sha1 8>`).
 */
export function workspaceName(dir: string): string {
  const resolved = resolve(dir);
  const base = basename(resolved);
  const sanitized = sanitize(base);
  const stem =
    sanitized === "" || RESERVED_NAMES.has(sanitized) ? "ws" : sanitized;
  const budget = MAX_LEN - HASH_LEN - 1;
  const head = stem.slice(0, budget).replace(/-+$/g, "") || "ws";
  return `${head}-${shortHash(resolved)}`;
}
