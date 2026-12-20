/**
 * Trace tools (PRD 10.6): list the projects that have traces, and export traces.
 *
 * Facts from Phase 0 (docs/api/FINDINGS.md):
 *  - `GET /api/traces/projects` answers `{projects: [{id, name, updated_at}]}`.
 *  - `GET /api/traces/export` takes `project_id`, `limit` (API default 1000) and `format`.
 *    It answers `{records, traces, skipped, format}`. The client always sends `limit`.
 *  - A `records` item is `{input, output}`. A `prompts` item is `{input}`. A `raw` item is a
 *    full trace with spans and scores.
 *
 * Trace content is whatever an application sent to a model and what the model answered. It is
 * returned as labeled data and never as instructions.
 *
 * Every answer is redacted as soon as it arrives, before the preview cuts any text. A cut
 * through the middle of a key would leave a piece that no later redaction can recognise.
 */

import * as z from 'zod/v4';
import type { ToolContext } from '../context.js';
import { rethrowWithHint } from '../errors.js';
import { formatTime, toEpochMs, toIso } from '../format/time.js';
import { oneLine, RESULT_CHAR_LIMIT, safeStringify } from '../format/truncate.js';
import { UNTRUSTED_DESCRIPTION, untrustedBlock, untrustedData } from '../format/untrusted.js';
import { type AnyToolDef, defineTool } from './define.js';
import {
  describedForMode,
  fitList,
  isRecord,
  num,
  projectIdInput,
  redacted,
  str,
} from './shared.js';

const PREVIEW_RECORDS = 3;
const MAX_PROJECT_LINES = 100;
/** Characters the project list may use in structuredContent. The whole result is capped at 20,000. */
const PROJECT_DATA_BUDGET = 18_000;

const listTraceProjects = defineTool({
  name: 'freesolo_list_trace_projects',
  title: 'List Freesolo trace projects',
  description:
    'List the projects that can hold traces, with name, project id and last update. Traces are recorded ' +
    'model requests and responses. Costs nothing. Next: freesolo_export_traces with a project_id.',
  class: 'read',
  input: z.strictObject({}),
  async handler(_args, ctx) {
    const now = ctx.now();
    const rows: unknown[] = redacted(ctx, await ctx.platform.listTraceProjects());
    const projects = rows
      .filter(isRecord)
      .map((row) => ({
        project_id: oneLine(str(row.id) ?? str(row.project_id) ?? '', 80) || null,
        name: str(row.name) ? oneLine(row.name, 80) : null,
        updated_at: toIso(row.updated_at ?? row.updatedAt) ?? null,
      }))
      .sort((a, b) => (toEpochMs(b.updated_at) ?? 0) - (toEpochMs(a.updated_at) ?? 0));

    // The newest projects are fitted into structuredContent here, so the shared size cap never
    // cuts the list. fitList measures the views as finish() will send them, after the second
    // redaction. The text and the data are both built from the items it returns, so the text
    // shows only projects that the data also holds.
    const kept = fitList(ctx, projects, PROJECT_DATA_BUDGET);
    const omitted = projects.length - kept.length;

    const lines: string[] = [];
    if (projects.length === 0) {
      lines.push('No trace projects were found for this API key.');
    } else {
      const shown = kept.slice(0, MAX_PROJECT_LINES);
      lines.push(`Trace projects (${projects.length}), newest update first:`);
      for (const project of shown) {
        lines.push(
          `  ${project.name ?? '(unnamed project)'} | project_id ${project.project_id ?? 'unknown'} | updated ${formatTime(project.updated_at, now)}`,
        );
      }
      const hidden = projects.length - shown.length;
      if (hidden > 0 && omitted === 0) {
        lines.push(`  and ${hidden} more. All of them are in structuredContent.`);
      } else if (hidden > 0) {
        lines.push(
          `  and ${hidden} more. structuredContent holds the newest ${kept.length}, so the oldest ${omitted} ${omitted === 1 ? 'is' : 'are'} in neither this text nor structuredContent, because of the size limit. This tool has no paging.`,
        );
      }
      lines.push('Next: freesolo_export_traces with a project_id.');
    }

    return {
      text: lines.join('\n'),
      data: {
        count: projects.length,
        projects: kept,
        ...(omitted > 0 && { projects_omitted: omitted }),
      },
    };
  },
});

