import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { ProjectContext } from './context.js';

/** Lives inside .git, so it can neither dirty the working tree nor be committed. */
export const STATE_FILENAME = 'tomokichi-ios-release.json';
/** Up to 0.4 the state was a gitignored file in the working tree. */
const LEGACY_STATE_FILENAME = '.app-dev-mcp.state.json';

const CandidateSchema = z.object({
  version: z.string(),
  commit: z.string(),
  build: z.string().nullable().catch(null),
  releaseBranch: z.string(),
  createdAt: z.string().catch(''),
});
const HotfixSchema = z.object({
  branch: z.string(),
  name: z.string(),
  version: z.string().nullable(),
  /** Production commit the branch was cut from. */
  base: z.string(),
});

/** A release prepared in Git but not yet closed out with a production tag. */
export type CandidateRecord = z.infer<typeof CandidateSchema>;
export type HotfixRecord = z.infer<typeof HotfixSchema>;

/**
 * Notes about work in progress on this machine. Never the authority on what
 * shipped — that is the annotated tag — so losing the file is harmless.
 */
export interface LocalState {
  candidates: CandidateRecord[];
  hotfixes: HotfixRecord[];
}

export async function loadState(ctx: ProjectContext): Promise<LocalState> {
  const path = join(await ctx.git.commonDir(), STATE_FILENAME);
  const legacy = join(ctx.root, LEGACY_STATE_FILENAME);
  const file = existsSync(path) ? path : existsSync(legacy) ? legacy : null;
  if (!file) return { candidates: [], hotfixes: [] };
  try {
    const raw = JSON.parse(readFileSync(file, 'utf-8'));
    return { candidates: validRecords(CandidateSchema, raw.candidates), hotfixes: validRecords(HotfixSchema, raw.hotfixes) };
  } catch {
    return { candidates: [], hotfixes: [] };
  }
}

function validRecords<T extends z.ZodTypeAny>(schema: T, records: unknown): z.infer<T>[] {
  if (!Array.isArray(records)) return [];
  return records.flatMap((r) => {
    const parsed = schema.safeParse(r);
    return parsed.success ? [parsed.data] : [];
  });
}

async function update(ctx: ProjectContext, change: (state: LocalState) => LocalState): Promise<void> {
  const next = change(await loadState(ctx));
  writeFileSync(join(await ctx.git.commonDir(), STATE_FILENAME), `${JSON.stringify(next, null, 2)}\n`, 'utf-8');
}

export function recordCandidate(ctx: ProjectContext, record: CandidateRecord): Promise<void> {
  return update(ctx, (s) => ({ ...s, candidates: [...s.candidates.filter((c) => c.version !== record.version), record] }));
}

export function recordHotfix(ctx: ProjectContext, record: HotfixRecord): Promise<void> {
  return update(ctx, (s) => ({ ...s, hotfixes: [...s.hotfixes.filter((h) => h.branch !== record.branch), record] }));
}

/** Drops what was in progress for a version (and hotfix branch) once it is tagged. */
export function forgetShipped(ctx: ProjectContext, version: string, branch: string): Promise<void> {
  return update(ctx, (s) => ({
    candidates: s.candidates.filter((c) => c.version !== version),
    hotfixes: s.hotfixes.filter((h) => h.branch !== branch),
  }));
}
