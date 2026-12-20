/**
 * Project tools (PRD 10.1): list projects and create a project.
 *
 * A project has a mode. Only a project in agent mode can run Agent Training jobs.
 * A manual project trains hands-on with the Flash CLI.
 */

import * as z from 'zod/v4';
import type { Json } from '../client/platform.js';
import { DASHBOARD_URL } from '../config.js';
import type { ToolContext } from '../context.js';
import { isFreesoloError, rewriteError } from '../errors.js';
import { formatTime, toIso } from '../format/time.js';
import { oneLine } from '../format/truncate.js';
import { UNTRUSTED_DESCRIPTION, untrustedData } from '../format/untrusted.js';
import { type AnyToolDef, defineTool } from './define.js';
import { describedForMode, fitList, isRecord, redacted, str } from './shared.js';

const noInput = z.strictObject({});

/** Lines of text for a project list. Every project shown is also in the data. */
const TEXT_LIST_LIMIT = 25;
/** Characters the project list may use in structuredContent. The whole result is capped at 20,000. */
const PROJECT_DATA_BUDGET = 18_000;

/** Longest project name Freesolo accepts. A longer one in an answer is cut to this. */
const NAME_LIMIT = 128;
const DESCRIPTION_LIMIT = 2000;

interface ProjectView {
  project_id: string | null;
  name: string | null;
  /** Free text that anyone in the organization can write, so it is labeled as data. */
  description: ReturnType<typeof untrustedData<string>> | null;
  /** "agent", "manual", or null when Freesolo did not say. */
  mode: string | null;
  created_at: string | null;
  /** null when the mode is unknown. */
  can_run_agent_training: boolean | null;
}

function wrapDescription(projectId: string | null, description: string | undefined) {
  if (!description) return null;
  return untrustedData(
    projectId ? `description of project ${projectId}` : 'description of a project',
    description.length > DESCRIPTION_LIMIT
      ? `${description.slice(0, DESCRIPTION_LIMIT)}…`
      : description,
  );
}

/**
 * Read one project. Give it an answer that is already redacted: the description is cut
 * here, and a cut through the middle of a key would leave a piece of it.
 */
function readProject(project: Json, fallbackMode?: string): ProjectView {
  const rawMode = str(project.train_mode) ?? str(project.trainMode) ?? fallbackMode;
  const mode = rawMode ? oneLine(rawMode, 20) : null;
  const rawId = str(project.id) ?? str(project.project_id) ?? str(project.projectId);
  const projectId = rawId ? oneLine(rawId, 80) : null;
  const name = str(project.name);
  return {
    project_id: projectId,
    name: name ? oneLine(name, NAME_LIMIT) : null,
    description: wrapDescription(projectId, str(project.description)),
    mode,
    created_at: toIso(project.created_at ?? project.createdAt) ?? null,
    can_run_agent_training: mode === 'agent' ? true : mode === 'manual' ? false : null,
  };
}

function projectLine(project: ProjectView, nowMs: number): string {
  const name = oneLine(project.name ?? '(unnamed project)', 80);
  const mode = project.mode ?? 'mode not set';
  const created = formatTime(project.created_at, nowMs, 'unknown time');
  return `${name} | ${mode} | created ${created} | project_id ${project.project_id ?? 'unknown'}`;
}

