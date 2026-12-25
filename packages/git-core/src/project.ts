import yaml from 'js-yaml';
import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { GitClient } from './git.js';

export type ProjectGenerator = 'xcodegen' | 'tuist';

export interface DetectedProject {
  projectType: 'xcworkspace' | 'xcodeproj';
  projectPath: string;
  scheme: string | null;
  /** Tool that produces the .xcodeproj from a spec file, when the project is generated rather than committed. */
  generator: ProjectGenerator | null;
}

const GENERATOR_SPECS: Array<{ generator: ProjectGenerator; file: string; namePattern: RegExp }> = [
  { generator: 'xcodegen', file: 'project.yml', namePattern: /^name:\s*["']?([^"'\n#]+?)["']?\s*(#.*)?$/m },
  { generator: 'tuist', file: 'Project.swift', namePattern: /name:\s*"([^"]+)"/ },
];

export interface DetectProjectOptions {
  /** Configured values win over detection. */
  path?: string;
  scheme?: string;
  /** Ask `xcodebuild -list` when no shared scheme is on disk. Slow (it may resolve packages), so opt-in. */
  allowXcodebuild?: boolean;
}

/** Best-effort detection of the Xcode project in `cwd`. Never throws. */
export async function detectProject(cwd: string, opts: DetectProjectOptions = {}): Promise<DetectedProject | null> {
  const generated = findGeneratedProject(cwd);
  // A generated .xcodeproj is usually gitignored, so a fresh checkout only has the spec to go by.
  const projectPath = opts.path ?? findProjectFile(cwd) ?? (generated?.name ? `${generated.name}.xcodeproj` : null);
  if (!projectPath || !/\.(xcworkspace|xcodeproj)$/.test(projectPath)) return null;

  const stem = basename(projectPath).replace(/\.\w+$/, '');
  let scheme = opts.scheme ?? pickScheme(sharedSchemes(cwd, projectPath), stem) ?? pickScheme(xcodegenSchemes(cwd), stem);
  if (!scheme && generated) scheme = stem; // generators name the scheme after the project
  if (!scheme && opts.allowXcodebuild) scheme = pickScheme(await listSchemes(cwd, projectPath), stem);

  return {
    projectType: projectPath.endsWith('.xcworkspace') ? 'xcworkspace' : 'xcodeproj',
    projectPath,
    scheme,
    generator: generated?.generator ?? null,
  };
}

export interface AppVersion {
  /** Distinct marketing versions found. Usually one; extensions and test targets may add others. */
  versions: string[];
  builds: string[];
}

const VERSION_FILES = ['*.pbxproj', '*.xcconfig', '*project.yml', '*Project.swift', ':(exclude,top)Pods/*', ':(exclude,top)Carthage/*'];

/**
 * The app version recorded in the project files of a specific commit. Read from
 * Git rather than from `xcodebuild -showBuildSettings`, which only knows about
 * the branch that happens to be checked out and takes tens of seconds.
 */
export async function readAppVersion(git: GitClient, rev: string): Promise<AppVersion> {
  const lines = await git.grep(
    rev,
    'MARKETING_VERSION|CURRENT_PROJECT_VERSION|CFBundleShortVersionString|CFBundleVersion',
    VERSION_FILES,
  );
  const collect = (keys: string) => {
    const re = new RegExp(`(?:${keys})"?\\s*[:=]\\s*(?:\\.string\\(|\\.init\\(stringLiteral:\\s*)?["']?(\\d+(?:\\.\\d+)*)`);
    return [...new Set(lines.map((line) => line.match(re)?.[1]).filter((v): v is string => Boolean(v)))];
  };
  return {
    versions: collect('MARKETING_VERSION|CFBundleShortVersionString'),
    builds: collect('CURRENT_PROJECT_VERSION|CFBundleVersion'),
  };
}

function findGeneratedProject(cwd: string): { generator: ProjectGenerator; name: string | null } | null {
  for (const spec of GENERATOR_SPECS) {
    const path = join(cwd, spec.file);
    if (!existsSync(path)) continue;
    return { generator: spec.generator, name: readFileSync(path, 'utf-8').match(spec.namePattern)?.[1]?.trim() ?? null };
  }
  return null;
}

function listDir(path: string): string[] {
  try {
    return readdirSync(path).sort();
  } catch {
    return [];
  }
}

function findProjectFile(cwd: string): string | null {
  const entries = listDir(cwd);
  return entries.find((e) => e.endsWith('.xcworkspace')) ?? entries.find((e) => e.endsWith('.xcodeproj')) ?? null;
}

/** Schemes shared through the repository — the only ones CI can see anyway. */
function sharedSchemes(cwd: string, projectPath: string): string[] {
  const containers = [projectPath, ...listDir(cwd).filter((e) => e.endsWith('.xcodeproj') && e !== projectPath)];
  for (const container of containers) {
    const schemes = listDir(join(cwd, container, 'xcshareddata', 'xcschemes'))
      .filter((f) => f.endsWith('.xcscheme'))
      .map((f) => basename(f, '.xcscheme'));
    if (schemes.length > 0) return schemes;
  }
  return [];
}

/**
 * Schemes an XcodeGen spec generates: the top-level `schemes:`, and targets with their own `scheme:` (named after
 * the target). Neither has to match the project name, not even in case.
 */
function xcodegenSchemes(cwd: string): string[] {
  const path = join(cwd, 'project.yml');
  if (!existsSync(path)) return [];
  try {
    const spec = yaml.load(readFileSync(path, 'utf-8')) as {
      schemes?: Record<string, unknown>;
      targets?: Record<string, { scheme?: unknown } | null>;
    } | null;
    const targets = Object.entries(spec?.targets ?? {}).filter(([, target]) => target?.scheme !== undefined);
    return [...Object.keys(spec?.schemes ?? {}), ...targets.map(([name]) => name)];
  } catch {
    return []; // unreadable spec: fall back to the project name
  }
}

function pickScheme(schemes: string[], stem: string): string | null {
  return schemes.find((s) => s === stem) ?? schemes.find((s) => s.toLowerCase() === stem.toLowerCase()) ?? schemes[0] ?? null;
}

function listSchemes(cwd: string, projectPath: string): Promise<string[]> {
  const flag = projectPath.endsWith('.xcworkspace') ? '-workspace' : '-project';
  return new Promise((resolve) => {
    execFile('xcodebuild', ['-list', '-json', flag, projectPath], { cwd, timeout: 30_000 }, (error, stdout) => {
      if (error) return resolve([]);
      try {
        const parsed = JSON.parse(stdout);
        resolve(parsed.workspace?.schemes ?? parsed.project?.schemes ?? []);
      } catch {
        resolve([]);
      }
    });
  });
}
