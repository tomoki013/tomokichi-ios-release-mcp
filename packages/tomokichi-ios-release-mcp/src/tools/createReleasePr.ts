import type { CommitSummary } from '@app-dev/git-core';
import { requireReady, type ProjectContext } from '../core/context.js';
import { writtenNotes, type ReleaseNote } from '../core/notes.js';
import { candidateReadiness } from '../core/readiness.js';
import { blocked, checksPass, done, formatChecks, type ToolResult } from '../core/result.js';

export interface CreateReleasePrOptions {
  version: string;
  dryRun?: boolean;
}

/** The title is how finish_release later recognises which merged PR shipped a version. */
export const releasePrTitle = (version: string): string => `Release ${version}`;

/** Opens the candidate -> production PR. Never merges it: that stays a human decision. */
export async function createReleasePr(ctx: ProjectContext, { version, dryRun = false }: CreateReleasePrOptions): Promise<ToolResult> {
  const notReady = await requireReady(ctx);
  if (notReady) return notReady;

  const { git, strategy } = ctx;
  const plan = strategy.candidateFor(version);
  const production = strategy.productionBranch;
  const title = releasePrTitle(version);
  const readiness = await candidateReadiness(ctx, version, plan);
  const { candidate, commit, checks } = readiness;
  if (candidate.state === 'missing') {
    return blocked(`Release candidate branch "${plan.branch}" does not exist. Run prepare_release(version: "${version}") first.`);
  }
  if (!checksPass(checks) || !commit || !readiness.production.tip) {
    return blocked(formatChecks(`Release ${version} is not ready for a pull request`, checks));
  }

  const base = readiness.production.tip;
  const body = releaseBody(
    version,
    plan.branch,
    await git.log(`${base}..${commit}`, ['--no-merges']),
    (await writtenNotes(ctx, { commit, branch: plan.branch, fallbackBase: base })).notes,
  );
  if (dryRun) {
    return done(`Would open PR: "${title}" (${plan.branch} -> ${production})`, '', 'Body preview:', body, '', 'No changes were made.');
  }
  if (!ctx.github) return blocked(`Cannot create a pull request: ${ctx.githubUnavailable}.`);

  if (commit !== candidate.remote) await git.pushCommit(commit, plan.branch);
  const existing = await ctx.github.findOpenPullRequest(plan.branch, production);
  // On a permanent branch only the title says which version a PR ships; release/X.Y.Z says it by itself.
  if (existing && !plan.temporary && existing.title.trim() !== title) {
    return blocked(
      `A pull request from "${plan.branch}" to "${production}" is already open under another title: #${existing.number} "${existing.title}" ${existing.url}`,
      '',
      `Rename it to "${title}" if it is this release — finish_release finds the release by that title — or close it.`,
    );
  }
  const pr = existing ?? (await ctx.github.createPullRequest({ head: plan.branch, base: production, title, body }));
  return done(
    existing ? `Release PR already open: #${pr.number} ${pr.url}` : `Created release PR #${pr.number}: ${pr.url}`,
    '',
    'It is not merged automatically. Merge it once the release is approved,',
    `then run finish_release(version: "${version}", app_store_live: true) after the version is live on the App Store.`,
  );
}

const CATEGORIES: Array<{ label: string; prefix: RegExp }> = [
  { label: 'Features', prefix: /^feat(\([^)]*\))?!?:\s*/i },
  { label: 'Fixes', prefix: /^fix(\([^)]*\))?!?:\s*/i },
  { label: 'Documentation', prefix: /^docs(\([^)]*\))?!?:\s*/i },
  { label: 'Maintenance', prefix: /^(chore|refactor|build|ci|test|perf|style)(\([^)]*\))?!?:\s*/i },
  { label: 'Other', prefix: /^/ },
];

function releaseBody(version: string, branch: string, commits: CommitSummary[], notes: ReleaseNote[]): string {
  const sections = [`Release ${version}, prepared from \`${branch}\`.`];
  // The App Store text ships with this PR; reviewing it here is the last chance before every user sees it.
  if (notes.length) {
    sections.push("### What's New (App Store)", ...notes.map((n) => `**${n.locale}** (\`${n.path}\`)\n\n${n.content}`));
  }
  const groups = new Map<string, string[]>();
  for (const { subject } of commits) {
    const { label, prefix } = CATEGORIES.find((c) => c.prefix.test(subject))!;
    groups.set(label, [...(groups.get(label) ?? []), `- ${subject.replace(prefix, '') || subject}`]);
  }
  for (const { label } of CATEGORIES) {
    const items = groups.get(label);
    if (items) sections.push(`### ${label}\n${items.join('\n')}`);
  }
  sections.push(`After the version is live on the App Store, run \`finish_release(version: "${version}", app_store_live: true)\`.`);
  return sections.join('\n\n');
}
