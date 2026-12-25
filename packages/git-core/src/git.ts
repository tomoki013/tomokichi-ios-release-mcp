import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BranchRef, CommitSummary, MergeTreeResult, WorkingTreeStatus } from './types.js';

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface ExecOptions {
  env?: Record<string, string>;
  timeoutMs?: number;
}

const LOCAL_TIMEOUT_MS = 60_000;
const NETWORK_TIMEOUT_MS = 120_000;
const MAX_BUFFER = 64 * 1024 * 1024;

export class GitError extends Error {
  constructor(
    readonly args: string[],
    readonly code: number,
    readonly stderr: string,
  ) {
    super(`git ${args[0]} failed: ${summarizeStderr(stderr) || `exit code ${code}`}`);
    this.name = 'GitError';
  }
}

/**
 * Thin, typed access to Git.
 *
 * Two properties the rest of the server relies on:
 * - `origin` is the source of truth. `resolveBranch` always says how the local
 *   branch relates to it, instead of silently answering from a stale local ref.
 * - merges are built as objects (`mergeTree` + `commitMerge`) and only then published.
 *   Nothing here checks a branch out in order to merge into it, so a failure
 *   can never leave the user's working tree half-merged.
 */
export class GitClient {
  constructor(
    readonly cwd: string,
    readonly remote = 'origin',
  ) {}

  /** Runs git and returns the exit code instead of throwing — for commands whose exit code is the answer. */
  exec(args: string[], opts: ExecOptions = {}): Promise<ExecResult> {
    return new Promise((resolve) => {
      execFile(
        'git',
        args,
        {
          cwd: this.cwd,
          env: gitEnv(opts.env),
          maxBuffer: MAX_BUFFER,
          timeout: opts.timeoutMs ?? LOCAL_TIMEOUT_MS,
        },
        (error: any, stdout, stderr) => {
          if (!error) return resolve({ code: 0, stdout, stderr });
          const code = typeof error.code === 'number' ? error.code : -1;
          const reason = error.killed ? 'timed out' : code === -1 ? String(error.message) : '';
          resolve({ code, stdout: stdout ?? '', stderr: [stderr, reason].filter(Boolean).join('\n') });
        },
      );
    });
  }

  /** Runs git and returns stdout, throwing a GitError on failure. */
  async run(args: string[], opts: ExecOptions = {}): Promise<string> {
    const result = await this.exec(args, opts);
    if (result.code !== 0) throw new GitError(args, result.code, result.stderr);
    return result.stdout;
  }

  private async lines(args: string[]): Promise<string[]> {
    return (await this.run(args)).split('\n').filter(Boolean);
  }

  // --- repository ---------------------------------------------------------

  /** Absolute path of the working tree root, or null outside a repository. */
  async topLevel(): Promise<string | null> {
    const { code, stdout } = await this.exec(['rev-parse', '--show-toplevel']);
    return code === 0 ? stdout.replace(/\n$/, '') : null;
  }

  /** The .git directory shared by all worktrees — a place for local records that can never dirty the tree. */
  async commonDir(): Promise<string> {
    return (await this.run(['rev-parse', '--path-format=absolute', '--git-common-dir'])).replace(/\n$/, '');
  }

  /** Checked-out branch, or '' when HEAD is detached. */
  async currentBranch(): Promise<string> {
    const { stdout } = await this.exec(['symbolic-ref', '--quiet', '--short', 'HEAD']);
    return stdout.trim();
  }

  async workingTreeStatus(): Promise<WorkingTreeStatus> {
    const entries = (await this.run(['status', '--porcelain=v1', '-z'])).split('\0');
    const status: WorkingTreeStatus = { clean: true, staged: [], modified: [], untracked: [], conflicted: [] };
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (!entry) continue;
      const [x, y] = entry;
      const path = entry.slice(3);
      status.clean = false;
      if (x === 'R' || x === 'C') i++; // the next field is the original path
      if (x === '?') status.untracked.push(path);
      else if (x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D')) status.conflicted.push(path);
      else {
        if (x !== ' ') status.staged.push(path);
        if (y !== ' ') status.modified.push(path);
      }
    }
    return status;
  }

  // --- remote -------------------------------------------------------------

  async remoteUrl(): Promise<string | null> {
    const { code, stdout } = await this.exec(['remote', 'get-url', this.remote]);
    return code === 0 ? stdout.trim() || null : null;
  }

