import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { ProjectContext } from './core/context.js';
import { blocked, type ToolResult } from './core/result.js';
import { STRATEGIES, STRATEGY_NAMES } from './strategies/index.js';
import { createReleasePr } from './tools/createReleasePr.js';
import { doctor } from './tools/doctor.js';
import { finishHotfix } from './tools/finishHotfix.js';
import { finishRelease } from './tools/finishRelease.js';
import { getAppStatus } from './tools/getAppStatus.js';
import { migrateStrategy } from './tools/migrateStrategy.js';
import { prepareRelease } from './tools/prepareRelease.js';
import { setupRepository } from './tools/setupRepository.js';
import { startHotfix } from './tools/startHotfix.js';
import { syncRelease } from './tools/syncRelease.js';
import { SERVER_NAME, SERVER_VERSION } from './version.js';

const INSTRUCTIONS = `Owns the Git/GitHub release workflow of iOS apps already published on the App Store.
Call get_app_status first; it names the next action. Then:
  release: prepare_release -> create_release_pr -> (a human merges, the version goes live) -> finish_release
  hotfix:  start_hotfix -> commit the fix -> finish_hotfix (opens the PR) -> (merged and live) -> finish_hotfix again
Do not create release/hotfix branches, merge into production or create vX.Y.Z tags with plain git. If a tool returns
an error it changed nothing beyond what it lists: fix the cause and call it again, never work around it with git.
Set app_store_live: true only after the user, or App Store Connect, has confirmed that the version is on sale.`;

const version = z.string().describe('Version in the form x.y.z, e.g. "1.1.0".');
const dryRun = z.boolean().optional().describe('Report what would happen, from the real repository state, without changing anything.');
const appStoreLive = z
  .boolean()
  .optional()
  .describe('Set to true only when it is confirmed that this version is live on the App Store. Required to create the vX.Y.Z tag.');
const strategy = z.enum(STRATEGY_NAMES);

const READ_ONLY = { readOnlyHint: true, openWorldHint: true };
const WRITES = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };
const CAN_DELETE = { readOnlyHint: false, destructiveHint: true, openWorldHint: true };

