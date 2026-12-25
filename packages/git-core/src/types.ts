export interface WorkingTreeStatus {
  clean: boolean;
  staged: string[];
  modified: string[];
  untracked: string[];
  conflicted: string[];
}

export interface CommitSummary {
  hash: string;
  subject: string;
}

export type BranchState = 'missing' | 'local-only' | 'remote-only' | 'in-sync' | 'ahead' | 'behind' | 'diverged';

/** A branch as it exists on both sides. `ahead`/`behind` are local relative to the remote. */
export interface BranchRef {
  branch: string;
  local: string | null;
  remote: string | null;
  state: BranchState;
  /** The newest commit of the branch; null when it is missing or the two sides diverged. */
  tip: string | null;
  ahead: number;
  behind: number;
}

export type MergeTreeResult =
  | { kind: 'clean'; tree: string; kept: string[] }
  | { kind: 'conflict'; files: string[] }
  | { kind: 'failed'; error: string };

export interface CheckSummary {
  name: string;
  state: 'success' | 'failure' | 'pending';
}

export interface CiStatus {
  /** "none" = nothing has reported on the commit. */
  state: 'success' | 'failure' | 'pending' | 'none';
  checks: CheckSummary[];
}

export interface PullRequestRef {
  number: number;
  url: string;
  title: string;
  headSha: string;
  mergeCommit: string | null;
}

export type BranchProtection =
  | { kind: 'protected'; gaps: string[] }
  | { kind: 'unprotected' }
  | { kind: 'branch-missing' };