  async hasRemote(): Promise<boolean> {
    return (await this.remoteUrl()) !== null;
  }

  /** Updates remote-tracking refs, dropping the ones deleted on the remote. */
  async fetch(): Promise<void> {
    await this.run(['fetch', '--prune', '--quiet', this.remote], { timeoutMs: NETWORK_TIMEOUT_MS });
  }

  /** Publishes `sha` as `branch`. Never forced: the remote rejects anything that isn't a fast-forward. */
  async pushCommit(sha: string, branch: string): Promise<void> {
    await this.run(['push', '--quiet', this.remote, `${sha}:refs/heads/${branch}`], { timeoutMs: NETWORK_TIMEOUT_MS });
  }

  /** Deletes `branch` on the remote, only if it still points at `expectedSha`. */
  async deleteRemoteBranch(branch: string, expectedSha: string): Promise<void> {
    await this.run(
      ['push', '--quiet', `--force-with-lease=refs/heads/${branch}:${expectedSha}`, this.remote, `:refs/heads/${branch}`],
      { timeoutMs: NETWORK_TIMEOUT_MS },
    );
  }

  // --- branches -----------------------------------------------------------

  /** Where `branch` is, locally and on the remote (as of the last fetch), and which side is ahead. */
  async resolveBranch(branch: string): Promise<BranchRef> {
    const [local, remote] = await Promise.all([
      this.revParse(`refs/heads/${branch}`),
      this.revParse(`refs/remotes/${this.remote}/${branch}`),
    ]);
    const base = { branch, local, remote, ahead: 0, behind: 0 };
    if (!local && !remote) return { ...base, state: 'missing', tip: null };
    if (!remote) return { ...base, state: 'local-only', tip: local };
    if (!local) return { ...base, state: 'remote-only', tip: remote };
    if (local === remote) return { ...base, state: 'in-sync', tip: local };
    const { ahead, behind } = await this.aheadBehind(remote, local);
    if (behind === 0) return { ...base, ahead, state: 'ahead', tip: local };
    if (ahead === 0) return { ...base, behind, state: 'behind', tip: remote };
    return { ...base, ahead, behind, state: 'diverged', tip: null };
  }

  /** Names of branches starting with `prefix` that exist locally or on the remote. */
  async listBranches(prefix = ''): Promise<string[]> {
    const local = await this.lines(['for-each-ref', '--format=%(refname:lstrip=2)', 'refs/heads']);
    const remote = await this.lines(['for-each-ref', '--format=%(refname:lstrip=3)', `refs/remotes/${this.remote}`]);
    return [...new Set([...local, ...remote])].filter((b) => b !== 'HEAD' && b.startsWith(prefix)).sort();
  }

  async isValidBranchName(branch: string): Promise<boolean> {
    return (await this.exec(['check-ref-format', '--branch', branch])).code === 0;
  }

  /** Creates a local branch without checking it out. */
  async createBranch(branch: string, sha: string): Promise<void> {
    await this.run(['branch', '--no-track', branch, sha]);
  }

  async checkout(branch: string): Promise<void> {
    await this.run(['checkout', '--quiet', branch, '--']);
  }

  /**
   * Fast-forwards the local branch to `sha` after it was published. Works
   * whether or not the branch is checked out; refuses (returning why) rather
   * than overwriting local commits or uncommitted edits.
   */
  async advanceLocalBranch(branch: string, sha: string): Promise<{ ok: true } | { ok: false; reason: string }> {
    const local = await this.revParse(`refs/heads/${branch}`);
    if (!local || local === sha) return { ok: true };
    if (!(await this.isAncestor(local, sha))) return { ok: false, reason: 'it has local commits that are not on the published branch' };

    const checkedOutAt = await this.worktreeFor(branch);
    if (checkedOutAt === null) {
      await this.run(['update-ref', `refs/heads/${branch}`, sha, local]);
      return { ok: true };
    }
    if (checkedOutAt !== (await this.topLevel())) return { ok: false, reason: `it is checked out in ${checkedOutAt}` };
    const { code, stderr } = await this.exec(['merge', '--ff-only', '--quiet', sha]);
    return code === 0 ? { ok: true } : { ok: false, reason: summarizeStderr(stderr) || 'uncommitted changes are in the way' };
  }

  /** Deletes a local branch, only if it still points at `expectedSha`. */
  async deleteLocalBranch(branch: string, expectedSha: string): Promise<void> {
    await this.run(['update-ref', '-d', `refs/heads/${branch}`, expectedSha]);
  }

