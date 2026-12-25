import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import yaml from 'js-yaml';

/**
 * Which of `branches` have no workflow running on pull requests into them.
 * Hand-written workflows count too: the question is coverage, not ownership.
 * A trailing `*` in a branch stands for a sample version. Null = no workflows at all.
 */
export function branchesWithoutPullRequestCi(root: string, branches: string[]): string[] | null {
  const dir = join(root, '.github', 'workflows');
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => /\.ya?ml$/.test(f));
  } catch {
    return null;
  }
  if (files.length === 0) return null;

  const filters: string[][] = [];
  for (const file of files) {
    let doc: any;
    try {
      doc = yaml.load(readFileSync(join(dir, file), 'utf-8'));
    } catch {
      continue;
    }
    const on = doc?.on ?? doc?.true; // YAML 1.1 parsers read the bare key `on` as true
    for (const event of ['pull_request', 'pull_request_target']) {
      const trigger = triggerConfig(on, event);
      if (!trigger) continue;
      // `types: [closed]` runs after the merge, which tests nothing beforehand.
      const types = trigger.types === undefined ? null : [trigger.types].flat();
      if (types && !types.some((t) => t === 'opened' || t === 'synchronize')) continue;
      if (trigger.branches === undefined) return [];
      filters.push([trigger.branches].flat().map(String));
    }
  }
  return branches.filter((branch) => {
    const sample = branch.replace(/\*$/, '0.0.0');
    return !filters.some((patterns) => matchesFilter(patterns, sample));
  });
}

/** The trigger's settings ({} when it has none), or null when `on` doesn't declare the event. */
function triggerConfig(on: unknown, event: string): { branches?: unknown; types?: unknown } | null {
  if (on === event) return {};
  if (Array.isArray(on)) return on.includes(event) ? {} : null;
  if (on && typeof on === 'object' && event in on) return (on as any)[event] ?? {};
  return null;
}

/** GitHub evaluates the patterns in order; a later `!pattern` takes a branch out again. */
function matchesFilter(patterns: string[], branch: string): boolean {
  let matched = false;
  for (const pattern of patterns) {
    const negated = pattern.startsWith('!');
    if (globToRegExp(negated ? pattern.slice(1) : pattern).test(branch)) matched = !negated;
  }
  return matched;
}

/** `*` stays within one path segment, `**` spans segments. */
function globToRegExp(glob: string): RegExp {
  const source = glob.replace(/\*\*|\*|\?|[.+^${}()|[\]\\]/g, (token) =>
    token === '**' ? '.*' : token === '*' ? '[^/]*' : token === '?' ? '[^/]' : `\\${token}`,
  );
  return new RegExp(`^${source}$`);
}
