import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { parseOwnerRepo, readAppVersion, summarizeChecks, GitClient } from '@app-dev/git-core';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../src/server.js';
import { smallWorkflows } from '../src/workflows/small.js';
import { defaultConfig } from '../src/core/config.js';
import { commitAll, createTestRepo, ctxFor, git } from './helpers.js';
import yaml from 'js-yaml';

async function connect(dir: string): Promise<Client> {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer(() => ctxFor(dir)).connect(a);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(b);
  return client;
}

test('server: exposes the ten tools, with read-only ones marked as such', async () => {
  const client = await connect(createTestRepo());
  const { tools } = await client.listTools();
  assert.equal(tools.length, 10);
  assert.deepEqual(
    tools.filter((t) => t.annotations?.readOnlyHint).map((t) => t.name),
    ['get_app_status', 'doctor'],
  );
  assert.match(client.getInstructions() ?? '', /get_app_status first/);
});

test('server: a refusal is an MCP error, not a success with sad text', async () => {
  const client = await connect(createTestRepo());
  assert.equal((await client.callTool({ name: 'sync_release', arguments: {} })).isError, true);
  assert.equal((await client.callTool({ name: 'get_app_status', arguments: {} })).isError, false);
});

test('server: parallel calls are serialized', async () => {
  const dir = createTestRepo({ strategy: 'small', withProject: true });
  const client = await connect(dir);
  const call = () => client.callTool({ name: 'setup_repository', arguments: { configure_branch_protection: false } });
  const results = await Promise.all([call(), call(), call()]);
  const created = results.filter((r) => /branch created from/.test(JSON.stringify(r.content)));
  assert.deepEqual(results.map((r) => r.isError), [false, false, false]);
  assert.equal(created.length, 1);
});

test('server: works from a subdirectory and from a branch without the config file', async () => {
  const dir = createTestRepo({ withProject: true });
  git(dir, 'branch', 'feature/old');
  writeFileSync(join(dir, '.app-dev-mcp.json'), JSON.stringify(defaultConfig('small')));
  commitAll(dir, 'chore: register');
  git(dir, 'checkout', '-q', 'feature/old');

  const ctx = await ctxFor(join(dir, 'App.xcodeproj'));
  assert.ok(ctx.managed);
  assert.equal(ctx.configSource, 'production-branch');
});

test('git-core: owner and repo are read from every common remote form', () => {
  for (const url of [
    'https://github.com/me/my.app.git',
    'https://x-access-token:abc@github.com/me/my.app',
    'git@github.com:me/my.app.git',
    'ssh://git@github.com/me/my.app.git',
  ]) {
    assert.deepEqual(parseOwnerRepo(url), { owner: 'me', repo: 'my.app' }, url);
  }
  assert.equal(parseOwnerRepo('https://notgithub.com/me/app.git'), null);
  assert.equal(parseOwnerRepo('https://gitlab.com/github.com/app.git'), null);
});

test('git-core: any failure or pending check outweighs the successes', () => {
  assert.equal(summarizeChecks([]).state, 'none');
  assert.equal(summarizeChecks([{ name: 'a', state: 'success' }, { name: 'b', state: 'pending' }]).state, 'pending');
  assert.equal(summarizeChecks([{ name: 'a', state: 'failure' }, { name: 'b', state: 'pending' }]).state, 'failure');
});

test('git-core: the app version is found in Xcode, XcodeGen and Tuist projects', async () => {
  for (const [file, content] of [
    ['project.yml', 'settings:\n  MARKETING_VERSION: "1.4"\n  CURRENT_PROJECT_VERSION: 7\n'],
    ['Project.swift', 'settings: ["MARKETING_VERSION": "1.4", "CURRENT_PROJECT_VERSION": .string("7")]\n'],
    ['Config.xcconfig', 'MARKETING_VERSION = 1.4\nCURRENT_PROJECT_VERSION = 7\n'],
  ]) {
    const dir = createTestRepo();
    writeFileSync(join(dir, file), content);
    commitAll(dir, 'chore: project');
    assert.deepEqual(await readAppVersion(new GitClient(dir), 'HEAD'), { versions: ['1.4'], builds: ['7'] }, file);
  }
});

test('workflows: names with spaces survive the shell, and the result is valid YAML', () => {
  const config = defaultConfig('small');
  const files = smallWorkflows({ projectType: 'xcodeproj', projectPath: "My App.xcodeproj", scheme: "Tom's App", generator: null }, config);
  for (const file of files) {
    const doc = yaml.load(file.content) as any;
    assert.deepEqual(doc.permissions, { contents: 'read' });
    const run = (Object.values(doc.jobs)[0] as any).steps.find((s: any) => s.name === 'Build').run;
    assert.match(run, /-project 'My App\.xcodeproj'/);
    assert.match(run, /-scheme 'Tom'\\''s App'/);
  }
});