  /** Path of the worktree that has `branch` checked out, or null. */
  async worktreeFor(branch: string): Promise<string | null> {
    let path: string | null = null;
    for (const line of (await this.run(['worktree', 'list', '--porcelain'])).split('\n')) {
      if (line.startsWith('worktree ')) path = line.slice('worktree '.length);
      if (line === `branch refs/heads/${branch}`) return path;
    }
    return null;
  }

  // --- history ------------------------------------------------------------

  /** Full commit SHA for a revision, or null when it doesn't resolve. */
  async revParse(rev: string): Promise<string | null> {
    const { code, stdout } = await this.exec(['rev-parse', '--verify', '--quiet', `${rev}^{commit}`]);
    return code === 0 ? stdout.trim() || null : null;
  }

  /** True when `ancestor` is contained in `descendant`. False when either doesn't resolve. */
  async isAncestor(ancestor: string, descendant: string): Promise<boolean> {
    return (await this.exec(['merge-base', '--is-ancestor', ancestor, descendant])).code === 0;
  }

  async mergeBase(a: string, b: string): Promise<string | null> {
    const { code, stdout } = await this.exec(['merge-base', a, b]);
    return code === 0 ? stdout.trim() || null : null;
  }

  /** Commits on `branch` that `base` lacks (ahead), and the other way round (behind). */
  async aheadBehind(base: string, branch: string): Promise<{ ahead: number; behind: number }> {
    const [behind, ahead] = (await this.run(['rev-list', '--left-right', '--count', `${base}...${branch}`]))
      .trim()
      .split(/\s+/)
      .map(Number);
    return { ahead, behind };
  }

  /** `git log <range>`; pass extra flags such as --no-merges or --first-parent. */
  async log(range: string, flags: string[] = []): Promise<CommitSummary[]> {
    return (await this.lines(['log', ...flags, '--format=%H%x1f%s', range, '--'])).map((line) => {
      const [hash, subject] = line.split('\x1f');
      return { hash, subject };
    });
  }