/** `loadContext` runs for every call: the repository changes between calls, and so may its config. */
export function createServer(loadContext: () => Promise<ProjectContext>): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION }, { instructions: INSTRUCTIONS });

  // Clients may send calls in parallel, but there is one repository: run them one at a time.
  let queue: Promise<unknown> = Promise.resolve();
  const run = (action: (ctx: ProjectContext) => Promise<ToolResult>) => {
    const result = queue.then(async () => {
      const { ok, text } = await loadContext()
        .then(action)
        .catch((err: any) => blocked(`✗ ${err?.message ?? err}`, '', 'Stopped at this error. Run get_app_status to see where things stand.'));
      return { content: [{ type: 'text' as const, text }], isError: !ok };
    });
    queue = result;
    return result;
  };

  server.registerTool(
    'get_app_status',
    {
      description:
        'READ-ONLY (fetches origin). START HERE in any released iOS app repository. Reports whether the repo is managed by this MCP, its Git strategy, how each branch relates to origin, the production tag, release/hotfix in progress, CI, blocking issues and the recommended next action.',
      annotations: READ_ONLY,
    },
    () => run(getAppStatus),
  );

  server.registerTool(
    'setup_repository',
    {
      description:
        'WRITES FILES AND BRANCHES. Registers a released app with this MCP: writes .app-dev-mcp.json (pinning the strategy), creates the development branch locally, writes .github/workflows/*.yml and the PR template, and protects unprotected branches on GitHub. Idempotent. Never pushes commits, never replaces existing branch protection or a hand-written file, and never replaces a managed workflow that differs from its template unless overwrite_workflows: true.',
      inputSchema: {
        strategy: strategy
          .optional()
          .describe(`Required the first time; ask the user. ${STRATEGY_NAMES.map((n) => `${n} = ${STRATEGIES[n].summary}`).join(' ')}`),
        lifecycle: z.enum(['development', 'released']).optional().describe('Defaults to "released". "development" is only for an app that has never shipped.'),
        dry_run: dryRun,
        configure_branch_protection: z.boolean().optional().describe('Also protect branches on GitHub (needs credentials). Default true.'),
        overwrite_workflows: z
          .boolean()
          .optional()
          .describe('Replace managed workflow files that differ from the current template, discarding hand edits. Default false; see the diff with dry_run first. Files marked "(customized)" are never touched.'),
      },
      annotations: { ...CAN_DELETE, idempotentHint: true },
    },
    (a) =>
      run((ctx) =>
        setupRepository(ctx, {
          strategy: a.strategy,
          lifecycle: a.lifecycle,
          dryRun: a.dry_run,
          configureBranchProtection: a.configure_branch_protection,
          overwriteWorkflows: a.overwrite_workflows,
        }),
      ),
  );

  server.registerTool(
    'prepare_release',
    {
      description:
        'CREATES AND PUSHES A BRANCH (large strategy). Checks that a version can become a release candidate — clean tree, free and increasing version, Xcode project at that version, no un-synced hotfix, no committed secrets, App Store "What\'s New" written, CI green on the exact commit — and records it. small: the release branch itself is the candidate. large: cuts release/X.Y.Z from develop.',
      inputSchema: { version, dry_run: dryRun },
      annotations: WRITES,
    },
    (a) => run((ctx) => prepareRelease(ctx, { version: a.version, dryRun: a.dry_run })),
  );

  server.registerTool(
    'create_release_pr',
    {
      description:
        'CREATES A PULL REQUEST ON GITHUB from the release candidate into production, with a change summary and the App Store "What\'s New" text for review. Pushes fixes committed on release/X.Y.Z first. Returns the existing PR when there is one. Never merges it. Needs GitHub credentials.',
      inputSchema: { version, dry_run: dryRun },
      annotations: { ...WRITES, idempotentHint: true },
    },
    (a) => run((ctx) => createReleasePr(ctx, { version: a.version, dryRun: a.dry_run })),
  );

  server.registerTool(
    'finish_release',
    {
      description:
        'TAGS AND PUSHES. Run after the release PR is merged AND the version is live on the App Store. Finds the production commit that shipped, creates and pushes the annotated vX.Y.Z tag on it (never moving an existing tag), and merges production back into the development line. Refuses while the PR is unmerged; merges by itself only when origin is not on GitHub or the config does not require a PR. Safe to re-run after a failure: finished steps are skipped.',
      inputSchema: {
        version,
        app_store_live: appStoreLive,
        dry_run: dryRun,
        delete_release_branch: z.boolean().optional().describe('Delete release/X.Y.Z (large strategy), locally and on origin, once production contains all of it. Default false.'),
      },
      annotations: { ...CAN_DELETE, idempotentHint: true },
    },
    (a) =>
      run((ctx) =>
        finishRelease(ctx, { version: a.version, appStoreLive: a.app_store_live, dryRun: a.dry_run, deleteReleaseBranch: a.delete_release_branch }),
      ),
  );

  server.registerTool(
    'start_hotfix',
    {
      description:
        'CREATES AND CHECKS OUT A LOCAL BRANCH hotfix/<version-or-name> from the current production branch on origin, for an urgent fix to the published version. Nothing is pushed. Warns when production already contains work that is not live yet.',
      inputSchema: {
        name: z.string().describe('Short name for the hotfix, e.g. "startup crash".'),
        version: z.string().optional().describe('Version the hotfix will ship as, e.g. "1.0.1". Recommended: it becomes the branch name.'),
        dry_run: dryRun,
      },
      annotations: WRITES,
    },
    (a) => run((ctx) => startHotfix(ctx, { name: a.name, version: a.version, dryRun: a.dry_run })),
  );

  server.registerTool(
    'finish_hotfix',
    {
      description:
        'CREATES A PULL REQUEST; LATER TAGS, MERGES AND PUSHES. Call it twice. 1) Fix committed: checks the version and the App Store "What\'s New", pushes the hotfix branch and opens its PR into production. 2) PR merged and version live: with app_store_live: true, tags vX.Y.Z on the commit that shipped and merges production into the development branch and every in-flight release/X.Y.Z. Stops on conflicts instead of resolving them. Safe to re-run after a failure.',
      inputSchema: {
        name: z.string().optional().describe('The name passed to start_hotfix. May be omitted when a version is given or only one hotfix is open.'),
        version: z.string().optional().describe('Version the hotfix ships as, e.g. "1.0.1". May be omitted when start_hotfix was given one.'),
        app_store_live: appStoreLive,
        dry_run: dryRun,
        delete_branch: z.boolean().optional().describe('Delete the hotfix branch, locally and on origin, once production contains all of it. Default false.'),
      },
      annotations: { ...CAN_DELETE, idempotentHint: true },
    },
    (a) =>
      run((ctx) =>
        finishHotfix(ctx, { name: a.name, version: a.version, appStoreLive: a.app_store_live, dryRun: a.dry_run, deleteBranch: a.delete_branch }),
      ),
  );

  server.registerTool(
    'sync_release',
    {
      description:
        'MERGES AND PUSHES production into the development line: "release" for small, "develop" plus every in-flight release/X.Y.Z for large. Does not switch your branch or need a clean tree. Stops on conflicts. dry_run previews each merge.',
      inputSchema: { dry_run: dryRun },
      annotations: { ...WRITES, idempotentHint: true },
    },
    (a) => run((ctx) => syncRelease(ctx, { dryRun: a.dry_run })),
  );

  server.registerTool(
    'migrate_strategy',
    {
      description:
        'REWRITES CONFIG AND WORKFLOWS, CREATES A BRANCH. Moves this repository to another Git strategy (small -> large is the main direction). Dry-runs by default; large -> small additionally requires confirm: true. Never deletes branches, and changes nothing if anything stands in the way.',
      inputSchema: {
        to: strategy.describe('Target strategy.'),
        dry_run: z.boolean().optional().describe('Defaults to true — pass false to apply the plan.'),
        confirm: z.boolean().optional().describe('Required for large -> small. Ask the user first.'),
      },
      annotations: CAN_DELETE,
    },
    (a) => run((ctx) => migrateStrategy(ctx, { to: a.to, dryRun: a.dry_run, confirm: a.confirm })),
  );

  server.registerTool(
    'doctor',
    {
      description:
        'READ-ONLY (fetches origin). Diagnoses the repository against the released-app Git policy: config, branches out of sync with origin, tags missing or off production, direct commits to production, un-synced hotfixes, candidates without "What\'s New", outdated or edited workflows, PRs without CI, branch protection. Reports only — never repairs.',
      annotations: READ_ONLY,
    },
    () => run(doctor),
  );

  return server;
}
