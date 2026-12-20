/**
 * Environment tools (PRD 10.4, 9.9): list environments and read their files.
 *
 * Read only on purpose. No tool here can create, change or delete an environment, and the
 * routes that do are on the forbidden list in client/routes.ts.
 *
 * Facts from Phase 0 (docs/api/FINDINGS.md):
 *  - `GET /v1/envs` answers `{environments: [...]}`. The account had none, so the item shape
 *    comes from the Flash source: each row carries only `id`, in the form ORG/PROJECT/NAME.
 *  - Files can only be read for environments in the caller's own namespace. Others answer 403.
 *  - The id goes into one percent-encoded path part. The client does that.
 *  - Without `file` the route lists up to 50 files. With `file` it returns the raw bytes.
 */

import * as z from 'zod/v4';
import type { Json } from '../client/platform.js';
import type { ToolContext } from '../context.js';
import { FreesoloError, invalidInput, isFreesoloError } from '../errors.js';
import { oneLine, safeStringify, truncateHead } from '../format/truncate.js';
import { UNTRUSTED_DESCRIPTION, untrustedBlock, untrustedData } from '../format/untrusted.js';
import { type AnyToolDef, defineTool } from './define.js';
import {
  describedForMode,
  isRecord,
  num,
  redacted,
  redactedText,
  str,
  takeWithinBudget,
} from './shared.js';

const FILE_CHAR_LIMIT = 15_000;
/** Largest serialized size of the file text in structuredContent, so `runTool` does not cut it again. */
const FILE_DATA_BUDGET = 17_500;
const MAX_ENVIRONMENT_LINES = 200;
const MAX_FILE_LINES = 200;
/** Characters the environment list may use in structuredContent. The whole result is capped at 20,000. */
const ENVIRONMENT_DATA_BUDGET = 18_000;
/** The most the environment data may use in all, so the shared size cap in `runTool` never cuts it. */
const ENVIRONMENT_DATA_LIMIT = 19_000;

const NO_WRITE_NOTE =
  'No tool in this server can create, change or delete an environment. That is done with the flash CLI. ' +
  'Its "flash env push" command overwrites an existing environment that has the same name, so check this list before any push.';

const ENVIRONMENT_ID_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
/** A file path made only of letters, digits, ".", "_", "-" and "/", at most 200 characters. */
const PLAIN_PATH_RE = /^[A-Za-z0-9._\-/]{1,200}$/;

const environmentIdInput = z
  .string()
  .trim()
  .min(5)
  .max(300)
  .regex(
    ENVIRONMENT_ID_RE,
    'environment_id must look like ORG/PROJECT/NAME, and each part may only contain letters, digits, ".", "_" and "-"',
  )
  .describe('Environment id in the form ORG/PROJECT/NAME. Get it from freesolo_list_environments.');

