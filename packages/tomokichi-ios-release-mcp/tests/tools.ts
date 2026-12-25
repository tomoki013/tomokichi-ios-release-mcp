// The tools as most tests want them: just the text a client would read.
// Tests about success vs. refusal use the originals and look at `ok`.
import type { ProjectContext } from '../src/core/context.js';
import type { ToolResult } from '../src/core/result.js';
import * as pr from '../src/tools/createReleasePr.js';
import * as doc from '../src/tools/doctor.js';
import * as fh from '../src/tools/finishHotfix.js';
import * as fr from '../src/tools/finishRelease.js';
import * as status from '../src/tools/getAppStatus.js';
import * as migrate from '../src/tools/migrateStrategy.js';
import * as prepare from '../src/tools/prepareRelease.js';
import * as setup from '../src/tools/setupRepository.js';
import * as sh from '../src/tools/startHotfix.js';
import * as sync from '../src/tools/syncRelease.js';

const text =
  <A extends unknown[]>(tool: (ctx: ProjectContext, ...args: A) => Promise<ToolResult>) =>
  async (ctx: ProjectContext, ...args: A): Promise<string> =>
    (await tool(ctx, ...args)).text;

export const createReleasePr = text(pr.createReleasePr);
export const doctor = text(doc.doctor);
export const finishHotfix = text(fh.finishHotfix);
export const finishRelease = text(fr.finishRelease);
export const getAppStatus = text(status.getAppStatus);
export const migrateStrategy = text(migrate.migrateStrategy);
export const prepareRelease = text(prepare.prepareRelease);
export const setupRepository = text(setup.setupRepository);
export const startHotfix = text(sh.startHotfix);
export const syncRelease = text(sync.syncRelease);