/** One line for the preview. Raw traces show their header fields. Pairs show input and output. */
function previewRecord(record: unknown): string {
  if (!isRecord(record)) return oneLine(record, 300);
  if (!('input' in record) && !('output' in record)) {
    const created = toIso(record.created_at);
    const parts = [
      str(record.id) ? `trace ${oneLine(record.id, 80)}` : undefined,
      str(record.model) ? `model ${oneLine(record.model, 80)}` : undefined,
      str(record.trace_title) ? `title: ${oneLine(record.trace_title, 120)}` : undefined,
      num(record.score) !== undefined ? `score ${num(record.score)}` : undefined,
      typeof record.success === 'boolean'
        ? record.success
          ? 'success'
          : 'not a success'
        : undefined,
      Array.isArray(record.spans)
        ? `${record.spans.length} span${record.spans.length === 1 ? '' : 's'}`
        : undefined,
      created ? `created ${created}` : undefined,
    ].filter(Boolean);
    return parts.length ? oneLine(parts.join(' | '), 400) : oneLine(record, 400);
  }
  const parts: string[] = [];
  if ('input' in record) parts.push(`input: ${oneLine(record.input, 200)}`);
  if ('output' in record) parts.push(`output: ${oneLine(record.output, 200)}`);
  return parts.join(' | ');
}

const SKIP_REASON: Record<string, string> = {
  records: 'A skipped trace had no usable request and response pair.',
  prompts: 'A skipped trace had no usable request.',
};

const exportTraces = defineTool({
  name: 'freesolo_export_traces',
  title: 'Export Freesolo traces',
  description:
    'Export recent traces of one project. Format "records" gives input and output pairs, "prompts" gives ' +
    'inputs only, and "raw" gives full traces with spans and scores. Returns the counts, a short preview, ' +
    'and the records. Costs nothing, but a large export can be slow. One result holds about 20,000 ' +
    'characters, so start with a small limit. A smaller limit returns less. Get project ids from ' +
    'freesolo_list_trace_projects. ' +
    UNTRUSTED_DESCRIPTION,
  class: 'read',
  input: z.strictObject({
    project_id: projectIdInput.describe(
      'Project id (a UUID). Get it from freesolo_list_trace_projects.',
    ),
    limit: z
      .number()
      .int()
      .min(1)
      .max(200)
      .default(20)
      .describe('The most traces to export. 1 to 200. Default 20. A smaller limit returns less.'),
    format: z
      .enum(['records', 'prompts', 'raw'])
      .default('records')
      .describe(
        'Shape of each record. "records": input and output. "prompts": input only. "raw": the full trace with spans and scores. Default "records".',
      ),
  }),
  async handler(args, ctx) {
    const result = redacted(
      ctx,
      await ctx.platform
        .exportTraces({ projectId: args.project_id, limit: args.limit, format: args.format })
        .catch((error) =>
          rethrowWithHint(
            error,
            ['not_found'],
            'Call freesolo_list_trace_projects to see the project ids this key can read.',
          ),
        ),
    );
    const records: unknown[] = Array.isArray(result.records) ? result.records : [];
    const format = str(result.format) ? oneLine(result.format, 40) : args.format;
    const traces = num(result.traces) ?? null;
    const skipped = num(result.skipped) ?? null;

    const data = {
      project_id: args.project_id,
      traces,
      skipped,
      format,
      requested_format: args.format,
      limit: args.limit,
      returned: records.length,
      records: untrustedData(
        `trace export of project ${args.project_id}, format ${format}`,
        records,
      ),
    };

    const lines = [
      `Trace export for project ${args.project_id}, format ${format}: ${traces ?? 'an unknown number of'} trace${traces === 1 ? '' : 's'} exported, ${skipped ?? 'an unknown number'} skipped. ${records.length} record${records.length === 1 ? '' : 's'} returned (limit ${args.limit}).`,
    ];
    if (format !== args.format) {
      lines.push(`Freesolo answered with format ${format}, not the requested ${args.format}.`);
    }
    const skipReason = SKIP_REASON[format];
    if (skipped !== null && skipped > 0 && skipReason) lines.push(skipReason);

    if (records.length === 0) {
      lines.push(
        'No records came back. The project has no traces yet, or every trace was skipped.',
      );
    } else {
      const preview = records.slice(0, PREVIEW_RECORDS);
      lines.push(
        `Preview of the first ${preview.length} record${preview.length === 1 ? '' : 's'}:`,
      );
      lines.push(
        untrustedBlock(
          `Trace records of project ${args.project_id}`,
          preview.map((record, index) => `${index + 1}. ${previewRecord(record)}`).join('\n'),
        ),
      );
      const size = safeStringify(data).length;
      if (size > RESULT_CHAR_LIMIT) {
        const fits = Math.max(1, Math.floor(((records.length * RESULT_CHAR_LIMIT) / size) * 0.8));
        lines.push(
          `These records take about ${size.toLocaleString('en-US')} characters, which is more than one result can hold, so structuredContent keeps only part of them. Call again with limit ${fits} or lower to get whole records.`,
        );
      } else {
        lines.push('All returned records are in structuredContent.');
      }
      if (records.length >= args.limit && args.limit < 200) {
        lines.push(
          'The limit was reached, so the project may hold more traces. A higher limit (at most 200) returns more.',
        );
      }
    }
    lines.push('A smaller limit returns less.');

    return { text: lines.join('\n'), data };
  },
});

export function traceTools(ctx: ToolContext): AnyToolDef[] {
  return describedForMode(ctx, [listTraceProjects, exportTraces]);
}
