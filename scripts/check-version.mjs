#!/usr/bin/env node
// Fails when the places that state the server version disagree.
import { readFileSync } from 'node:fs';

const json = (path) => JSON.parse(readFileSync(path, 'utf-8')).version;
const versions = {
  'package.json': json('package.json'),
  'packages/tomokichi-ios-release-mcp/package.json': json('packages/tomokichi-ios-release-mcp/package.json'),
  '.claude-plugin/plugin.json': json('.claude-plugin/plugin.json'),
  'packages/tomokichi-ios-release-mcp/src/version.ts': readFileSync('packages/tomokichi-ios-release-mcp/src/version.ts', 'utf-8').match(
    /SERVER_VERSION = '([^']+)'/,
  )?.[1],
};

if (new Set(Object.values(versions)).size !== 1) {
  console.error('check-version: these must all be the same version:');
  for (const [file, version] of Object.entries(versions)) console.error(`  ${version}  ${file}`);
  process.exit(1);
}
console.log(`check-version: ${versions['package.json']} everywhere.`);
