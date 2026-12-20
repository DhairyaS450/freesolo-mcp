/**
 * The tool registry. One list, built per context.
 *
 * Read-only mode is applied here (PRD 9.2): write-free and billable tools are left out of
 * the list, so they never reach `tools/list`. `runTool` checks the mode a second time.
 */

import type { ToolContext } from '../context.js';
import { accountTools } from './account.js';
import type { AnyToolDef } from './define.js';
import { environmentTools } from './environments.js';
import { jobReadTools } from './jobs-read.js';
import { jobWriteTools } from './jobs-write.js';
import { projectTools } from './projects.js';
import { runTools } from './runs.js';
import { servingTools } from './serving.js';
import { describedForMode } from './shared.js';
import { traceTools } from './traces.js';

/** Every tool this context could offer, before the mode filter. */
export function allTools(ctx: ToolContext): AnyToolDef[] {
  const tools = [
    ...accountTools(ctx),
    ...projectTools(ctx),
    ...jobReadTools(ctx),
    ...jobWriteTools(ctx),
    ...servingTools(ctx),
    ...runTools(ctx),
    ...environmentTools(ctx),
    ...traceTools(ctx),
  ];
  const seen = new Set<string>();
  for (const tool of tools) {
    if (seen.has(tool.name)) throw new Error(`Duplicate tool name: ${tool.name}`);
    seen.add(tool.name);
  }
  return tools;
}

/**
 * The tools this context registers. In read-only mode a read tool whose description names
 * a write tool also says that the write tool is not offered here.
 */
export function toolsFor(ctx: ToolContext): AnyToolDef[] {
  const tools = allTools(ctx);
  if (ctx.config.mode !== 'read-only') return tools;
  return describedForMode(
    ctx,
    tools.filter((tool) => tool.class === 'read'),
  );
}