const listProjects = defineTool({
  name: 'freesolo_list_projects',
  title: 'List Freesolo projects',
  description:
    'List the projects of this Freesolo account: name, mode, created time and project_id. ' +
    'Only a project in agent mode can run Agent Training jobs. A manual project trains hands-on with the Flash CLI. ' +
    'Costs nothing. Next: use the project_id of an agent project in freesolo_quote_training_job, ' +
    'or create an agent project with freesolo_create_project. ' +
    UNTRUSTED_DESCRIPTION,
  class: 'read',
  input: noInput,
  async handler(_args, ctx) {
    const now = ctx.now();
    // A list can hold items that are not objects. Skip them instead of failing.
    const projects = redacted(ctx, (await ctx.platform.listProjects()).filter(isRecord)).map(
      (item) => readProject(item),
    );
    const agentCount = projects.filter((project) => project.can_run_agent_training === true).length;
    const readOnly = ctx.config.mode === 'read-only';
    const createHint = readOnly
      ? `Read-only mode is on, so this server cannot create one. Create it in the dashboard at ${DASHBOARD_URL}.`
      : 'Create one with freesolo_create_project.';

    // The list is fitted into structuredContent here, so the shared size cap never cuts it.
    // fitList measures the views as finish() will send them, after the second redaction. The
    // text and the data are both built from the items it returns, so the text shows only
    // projects that the data also holds.
    const kept = fitList(ctx, projects, PROJECT_DATA_BUDGET);
    const omitted = projects.length - kept.length;

    const lines: string[] = [];
    if (projects.length === 0) {
      lines.push(
        `No projects yet. An Agent Training job needs a project in agent mode. ${createHint}`,
      );
    } else {
      const count = `${projects.length} project${projects.length === 1 ? '' : 's'}`;
      lines.push(
        agentCount === 0
          ? `${count}. None can run Agent Training jobs, because none is in agent mode.`
          : `${count}. ${agentCount} can run Agent Training jobs (mode agent).`,
      );
      const shown = kept.slice(0, TEXT_LIST_LIMIT);
      for (const project of shown) lines.push(`  ${projectLine(project, now)}`);
      const hidden = projects.length - shown.length;
      if (hidden > 0) {
        lines.push(
          `  ${hidden} more ${hidden === 1 ? 'project is' : 'projects are'} not shown here.` +
            (omitted === 0
              ? ' The whole list is in structuredContent.projects.'
              : ` structuredContent.projects holds the first ${kept.length}, so ${omitted} ${omitted === 1 ? 'is' : 'are'} in neither this text nor structuredContent, because of the size limit. This tool has no paging. The flash CLI lists all of them: flash projects list`),
        );
      }
      if (projects.some((project) => project.can_run_agent_training === false)) {
        lines.push(
          'A manual project trains hands-on with the Flash CLI and cannot run Agent Training jobs.',
        );
      }
      lines.push(
        agentCount === 0
          ? `To run an Agent Training job you need a project in agent mode. ${createHint}`
          : 'Next: use the project_id of an agent project in freesolo_quote_training_job. That call is free.',
      );
    }

    return {
      text: lines.join('\n'),
      data: {
        count: projects.length,
        agent_project_count: agentCount,
        projects: kept,
        ...(omitted > 0 && { projects_omitted: omitted }),
      },
    };
  },
});

const createProject = defineTool({
  name: 'freesolo_create_project',
  title: 'Create a Freesolo project',
  description:
    'Create a project in this Freesolo account. Costs nothing. Use mode "agent" (the default) for a project that ' +
    'runs Agent Training jobs. Mode "manual" is for hands-on training with the Flash CLI, and such a project ' +
    'cannot run Agent Training jobs. Check freesolo_list_projects first so you do not create a duplicate. ' +
    'Next: freesolo_quote_training_job with the new project_id.',
  class: 'write-free',
  input: z.strictObject({
    name: z
      .string()
      .trim()
      .min(1, 'name must not be empty')
      .max(128, 'name must be at most 128 characters')
      .describe('Project name, 1 to 128 characters.'),
    description: z
      .string()
      .trim()
      .max(2000, 'description must be at most 2000 characters')
      .optional()
      .describe('Optional description, at most 2000 characters.'),
    mode: z
      .enum(['agent', 'manual'])
      .default('agent')
      .describe(
        '"agent" (the default) for Agent Training jobs. "manual" for hands-on training with the Flash CLI.',
      ),
  }),
  async handler(args, ctx) {
    const mode = args.mode === 'manual' ? 'manual' : 'agent';
    const description = args.description?.trim() || undefined;
    let created: Json;
    try {
      // trainMode is always sent, so the result never depends on an API default.
      created = redacted(
        ctx,
        await ctx.platform.createProject({ name: args.name, description, trainMode: mode }),
      );
    } catch (error) {
      if (isFreesoloError(error) && error.mayHaveHappened) {
        throw rewriteError(error, {
          hint: 'Call freesolo_list_projects to see whether the project exists before trying again, so it is not created twice.',
        });
      }
      throw error;
    }

    const project = readProject(created, mode);
    const name = oneLine(project.name ?? args.name, 80);
    const lines: string[] = [];
    if (project.project_id) {
      lines.push(
        `Created project "${name}" in ${project.mode ?? mode} mode. project_id: ${project.project_id}.`,
      );
    } else {
      lines.push(
        `Freesolo accepted the new project "${name}" but did not return its id. Find it with freesolo_list_projects.`,
      );
    }
    if (project.can_run_agent_training === false) {
      lines.push(
        'This is a manual project. It trains hands-on with the Flash CLI and cannot run Agent Training jobs. ' +
          'For Agent Training, create a project with mode "agent".',
      );
    } else {
      lines.push(
        'Next: get a price for a training job in this project with freesolo_quote_training_job. That call is free.',
      );
    }

    return {
      text: lines.join('\n'),
      data: {
        project_id: project.project_id,
        name: project.name ?? args.name,
        description: project.description ?? wrapDescription(project.project_id, description),
        mode: project.mode ?? mode,
        created_at: project.created_at,
        can_run_agent_training: project.can_run_agent_training,
      },
    };
  },
});

export function projectTools(ctx: ToolContext): AnyToolDef[] {
  return describedForMode(ctx, [listProjects, createProject]);
}
