import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { latestProductionTag, reportedTip } from '../core/branches.js';
import { CONFIG_FILENAME, LEGACY_CONFIG_FILENAME, defaultConfig, saveConfig, type AppDevConfig, type Lifecycle } from '../core/config.js';
import { resolveProject, type ProjectContext } from '../core/context.js';
import { writeManagedFile } from '../core/files.js';
import { blocked, done, formatSteps, type Step, type ToolResult } from '../core/result.js';
import { STRATEGIES, STRATEGY_NAMES, type Strategy, type StrategyName } from '../strategies/index.js';
import { generatePullRequestTemplate, workflowsFor } from '../workflows/index.js';

export interface SetupRepositoryOptions {
  strategy?: StrategyName;
  lifecycle?: Lifecycle;
  dryRun?: boolean;
  configureBranchProtection?: boolean;
  /** Replace managed workflows that differ from the template. */
  overwriteWorkflows?: boolean;
}

/** Registers a released app, and repairs a registration that is missing pieces. Idempotent. */
export async function setupRepository(ctx: ProjectContext, opts: SetupRepositoryOptions = {}): Promise<ToolResult> {
  const { dryRun = false, configureBranchProtection = true, overwriteWorkflows = false } = opts;
  if (!ctx.isRepo) return blocked('This directory is not a Git repository. Run `git init` first.');
  if (ctx.managed && ctx.configErrors.length) {
    return blocked(...ctx.configErrors.map((e) => `✗ ${e}`), '', `Fix ${CONFIG_FILENAME} by hand first; setup_repository does not overwrite it.`);
  }
  if (ctx.managed && opts.strategy && opts.strategy !== ctx.config.strategy) {
    return blocked(
      `This repository is already registered with strategy "${ctx.config.strategy}".`,
      '',
      "setup_repository never changes a repository's strategy: that would silently change the branch model",
      `of a shipped app. Use migrate_strategy(to: "${opts.strategy}") instead.`,
    );
  }
  const strategyName = ctx.managed ? ctx.config.strategy : opts.strategy;
  if (!strategyName) return proposeStrategy(ctx.root);

  const steps: Step[] = [];
  if (await ctx.git.hasRemote()) {
    await ctx.git.fetch().catch((err: any) => steps.push({ ok: false, line: `origin could not be fetched, working from what is known locally — ${err.message}` }));
  }

  // --- config -------------------------------------------------------------
  const config = ctx.managed ? ctx.config : newConfig(ctx, strategyName, opts.lifecycle ?? 'released');
  const project = await resolveProject(ctx, { allowXcodebuild: true });
  if (ctx.managed) {
    steps.push({ ok: true, line: `${CONFIG_FILENAME} already present (strategy: ${config.strategy})` });
    if (opts.lifecycle && opts.lifecycle !== config.lifecycle) {
      if (ctx.configSource !== 'file') {
        steps.push({ ok: false, line: `lifecycle not changed — check out a branch that has ${CONFIG_FILENAME} first` });
      } else {
        config.lifecycle = opts.lifecycle;
        if (!dryRun) saveConfig(ctx.root, config);
        steps.push({ ok: true, line: `lifecycle set to "${config.lifecycle}"` });
      }
    }
  } else {
    // Pin what was detected, so later sessions don't depend on detecting it again.
    if (project?.scheme) config.project = { path: project.projectPath, scheme: project.scheme };
    if (!dryRun) saveConfig(ctx.root, config);
    steps.push({ ok: true, line: `${CONFIG_FILENAME} created (strategy: ${config.strategy}, lifecycle: ${config.lifecycle})` });
    if (ctx.configSource === 'legacy') {
      steps.push({ ok: true, line: `migrated settings from ${LEGACY_CONFIG_FILENAME} (the old file is left in place — delete it once you are happy)` });
    }
  }

  // --- branches, files, GitHub --------------------------------------------
  const strategy = STRATEGIES[strategyName].create(config.branches);
  steps.push(...(await ensureBranches(ctx, strategy, dryRun)));

  const writeOpts = { dryRun, overwrite: overwriteWorkflows };
  if (project?.scheme) {
    if (project.generator) steps.push({ ok: true, line: `${project.generator} project detected — workflows generate ${project.projectPath} before building` });
    for (const file of workflowsFor(project, config)) steps.push(writeManagedFile(ctx.root, file.path, file.content, writeOpts));
  } else {
    steps.push({
      ok: false,
      line: `Could not detect an Xcode project/scheme — skipped GitHub Actions workflows. Add "project.path" / "project.scheme" to ${CONFIG_FILENAME} and re-run setup_repository.`,
    });
  }
  steps.push(writeManagedFile(ctx.root, '.github/pull_request_template.md', generatePullRequestTemplate(), writeOpts));

  if (configureBranchProtection) steps.push(...(await protectBranches(ctx, strategy, dryRun)));
  else steps.push({ ok: true, line: 'branch protection skipped (configure_branch_protection: false)' });

  if (config.lifecycle === 'released' && !(await latestProductionTag(ctx))) {
    steps.push({ ok: false, line: 'no vX.Y.Z production tag found — tag the currently published commit so releases are traceable' });
  }

  const lines = [dryRun ? 'setup_repository (dry run)' : 'setup_repository', '', ...formatSteps(steps), ''];
  if (dryRun) return done(...lines, 'No changes were made.');
  if (!(await ctx.git.workingTreeStatus()).clean) {
    lines.push(`Next: commit the generated files and land them on "${strategy.productionBranch}", then run sync_release to bring them into "${strategy.developmentBranch}".`);
  }
  lines.push(steps.every((s) => s.ok) ? 'Repository is registered and consistent.' : 'Registered, but the ⚠ items above still need attention.');
  return done(...lines);
}

