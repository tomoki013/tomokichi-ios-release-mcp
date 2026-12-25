import { compareSemver, highestVersionTag, tagForVersion, versionFromTag } from '@app-dev/git-core';
import type { ProjectContext } from './context.js';
import type { Check } from './result.js';

/** `.appstore/<locale>/whats_new.txt` — the App Store "What's New" text, as laid out by tomokichi-app-store-connect-mcp. */
export const WHATS_NEW_PATH_RE = /^\.appstore\/[^/]+\/whats_new\.txt$/;

const COMPARED_TAGS = 20;

export interface ReleaseNote {
  locale: string;
  path: string;
  content: string;
}

export interface NotesSource {
  /** Commit whose content ships. */
  commit: string;
  /** Branch name to show in messages. */
  branch: string;
  /** What to compare against when nothing has been tagged yet. */
  fallbackBase: string;
}

/**
 * "What's New" texts at `commit` that are new since the last shipped version.
 * A text identical to one that already shipped is not new: after a hotfix sync
 * the development line still holds the previous release's text, which differs
 * from the hotfix's without anyone having written anything.
 */
export async function writtenNotes(ctx: ProjectContext, source: NotesSource): Promise<{ since: string; notes: ReleaseNote[] }> {
  const tags = await ctx.git.listTags();
  const lastTag = highestVersionTag(tags);
  const since = lastTag ?? source.fallbackBase;
  const recent = tags
    .map(versionFromTag)
    .filter((v): v is string => v !== null)
    .sort(compareSemver)
    .slice(-COMPARED_TAGS)
    .map(tagForVersion);

  const notes: ReleaseNote[] = [];
  for (const path of (await ctx.git.changedFiles(`${since}..${source.commit}`)).filter((f) => WHATS_NEW_PATH_RE.test(f))) {
    const content = (await ctx.git.readFile(source.commit, path))?.trim();
    if (!content) continue;
    const shipped = await Promise.all(recent.map((tag) => ctx.git.readFile(tag, path)));
    if (shipped.some((text) => text?.trim() === content)) continue;
    notes.push({ locale: path.split('/')[1], path, content });
  }
  return { since: lastTag ?? 'the last release', notes };
}

/**
 * Every App Store release carries a "What's New" text, and writing it after
 * the fact is how it ends up as "Bug fixes and improvements". Accepts the files
 * tomokichi-app-store-connect-mcp uploads, or a `## X.Y.Z` section in CHANGELOG.md.
 */
export async function releaseNotesCheck(ctx: ProjectContext, source: NotesSource, version: string): Promise<Check> {
  const base = { id: 'release_notes', label: 'App Store "What\'s New" written for this version', severity: 'error' as const };
  if (!ctx.config.release.requireReleaseNotes) {
    return { ...base, ok: true, detail: 'requirement disabled in config (release.requireReleaseNotes)' };
  }

  const { since, notes } = await writtenNotes(ctx, source);
  if (notes.length > 0) return { ...base, ok: true, detail: `${notes.map((n) => n.path).join(', ')} updated since ${since}` };

  const changelog = (await ctx.git.readFile(source.commit, 'CHANGELOG.md')) ?? '';
  if (hasVersionSection(changelog, version)) {
    return { ...base, ok: true, detail: `CHANGELOG.md on "${source.branch}" has a ${version} section` };
  }
  return {
    ...base,
    ok: false,
    detail:
      `.appstore/<locale>/whats_new.txt has not changed since ${since} and CHANGELOG.md has no "## ${version}" section` +
      ` — write what users get in this version and commit it on "${source.branch}" first`,
  };
}

/** A heading alone is not a release note: the section needs some text under it. */
function hasVersionSection(markdown: string, version: string): boolean {
  const lines = markdown.split('\n');
  const heading = new RegExp(`^##\\s*\\[?v?${version.replace(/\./g, '\\.')}\\]?(\\s|$)`);
  const start = lines.findIndex((line) => heading.test(line));
  if (start < 0) return false;
  for (const line of lines.slice(start + 1)) {
    if (/^##?\s/.test(line)) return false;
    if (line.trim() && !/^#/.test(line)) return true;
  }
  return false;
}
