#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { buildContext } from './core/context.js';
import { createServer } from './server.js';

const projectDir = process.env.APP_DEV_PROJECT_DIR || process.cwd();
await createServer(() => buildContext(projectDir)).connect(new StdioServerTransport());