  /**
   * The commit on `line`'s first-parent chain that brought `sha` in: the merge
   * commit for a merged branch, or `sha` itself when it was fast-forwarded.
   */
  async landingCommit(sha: string, line: string): Promise<string | null> {
    if (!(await this.isAncestor(sha, line))) return null;
    const chain = await this.lines(['rev-list', '--first-parent', '--reverse', line]);
    if (chain.includes(sha)) return sha;
    // "contains sha" is monotonic along the chain, so the first hit can be bisected.
    let low = 0;
    let high = chain.length - 1;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (await this.isAncestor(sha, chain[mid])) high = mid;
      else low = mid + 1;
    }
    return chain[low];
  }

  // --- content at a revision ----------------------------------------------

  async readFile(rev: string, path: string): Promise<string | null> {
    const { code, stdout } = await this.exec(['show', `${rev}:${path}`]);
    return code === 0 ? stdout : null;
  }

  /** Paths that differ in `range`. Files deleted in it are left out. */
  async changedFiles(range: string): Promise<string[]> {
    return (await this.run(['diff', '--name-only', '--no-renames', '--diff-filter=d', '-z', range, '--'])).split('\0').filter(Boolean);
  }

  /** Lines matching an extended regexp in the files of `rev` selected by `pathspecs`. */
  async grep(rev: string, pattern: string, pathspecs: string[]): Promise<string[]> {
    const args = ['grep', '-hIE', '-e', pattern, rev, '--', ...pathspecs];
    const { code, stdout, stderr } = await this.exec(args);
    if (code === 1) return [];
    if (code !== 0) throw new GitError(args, code, stderr);
    return stdout.split('\n').filter(Boolean);
  }

  // --- merging ------------------------------------------------------------

  /**
   * Merges `source` into `base` in memory: no ref, index or working tree is
   * touched. Conflicts are reported, never resolved — except when every
   * conflicting path matches `keepBaseVersionOf`, where base's version is kept.
   */
  async mergeTree(base: string, source: string, keepBaseVersionOf?: RegExp): Promise<MergeTreeResult> {
    const probe = await this.exec(['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', base, source]);
    // 0 = clean, 1 = conflicts. Anything else means Git could not answer.
    if (probe.code !== 0 && probe.code !== 1) {
      return { kind: 'failed', error: summarizeStderr(probe.stderr) || 'git merge-tree failed (Git 2.38+ is required)' };
    }
    const [first, ...rest] = probe.stdout.split('\0');
    const tree = first.trim();
    if (probe.code === 0) return { kind: 'clean', tree, kept: [] };

    const files = [...new Set(rest.filter(Boolean))];
    const keepable = files.length > 0 && keepBaseVersionOf !== undefined && files.every((f) => keepBaseVersionOf.test(f));
    if (!keepable) return { kind: 'conflict', files };
    return { kind: 'clean', tree: await this.treeWithBaseVersions(tree, base, files), kept: files };
  }

  /** Records a merge computed by `mergeTree`. The commit is on no branch until the caller publishes it. */
  async commitMerge(tree: string, base: string, source: string, message: string): Promise<string> {
    const sign = (await this.exec(['config', '--type=bool', 'commit.gpgsign'])).stdout.trim() === 'true' ? ['-S'] : [];
    return (await this.run(['commit-tree', ...sign, tree, '-p', base, '-p', source, '-m', message])).trim();
  }

  /** `tree` with `paths` replaced by what `base` has there, built in a throwaway index. */
  private async treeWithBaseVersions(tree: string, base: string, paths: string[]): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'ios-release-index-'));
    const env = { GIT_INDEX_FILE: join(dir, 'index') };
    try {
      await this.run(['read-tree', tree], { env });
      for (const path of paths) {
        const entry = await this.run(['ls-tree', '-z', '--full-tree', base, '--', path]);
        const match = entry.match(/^(\d+) \w+ ([0-9a-f]+)\t/);
        if (match) await this.run(['update-index', '--add', '--cacheinfo', `${match[1]},${match[2]},${path}`], { env });
        else await this.run(['update-index', '--force-remove', '--', path], { env });
      }
      return (await this.run(['write-tree'], { env })).trim();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  // --- tags ---------------------------------------------------------------

  async listTags(): Promise<string[]> {
    return this.lines(['tag', '--list']);
  }

  /** Commit a local tag points at (annotated tags are dereferenced), or null. */
  async localTagCommit(tag: string): Promise<string | null> {
    return this.revParse(`refs/tags/${tag}`);
  }

  /** Commit the tag points at on the remote, or null. Throws when the remote can't be asked. */
  async remoteTagCommit(tag: string): Promise<string | null> {
    const out = await this.run(['ls-remote', this.remote, `refs/tags/${tag}`, `refs/tags/${tag}^{}`], {
      timeoutMs: NETWORK_TIMEOUT_MS,
    });
    const refs = new Map(
      out
        .split('\n')
        .filter(Boolean)
        .map((line) => line.split('\t').reverse() as [string, string]),
    );
    return refs.get(`refs/tags/${tag}^{}`) ?? refs.get(`refs/tags/${tag}`) ?? null;
  }

  async fetchTag(tag: string): Promise<void> {
    await this.run(['fetch', '--quiet', '--no-tags', this.remote, `refs/tags/${tag}:refs/tags/${tag}`], {
      timeoutMs: NETWORK_TIMEOUT_MS,
    });
  }

  /** Creates an annotated tag. Fails when the tag exists: published tags are never moved. */
  async createTag(tag: string, message: string, commit: string): Promise<void> {
    await this.run(['tag', '-a', tag, '-m', message, commit]);
  }

  async pushTag(tag: string): Promise<void> {
    await this.run(['push', '--quiet', this.remote, `refs/tags/${tag}`], { timeoutMs: NETWORK_TIMEOUT_MS });
  }
}

function gitEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' };
  // Set when this process is started from a Git hook; they would redirect every command.
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  return { ...env, ...extra };
}

/** The lines of Git's stderr worth showing, without hints or credentials embedded in URLs. */
function summarizeStderr(stderr: string): string {
  return stderr
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('hint:'))
    .join(' / ')
    .replace(/(\w+:\/\/)[^/@\s]+@/g, '$1');
}

/** Parses a GitHub `owner/repo` pair out of an https or ssh remote URL. */
export function parseOwnerRepo(remoteUrl: string): { owner: string; repo: string } | null {
  const match = remoteUrl.match(/^(?:\w+:\/\/)?(?:[^@/]+@)?(?:www\.)?github\.com(?::\d+)?[/:]([^/]+)\/([^/]+?)(?:\.git)?\/?$/);
  return match ? { owner: match[1], repo: match[2] } : null;
}
