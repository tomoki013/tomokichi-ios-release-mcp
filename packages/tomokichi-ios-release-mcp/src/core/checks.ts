import { compareSemver, isValidSemver, readAppVersion, tagForVersion, versionFromTag } from '@app-dev/git-core';
import { latestProductionTag } from './branches.js';
import type { ProjectContext } from './context.js';
import type { Check } from './result.js';

const SECRET_FILE_PATTERNS = [
  /(^|\/)\.env(\.(?!example$|sample$|template$)[^/]+)?$/i,
  /\.p12$/i,
  /\.mobileprovision$/i,
  /(^|\/)AuthKey_[^/]+\.p8$/i,
  /(^|\/)GoogleService-Info\.plist$/i,
  /\.keystore$/i,
  /(^|\/)id_(rsa|ed25519|ecdsa)$/,
];

export async function cleanWorktreeCheck(ctx: ProjectContext): Promise<Check> {
  const tree = await ctx.git.workingTreeStatus();
  const count = new Set([...tree.staged, ...tree.modified, ...tree.untracked, ...tree.conflicted]).size;
  return { id: 'clean_worktree', label: 'clean working tree', ok: tree.clean, severity: 'error', detail: tree.clean ? undefined : `${count} uncommitted change(s)` };
}

/** Semver shape, no existing tag (local or on origin), and newer than the published version. */
export async function versionChecks(ctx: ProjectContext, version: string): Promise<Check[]> {
  const valid = isValidSemver(version);
  const checks: Check[] = [
    {
      id: 'version_valid',
      label: 'target version is valid semver',
      ok: valid,
      severity: 'error',
      detail: valid ? undefined : `"${version}" is not in the form x.y.z`,
    },
  ];
  if (!valid) return checks;

  const tag = tagForVersion(version);
  const taken = [
    (await ctx.git.localTagCommit(tag)) && 'locally',
    (await ctx.git.hasRemote()) && (await ctx.git.remoteTagCommit(tag)) && 'on origin',
  ].filter(Boolean);
  checks.push({
    id: 'tag_available',
    label: `production tag "${tag}" is not taken`,
    ok: taken.length === 0,
    severity: 'error',
    detail: taken.length ? `"${tag}" already exists ${taken.join(' and ')} — a published tag is never overwritten` : undefined,
  });

  const lastTag = await latestProductionTag(ctx);
  const published = lastTag ? versionFromTag(lastTag) : null;
  if (published && published !== version) {
    const newer = compareSemver(version, published) > 0;
    checks.push({ id: 'version_increases', label: `version is newer than the published ${published}`, ok: newer, severity: 'error' });
  }
  return checks;
}

/** The version in the Xcode project is what App Store Connect will see; a mismatch means the build is not this release. */
export async function appVersionCheck(ctx: ProjectContext, commit: string, version: string): Promise<Check> {
  const base = { id: 'app_version', label: `Xcode project is at version ${version}` };
  const { versions } = await readAppVersion(ctx.git, commit);
  if (versions.length === 0) {
    return { ...base, ok: false, severity: 'warning', detail: 'MARKETING_VERSION not found in the project files — check it yourself' };
  }
  const ok = versions.some((v) => padVersion(v) === version);
  return { ...base, ok, severity: 'error', detail: ok ? undefined : `MARKETING_VERSION is ${versions.join(', ')} — bump it on the branch being shipped` };
}

/** "1.4" and "1.4.0" are the same version to the App Store. */
function padVersion(version: string): string {
  return [...version.split('.'), '0', '0'].slice(0, Math.max(3, version.split('.').length)).join('.');
}

/**
 * CI for the exact commit being released — a branch name would answer for
 * whatever happens to be on origin. Missing GitHub access is a warning (local
 * work must stay possible); a failed query is not, because then CI exists and
 * its result is simply unknown.
 */
export async function ciCheck(ctx: ProjectContext, commit: string, branch: string): Promise<Check> {
  const base = { id: 'ci_passing', label: `CI passing on "${branch}"` };
  if (!ctx.config.release.requireCi) return { ...base, ok: true, severity: 'warning', detail: 'requirement disabled in config (release.requireCi)' };
  if (!ctx.github) return { ...base, ok: false, severity: 'warning', detail: `not checked: ${ctx.githubUnavailable}` };
  try {
    const ci = await ctx.github.ciStatus(commit);
    const bad = ci.checks.filter((c) => c.state !== 'success').map((c) => `${c.name}: ${c.state}`);
    return {
      ...base,
      ok: ci.state === 'success',
      severity: 'error',
      detail: ci.state === 'none' ? `no CI result for ${commit.slice(0, 7)}` : bad.length ? bad.join(', ') : undefined,
    };
  } catch (err: any) {
    return { ...base, ok: false, severity: 'error', detail: `could not be read from GitHub — ${err.message}` };
  }
}

/** Flags files that look like credentials among those added or changed in this release. */
export async function secretsCheck(ctx: ProjectContext, range: string): Promise<Check> {
  const suspicious = (await ctx.git.changedFiles(range)).filter((f) => SECRET_FILE_PATTERNS.some((p) => p.test(f)));
  return {
    id: 'no_committed_secrets',
    label: 'no credential files in this release',
    ok: suspicious.length === 0,
    severity: 'error',
    detail: suspicious.length ? `looks like a committed secret: ${suspicious.join(', ')}` : undefined,
  };
}
