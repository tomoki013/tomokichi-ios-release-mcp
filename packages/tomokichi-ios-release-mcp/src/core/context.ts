import { execFile } from 'node:child_process';
import { detectProject, GitClient, GitHubClient, parseOwnerRepo, type DetectedProject, type GitHubPort } from '@app-dev/git-core';
import { STRATEGIES, type Strategy } from '../strategies/index.js';
import { CONFIG_FILENAME, loadConfig, type AppDevConfig, type LoadedConfig } from './config.js';
import { blocked, type ToolResult } from './result.js';

export interface ProjectContext {
  /** Root of the working tree. */
  root: string;
  isRepo: boolean;
  config: AppDevConfig;
  configSource: LoadedConfig['source'];
  configErrors: string[];
  /** Registered through setup_repository (a legacy .appdev.yml does not count). */
  managed: boolean;
  strategy: Strategy;
  git: GitClient;
  /** Null when GitHub can't be used; `githubUnavailable` says why. */
  github: GitHubPort | null;
  githubUnavailable: string | null;
  /** origin points at github.com, whether or not we have credentials for it. */
  onGitHub: boolean;
}

export interface BuildContextOptions {
  /** Overrides GitHub access; `null` disables it (tests, offline use). */
  github?: GitHubPort | null;
}

export const GITHUB_TOKEN_HINT = 'set GITHUB_TOKEN (repo scope) or sign in with `gh auth login`';

export async function buildContext(cwd: string, opts: BuildContextOptions = {}): Promise<ProjectContext> {
  const topLevel = await new GitClient(cwd).topLevel();
  const root = topLevel ?? cwd;
  const git = new GitClient(root);
  const { config, source, errors } = await loadConfig(root, git);
  const remoteUrl = topLevel ? await git.remoteUrl() : null;
  const ownerRepo = remoteUrl ? parseOwnerRepo(remoteUrl) : null;

  let github = opts.github ?? null;
  let githubUnavailable: string | null = null;
  if (opts.github === undefined && ownerRepo) {
    const token = await resolveGitHubToken();
    if (token) github = new GitHubClient({ ...ownerRepo, token });
  }
  if (!github) {
    githubUnavailable = !remoteUrl
      ? 'no "origin" remote'
      : !ownerRepo
        ? 'origin is not a github.com repository'
        : `no GitHub credentials — ${GITHUB_TOKEN_HINT}`;
  }

  return {
    root,
    isRepo: topLevel !== null,
    config,
    configSource: source,
    configErrors: errors,
    managed: source === 'file' || source === 'production-branch',
    strategy: STRATEGIES[config.strategy].create(config.branches),
    git,
    github,
    githubUnavailable,
    onGitHub: ownerRepo !== null || github !== null,
  };
}

/** GITHUB_TOKEN / GH_TOKEN first; otherwise whatever `gh` is already signed in with. */
function resolveGitHubToken(): Promise<string | null> {
  const fromEnv = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (fromEnv) return Promise.resolve(fromEnv);
  return new Promise((resolve) => {
    execFile('gh', ['auth', 'token'], { timeout: 5_000 }, (error, stdout) => resolve(error ? null : stdout.trim() || null));
  });
}

/**
 * Every tool that changes something goes through here first. A repository that
 * isn't registered, or whose config can't be read, would leave us guessing at
 * the branch model of a shipped app — so nothing happens. Then origin is
 * fetched, and if that fails nothing happens either: acting on stale refs is
 * how a version gets tagged on a commit that was never on origin.
 */
export async function requireReady(ctx: ProjectContext): Promise<ToolResult | null> {
  if (!ctx.isRepo) return blocked('This directory is not a Git repository.');
  if (ctx.configErrors.length > 0) {
    return blocked(
      ...ctx.configErrors.map((e) => `✗ ${e}`),
      '',
      'Nothing was changed: with an unreadable config the Git strategy would be a guess. Fix the file and retry.',
    );
  }
  if (!ctx.managed) {
    return blocked(
      ctx.configSource === 'legacy'
        ? `This repository still uses the legacy .appdev.yml and has no ${CONFIG_FILENAME}.`
        : `This repository has no ${CONFIG_FILENAME} — it is an unmanaged released app.`,
      '',
      'Run setup_repository first so the Git strategy is recorded in the repository instead of being guessed per session.',
    );
  }
  if (await ctx.git.hasRemote()) {
    try {
      await ctx.git.fetch();
    } catch (err: any) {
      return blocked(`✗ Could not fetch origin — ${err.message}`, '', 'Nothing was changed: the state of origin has to be known first.');
    }
  }
  return null;
}

export function resolveProject(ctx: ProjectContext, opts: { allowXcodebuild?: boolean } = {}): Promise<DetectedProject | null> {
  return detectProject(ctx.root, { ...ctx.config.project, ...opts });
}