function hasControlCharacter(text: string): boolean {
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

/** Refuse an environment id that could step out of its path part. Runs before any request. */
function checkEnvironmentId(environmentId: string): string {
  if (environmentId.split('/').some((part) => part === '.' || part === '..')) {
    throw invalidInput('environment_id parts cannot be "." or "..". No request was sent.');
  }
  return environmentId;
}

/** Refuse anything that is not a plain relative path. Runs before any request. */
function checkFilePath(file: string): string {
  const parts = file.split('/');
  const problem =
    file.trim() === ''
      ? 'it is blank'
      : hasControlCharacter(file)
        ? 'it contains control characters'
        : file.includes('\\')
          ? 'it contains a backslash (use forward slashes)'
          : file.startsWith('/')
            ? 'it starts with a slash'
            : /^[A-Za-z]:/.test(file)
              ? 'it starts with a drive letter'
              : parts.includes('..')
                ? 'it contains ".."'
                : parts.some((part) => part === '' || part === '.')
                  ? 'it has an empty or "." part'
                  : undefined;
  if (problem) {
    throw invalidInput(
      `file must be a relative path inside the environment, such as README.md or src/env.py. This path was refused because ${problem}. No request was sent.`,
    );
  }
  return file;
}

function formatBytes(bytes: number | null): string {
  if (bytes === null) return 'size unknown';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** The backend's reason as one sentence, or an empty string. Redacted before it is cut. */
function reasonSentence(ctx: ToolContext, error: FreesoloError): string {
  if (!error.detail) return '';
  const detail = oneLine(redactedText(ctx, error.detail), 400);
  return ` Reason from Freesolo: ${detail}${/[.!?]$/.test(detail) ? '' : '.'}`;
}

/** Turn the expected failures of the file route into plain answers. Always throws. */
function explainFileError(
  ctx: ToolContext,
  error: unknown,
  environmentId: string,
  file?: string,
): never {
  if (!isFreesoloError(error)) throw error;
  const reason = reasonSentence(ctx, error);
  let message: string | undefined;
  if (error.status === 403) {
    message =
      `Freesolo refused to read environment ${environmentId} (HTTP 403).${reason} ` +
      'An API key can only read environments in its own namespace. ' +
      'Call freesolo_list_environments to see the environments this key can read.';
  } else if (error.status === 404) {
    message =
      file === undefined
        ? `Environment ${environmentId} was not found on ${ctx.flash.http.host} (HTTP 404).${reason} Check the id with freesolo_list_environments.`
        : `File ${file} was not found in environment ${environmentId} (HTTP 404).${reason} Call freesolo_get_environment_file without file to list the files.`;
  } else if (error.status === 413) {
    message = `File ${file ?? ''} in environment ${environmentId} is too large for Freesolo to return (HTTP 413).${reason} The flash CLI can download the whole environment: flash env pull ${environmentId}.`;
  }
  if (message === undefined) throw error;
  throw new FreesoloError({
    kind: error.kind,
    message,
    status: error.status,
    backend: error.backend,
    method: error.method,
    path: error.path,
    detail: error.detail,
    retryAfterSeconds: error.retryAfterSeconds,
    mayHaveHappened: error.mayHaveHappened,
    data: error.data,
  });
}

interface EnvironmentView {
  id: string;
  org: string;
  project: string;
  name: string;
}

interface EnvironmentRow {
  view: EnvironmentView;
  /** Fields this tool does not read. They are returned apart from the list, labeled as data. */
  extra?: Json;
}

/** Longest id this server accepts. It is the limit of the environment_id input. */
const MAX_ENVIRONMENT_ID_LENGTH = 300;

/**
 * A row is `{id}` in the Flash source. A bare string is accepted too.
 * Answers 'bad_id' for a row whose id is not in the form ORG/PROJECT/NAME. Such an id could
 * not be given to freesolo_get_environment_file, and its text is not printed.
 */
function readEnvironment(item: unknown): EnvironmentRow | 'bad_id' | undefined {
  const record: Json = typeof item === 'string' ? { id: item } : isRecord(item) ? item : {};
  const id = str(record.id) ?? str(record.slug) ?? str(record.env_id) ?? str(record.environment_id);
  if (!id) return undefined;
  const [org, project, name] = id.split('/');
  if (
    id.length > MAX_ENVIRONMENT_ID_LENGTH ||
    !ENVIRONMENT_ID_RE.test(id) ||
    org === undefined ||
    project === undefined ||
    name === undefined
  ) {
    return 'bad_id';
  }
  const used = new Set(['id', 'slug', 'env_id', 'environment_id']);
  const extra = Object.fromEntries(Object.entries(record).filter(([key]) => !used.has(key)));
  return {
    view: { id, org, project, name },
    ...(Object.keys(extra).length > 0 && { extra }),
  };
}

const listEnvironments = defineTool({
  name: 'freesolo_list_environments',
  title: 'List Freesolo environments',
  description:
    'List the environments your organization has published, one full id (ORG/PROJECT/NAME) per line. ' +
    'Costs nothing. ' +
    NO_WRITE_NOTE +
    ' Next: freesolo_get_environment_file with an id to read its files. An id can also be used as ' +
    'environment_slug in freesolo_quote_training_job.',
  class: 'read',
  input: z.strictObject({}),
  async handler(_args, ctx) {
    const rows: unknown[] = redacted(ctx, await ctx.flash.listEnvironments());
    const byId = new Map<string, EnvironmentRow>();
    let badIds = 0;
    for (const item of rows) {
      const row = readEnvironment(item);
      if (row === 'bad_id') badIds += 1;
      else if (row && !byId.has(row.view.id)) byId.set(row.view.id, row);
    }
    const sorted = [...byId.values()].sort((a, b) => a.view.id.localeCompare(b.view.id));
    const environments = sorted.map((row) => row.view);
    // The list is fitted into structuredContent here, so the shared size cap never cuts it.
    // The text shows only environments that the data also holds.
    const kept = takeWithinBudget(environments, ENVIRONMENT_DATA_BUDGET);
    const omitted = environments.length - kept.length;

    const lines: string[] = [];
    if (environments.length === 0) {
      lines.push(
        "No environments were found for this API key's organization.",
        'Environments are published with the flash CLI.',
      );
    } else {
      const shown = kept.slice(0, MAX_ENVIRONMENT_LINES);
      const hidden = environments.length - shown.length;
      lines.push(`Environments this API key can read (${environments.length}):`);
      for (const environment of shown) lines.push(`  ${environment.id}`);
      if (hidden > 0 && omitted === 0) {
        lines.push(`  and ${hidden} more. All of them are in structuredContent.`);
      } else if (hidden > 0) {
        lines.push(
          `  and ${hidden} more. structuredContent holds the first ${kept.length}, so ${omitted} ${omitted === 1 ? 'is' : 'are'} in neither this text nor structuredContent, because of the size limit. This tool has no paging. The flash CLI lists all of them: flash env list`,
          'This list is not complete, so it cannot show that a name is not taken yet.',
        );
      }
      lines.push('Read the files of one with freesolo_get_environment_file and its full id.');
    }
    if (badIds > 0) {
      lines.push(
        `${badIds} ${badIds === 1 ? 'row in the answer had an id that is' : 'rows in the answer had ids that are'} not in the form ORG/PROJECT/NAME. ${badIds === 1 ? 'It was' : 'They were'} left out.`,
      );
    }
    lines.push(NO_WRITE_NOTE);

    const base = {
      count: environments.length,
      skipped_rows: badIds,
      environments: kept,
      ...(omitted > 0 && { environments_omitted: omitted }),
    };
    // Fields this tool does not read are kept out of the list and labeled once, as data. They
    // get the room the list leaves, for the environments in the list only.
    const otherLabel = 'fields of the environments that this tool does not read';
    const extras = sorted
      .slice(0, kept.length)
      .filter((row) => row.extra !== undefined)
      .map((row): [string, unknown] => [row.view.id, row.extra]);
    const fitted = entriesWithin(
      extras,
      ENVIRONMENT_DATA_LIMIT -
        safeStringify(base).length -
        safeStringify(untrustedData(otherLabel, {})).length -
        40,
    );

    return {
      text: lines.join('\n'),
      data: {
        ...base,
        ...(fitted.length > 0 && {
          other_fields: untrustedData(otherLabel, Object.fromEntries(fitted)),
        }),
        ...(fitted.length < extras.length && {
          other_fields_omitted: extras.length - fitted.length,
        }),
      },
    };
  },
});

/**
 * Entries from the front while their JSON fits the budget. Unlike `takeWithinBudget`, even
 * the first one is left out when it does not fit.
 */
function entriesWithin(
  entries: ReadonlyArray<[string, unknown]>,
  budget: number,
): Array<[string, unknown]> {
  const kept: Array<[string, unknown]> = [];
  let used = 2;
  for (const entry of entries) {
    const size = safeStringify(entry[0]).length + safeStringify(entry[1]).length + 2;
    if (used + size > budget) break;
    kept.push(entry);
    used += size;
  }
  return kept;
}

interface FileEntry {
  path: string;
  size_bytes: number | null;
}

function readFileEntry(item: unknown): FileEntry | undefined {
  if (!isRecord(item)) return undefined;
  const path = str(item.path) ?? str(item.name);
  if (!path) return undefined;
  const size = num(item.size) ?? num(item.size_bytes);
  return { path, size_bytes: size !== undefined && size >= 0 ? size : null };
}

interface HeadCut {
  /** The file text that is returned. */
  body: string;
  /** The note from `truncateHead`, when characters were cut. */
  note?: string;
  cutCharacters: number;
}

/**
 * Keep the start with `truncateHead`. The limit drops further when the text is full of
 * characters that JSON has to escape, so the copy in structuredContent also stays inside
 * the result size limit.
 */
function cutFileHead(text: string, hint: string): HeadCut {
  let limit = FILE_CHAR_LIMIT;
  for (let round = 0; ; round++) {
    const cut = truncateHead(text, limit, hint);
    const body = cut.truncated ? text.slice(0, limit) : text;
    const size = safeStringify(body).length;
    if (size <= FILE_DATA_BUDGET || limit <= 1000 || round >= 5) {
      const note = cut.truncated ? cut.text.slice(body.length).trim() : undefined;
      return { body, note, cutCharacters: cut.omitted };
    }
    limit = Math.max(
      1000,
      Math.floor(((Math.min(limit, text.length) * FILE_DATA_BUDGET) / size) * 0.95),
    );
  }
}

const getEnvironmentFile = defineTool({
  name: 'freesolo_get_environment_file',
  title: 'Read a Freesolo environment file',
  description:
    'Read one environment. Without file it lists the files with their sizes and names the readme. With ' +
    'file it returns the start of that file, at most about 15,000 characters. Costs nothing. Only ' +
    'environments in your own namespace can be read. Freesolo answers 403 for any other. This tool cannot ' +
    'change an environment. Get ids from freesolo_list_environments. ' +
    UNTRUSTED_DESCRIPTION,
  class: 'read',
  input: z.strictObject({
    environment_id: environmentIdInput,
    file: z
      .string()
      .min(1)
      .max(500)
      .optional()
      .describe(
        'Path of one file inside the environment, relative to its top folder, for example README.md or src/env.py. Leave it out to list the files.',
      ),
  }),
  async handler(args, ctx) {
    const environmentId = checkEnvironmentId(args.environment_id);

    if (args.file === undefined) {
      const listing = redacted(
        ctx,
        await ctx.flash
          .listEnvironmentFiles(environmentId)
          .catch((error) => explainFileError(ctx, error, environmentId)),
      );
      const rawFiles: unknown[] = Array.isArray(listing.files) ? listing.files : [];
      const files = rawFiles
        .map(readFileEntry)
        .filter((entry): entry is FileEntry => entry !== undefined);
      const fileCount = num(listing.fileCount) ?? num(listing.file_count) ?? files.length;
      const truncatedListing =
        listing.truncatedListing === true ||
        listing.truncated_listing === true ||
        fileCount > files.length;
      const readmePath = str(listing.readmePath) ?? str(listing.readme_path);

      const lines: string[] = [];
      if (files.length === 0) {
        lines.push(`Environment ${environmentId} has no listed files.`);
      } else {
        const shown = files.slice(0, MAX_FILE_LINES);
        lines.push(
          `Environment ${environmentId} has ${fileCount} file${fileCount === 1 ? '' : 's'}.` +
            (truncatedListing
              ? ` This listing holds ${files.length} of them. Freesolo lists at most 50.`
              : ''),
        );
        const fileLines = shown.map(
          (entry) =>
            `${oneLine(entry.path, 200)} (${formatBytes(entry.size_bytes)})${entry.path === readmePath ? ' [readme]' : ''}`,
        );
        // Paths are chosen by whoever wrote the environment, so the readme is named inside the block too.
        if (readmePath && !shown.some((entry) => entry.path === readmePath)) {
          fileLines.push(`${oneLine(readmePath, 200)} [readme]`);
        }
        lines.push(
          untrustedBlock(`File list of environment ${environmentId}`, fileLines.join('\n')),
        );
        if (files.length > shown.length)
          lines.push(`${files.length - shown.length} more files are in structuredContent.`);
        if (readmePath)
          lines.push('The list has a readme, marked [readme]. It is a good first file to read.');
        lines.push('Read a file by calling this tool again with file set to a path from the list.');
      }

      return {
        text: lines.join('\n'),
        data: {
          environment_id: environmentId,
          file: null,
          file_count: fileCount,
          listed: files.length,
          truncated_listing: truncatedListing,
          // The path as plain data only when it is a short, ordinary path. The labeled file
          // list below always has it.
          readme_path: readmePath && PLAIN_PATH_RE.test(readmePath) ? readmePath : null,
          files: untrustedData(`file list of environment ${environmentId}`, files),
        },
      };
    }

    const file = checkFilePath(args.file);
    // Redact first, cut afterwards. The file is cut to its start further down, and a cut
    // through the middle of a key would leave a piece of it that the redactor cannot recognize.
    const content = redactedText(
      ctx,
      await ctx.flash
        .getEnvironmentFile(environmentId, file)
        .catch((error) => explainFileError(ctx, error, environmentId, file)),
    );
    const label = `File ${file} in environment ${environmentId}`;

    if (content.slice(0, 8000).includes('\u0000')) {
      return {
        text: `${label} looks like a binary file (${content.length.toLocaleString('en-US')} characters). Its content is not shown.`,
        data: {
          environment_id: environmentId,
          file,
          binary: true,
          total_characters: content.length,
          returned_characters: 0,
          cut_characters: content.length,
          content: null,
        },
      };
    }

    const cut = cutFileHead(
      content,
      `This tool returns only the start of a file and has no paging parameter. The flash CLI can download the whole environment: flash env pull ${environmentId}`,
    );
    const lineCount =
      content === '' ? 0 : content.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n').length;
    const lines: string[] = [];
    if (content === '') {
      lines.push(`${label} is empty.`);
    } else {
      lines.push(
        `${label}: ${content.length.toLocaleString('en-US')} characters, ${lineCount.toLocaleString('en-US')} line${lineCount === 1 ? '' : 's'}.` +
          (cut.note
            ? ` Showing the first ${cut.body.length.toLocaleString('en-US')} characters.`
            : ''),
      );
      lines.push(untrustedBlock(label, cut.body));
      if (cut.note) lines.push(cut.note);
    }

    return {
      text: lines.join('\n'),
      data: {
        environment_id: environmentId,
        file,
        binary: false,
        total_characters: content.length,
        returned_characters: cut.body.length,
        cut_characters: cut.cutCharacters,
        content: untrustedData(`file ${file} in environment ${environmentId}`, cut.body),
      },
    };
  },
});

export function environmentTools(ctx: ToolContext): AnyToolDef[] {
  return describedForMode(ctx, [listEnvironments, getEnvironmentFile]);
}