function newConfig(ctx: ProjectContext, strategy: StrategyName, lifecycle: Lifecycle): AppDevConfig {
  if (ctx.configSource !== 'legacy') return defaultConfig(strategy, lifecycle);
  // .appdev.yml only ever described small repositories; for another strategy its development branch doesn't apply.
  const config = { ...ctx.config, strategy, lifecycle };
  if (strategy !== ctx.config.strategy) {
    config.branches = { ...config.branches, development: STRATEGIES[strategy].defaultDevelopmentBranch };
  }
  return config;
}

async function ensureBranches(ctx: ProjectContext, strategy: Strategy, dryRun: boolean): Promise<Step[]> {
  const production = await ctx.git.resolveBranch(strategy.productionBranch);
  const development = await ctx.git.resolveBranch(strategy.developmentBranch);
  const productionTip = reportedTip(production);
  const steps: Step[] = [
    productionTip
      ? { ok: true, line: `production branch "${production.branch}" present` }
      : { ok: false, line: `production branch "${production.branch}" does not exist — create it before continuing` },
  ];
  if (development.local) {
    steps.push({ ok: true, line: `"${development.branch}" branch already exists` });
  } else if (development.remote) {
    if (!dryRun) await ctx.git.createBranch(development.branch, development.remote);
    steps.push({ ok: true, line: `"${development.branch}" checked out from origin as a local branch` });
  } else if (!productionTip) {
    steps.push({ ok: false, line: `cannot create "${development.branch}" — "${production.branch}" is missing` });
  } else {
    if (!dryRun) await ctx.git.createBranch(development.branch, productionTip);
    steps.push({ ok: true, line: `"${development.branch}" branch created from "${production.branch}" (sync_release publishes it)` });
  }
  return steps;
}

/** Adds protection where there is none. Existing rules are someone's decision, so they are reported on and never replaced. */
async function protectBranches(ctx: ProjectContext, strategy: Strategy, dryRun: boolean): Promise<Step[]> {
  if (!ctx.github) return [{ ok: false, line: `branch protection skipped — ${ctx.githubUnavailable}` }];
  const steps: Step[] = [];
  for (const branch of strategy.protectedBranches) {
    if (branch.endsWith('*')) {
      steps.push({ ok: true, line: `note: protect "${branch}" with a GitHub ruleset — the branch-protection API cannot match a pattern` });
      continue;
    }
    try {
      const current = await ctx.github.branchProtection(branch);
      if (current.kind === 'branch-missing') {
        steps.push({ ok: false, line: `"${branch}" is not on GitHub yet — push it, then re-run setup_repository to protect it` });
      } else if (current.kind === 'protected') {
        steps.push(
          current.gaps.length
            ? { ok: false, line: `"${branch}" has its own protection rules, left as they are, but ${current.gaps.join(' and ')}` }
            : { ok: true, line: `"${branch}" protection already configured` },
        );
      } else {
        if (!dryRun) await ctx.github.protectBranch(branch);
        steps.push({ ok: true, line: `"${branch}" protection configured (PR required, force-push/delete blocked)` });
      }
    } catch (err: any) {
      steps.push({ ok: false, line: `"${branch}" could not be protected — ${err.message}` });
    }
  }
  return steps;
}

/** The strategy is never inferred silently: this proposes one, with the evidence, and stops for a human to decide. */
function proposeStrategy(root: string): ToolResult {
  const signals = largeSignals(root);
  const suggestion: StrategyName = signals.length >= 2 ? 'large' : 'small';
  return blocked(
    'setup_repository needs an explicit strategy.',
    '',
    `It fixes this repository's branch model for good, so it is recorded in ${CONFIG_FILENAME} rather than re-guessed each session.`,
    '',
    ...STRATEGY_NAMES.map((name) => `  ${name} — ${STRATEGIES[name].summary}`),
    '',
    ...(signals.length ? ['Signals of a large app found here:', ...signals.map((s) => `  - ${s}`)] : ['No signals of a large app found here.']),
    '',
    `Suggestion: "${suggestion}" — a suggestion only; ask the user to decide.`,
    `Then re-run: setup_repository(strategy: "${suggestion}")`,
  );
}

function largeSignals(root: string): string[] {
  const entries = readdirSync(root);
  const signals = ['server', 'backend', 'api', 'functions', 'supabase', 'migrations']
    .filter((dir) => entries.includes(dir))
    .map((dir) => `"${dir}/" directory (backend or migrations)`);
  if (entries.some((e) => e.endsWith('.xcdatamodeld'))) signals.push('Core Data model (schema migrations)');
  if (existsSync(join(root, 'Package.swift'))) signals.push('Package.swift (multi-module project)');
  return signals;
}
