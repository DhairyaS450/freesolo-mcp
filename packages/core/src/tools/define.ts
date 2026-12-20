/**
 * Tool definition and the one wrapper every tool call passes through.
 *
 * A tool handler returns `{ text, data }` or throws. The wrapper does the rest:
 * rate limit, missing-key message, read-only check, error mapping (PRD 11), removal of
 * hidden tag characters (PRD 9.7), redaction (PRD 9.6), a depth limit for the data, size cap
 * (PRD 11) and one log line. Handlers never build MCP results themselves, so none of these
 * steps can be skipped by a single tool.
 */

import type { ToolAnnotations } from '@modelcontextprotocol/server';
import type * as z from 'zod/v4';
import type { ToolContext } from '../context.js';
import { guardrailRefusal, isFreesoloError, NO_KEY_MESSAGE, toErrorPayload } from '../errors.js';
import {
  RESULT_CHAR_LIMIT,
  safeStringify,
  shrinkToBudget,
  truncateHead,
} from '../format/truncate.js';
import { removeTagCharacters, UNTRUSTED_BLOCK_END, unclosedBlocks } from '../format/untrusted.js';
import { redact, redactDeep } from '../redact.js';
import { readOnlyNote, writeToolsNamedIn } from './shared.js';

/** PRD 9.1. */
export type ToolClass = 'read' | 'write-free' | 'billable';

export interface ToolOutput {
  /** Short human-readable text. Status tools stay under about 1,500 characters. */
  text: string;
  /** Full data for `structuredContent`. Ids are always included so calls can be chained. */
  data: Record<string, unknown>;
}

export interface ToolDef<Schema extends z.ZodObject = z.ZodObject> {
  /** Always starts with `freesolo_`. */
  name: string;
  title: string;
  description: string;
  class: ToolClass;
  /** Stop, cancel and undeploy. Sets `destructiveHint`. */
  destructive?: boolean;
  /** Defaults to true for reads and false for everything else. */
  idempotent?: boolean;
  input: Schema;
  handler: (args: z.infer<Schema>, ctx: ToolContext, call: ToolCall) => Promise<ToolOutput>;
}

/** What the transport knows about one tool call. */
export interface ToolCall {
  /** Aborted when the client cancelled the call or the HTTP request behind it went away. */
  signal?: AbortSignal;
}

/** The closing sentence of a cancel refusal when the caller does not give its own. */
export const CANCEL_NEXT = 'Call the tool again to go on.';

/**
 * Refuse to go on when the client has cancelled the call. Use it directly before a request
 * that can cost money or change something, never after it was sent. `nothing` finishes the
 * sentence "... so <nothing>", for example "the start request was not sent". `next` is the
 * closing sentence, for when calling the tool again would not work as it is.
 */
export function refuseIfCancelled(call: ToolCall, nothing: string, next = CANCEL_NEXT): void {
  if (!call.signal?.aborted) return;
  throw guardrailRefusal(
    `The client cancelled this call, so ${nothing}. Nothing was charged. ${next}`,
    {
      refusal: 'cancelled',
    },
  );
}

/** Identity function that checks a definition and keeps the argument types of its handler. */
export function defineTool<Schema extends z.ZodObject>(def: ToolDef<Schema>): ToolDef<Schema> {
  if (!/^freesolo_[a-z0-9_]+$/.test(def.name)) {
    throw new Error(
      `Tool name "${def.name}" must start with freesolo_ and use lower case, digits and underscores.`,
    );
  }
  return def;
}

// biome-ignore lint/suspicious/noExplicitAny: a list of tools with different argument types
export type AnyToolDef = ToolDef<any>;

export function annotationsFor(
  def: Pick<ToolDef, 'class' | 'destructive' | 'idempotent' | 'title'>,
): ToolAnnotations {
  const readOnly = def.class === 'read';
  return {
    title: def.title,
    readOnlyHint: readOnly,
    destructiveHint: def.destructive === true,
    idempotentHint: def.idempotent ?? readOnly,
    openWorldHint: true,
  };
}

/** The MCP result shape this server returns for every call. */
export interface ToolCallResult {
  [key: string]: unknown;
  content: Array<{ type: 'text'; text: string }>;
  structuredContent: Record<string, unknown>;
  isError?: boolean;
}

/** Room kept free in structuredContent for `truncated` and `truncation_note`. */
const NOTE_RESERVE = 700;
const NOTE_MAX = 600;

function truncateNote(open: string): string {
  return open.length + 1 <= NOTE_MAX ? `${open}]` : `${open.slice(0, NOTE_MAX - 3)}…]`;
}

const CUT_HINT = 'The rest is in structuredContent.';

/**
 * Cut the text to the limit. When the cut falls inside an untrusted block, the block is
 * closed again before the note about the cut, inside the same limit. Otherwise the note, and
 * everything a reader takes for server text after it, would sit inside the open block.
 */
function capText(text: string, limit: number): string {
  if (text.length <= limit) return text;
  if (unclosedBlocks(text.slice(0, limit)) === 0) return truncateHead(text, limit, CUT_HINT).text;
  const closing = `\n${UNTRUSTED_BLOCK_END}`;
  const room = Math.max(0, limit - closing.length);
  const cut = truncateHead(text, room, CUT_HINT).text;
  const kept = cut.slice(0, room);
  return `${kept}${closing.repeat(unclosedBlocks(kept))}${cut.slice(room)}`;
}

/**
 * Deepest nesting of arrays and objects in structuredContent. Anything deeper is replaced with
 * a short note (`TOO_DEEP` in redact.ts), so the size cap and the JSON writer after it cannot
 * run out of stack. The HTTP client refuses answers nested more than 100 levels, so only data
 * that a tool builds itself can reach this limit.
 */
export const MAX_RESULT_DEPTH = 128;

/**
 * The one place every result passes, errors included. Tag characters are removed first, from
 * the text and from every string and key of the data. Then secrets are redacted, so a key
 * with tag characters inside it is whole when the rules look for it. Removing them never
 * makes text longer, and both steps come before the size cap, so the cap measures the final
 * text and still closes a block it cuts.
 */
function finish(
  ctx: ToolContext,
  text: string,
  data: Record<string, unknown>,
  isError: boolean,
): ToolCallResult {
  const secrets = [ctx.apiKey];
  const safeData = redactDeep(data, secrets, {
    clean: removeTagCharacters,
    maxDepth: MAX_RESULT_DEPTH,
  });
  // Data that fits is returned as it is. Data that does not is shrunk to a smaller budget,
  // so the note about the cut still fits inside the limit.
  const fits = safeStringify(safeData).length <= RESULT_CHAR_LIMIT;
  const shrunk = fits
    ? { value: safeData, truncated: false, notes: [] as string[] }
    : shrinkToBudget(safeData, RESULT_CHAR_LIMIT - NOTE_RESERVE);
  const note = shrunk.truncated
    ? truncateNote(
        `[structuredContent was shortened to fit the size limit: ${shrunk.notes.join('; ')}`,
      )
    : undefined;
  const structured: Record<string, unknown> = note
    ? { ...shrunk.value, truncated: true, truncation_note: note }
    : shrunk.value;
  const safeText = capText(
    redact(removeTagCharacters(text), secrets),
    RESULT_CHAR_LIMIT - (note ? note.length + 2 : 0),
  );
  return {
    content: [{ type: 'text', text: note ? `${safeText}\n\n${note}` : safeText }],
    structuredContent: structured,
    ...(isError && { isError: true }),
  };
}

function failure(ctx: ToolContext, error: unknown): ToolCallResult {
  const payload = toErrorPayload(error);
  // In read-only mode an error text that names a write tool also says it is not offered.
  // Error texts are written in many places, so this is done once, here.
  // Names are looked for in the message as finish() will return it, without tag characters.
  const note = readOnlyNote(ctx, ...writeToolsNamedIn(removeTagCharacters(payload.message)));
  if (note && !payload.message.includes(note.trim())) {
    payload.message = `${payload.message}${note}`;
  }
  return finish(ctx, payload.message, { error: payload }, true);
}

/**
 * Run one tool call. Never throws: every failure comes back as a result with
 * `isError: true` that names what went wrong and what to do next.
 */
export async function runTool(
  def: AnyToolDef,
  args: unknown,
  ctx: ToolContext,
  call: ToolCall = {},
): Promise<ToolCallResult> {
  const started = ctx.now();
  let outcome: 'ok' | 'error' = 'error';
  let errorKind: string | undefined;
  try {
    const decision = ctx.takeToolCall?.();
    if (decision && !decision.ok) {
      errorKind = 'rate_limited';
      return finish(
        ctx,
        `Rate limit reached for this API key on the hosted server. Try again in ${decision.retryAfterSeconds} seconds, or use the local server (npx -y freesolo-mcp), which has no limit of its own.`,
        { error: { kind: 'rate_limited', retry_after_seconds: decision.retryAfterSeconds } },
        true,
      );
    }
    if (!ctx.apiKey) {
      errorKind = 'no_key';
      return finish(
        ctx,
        NO_KEY_MESSAGE,
        { error: { kind: 'no_key', message: NO_KEY_MESSAGE } },
        true,
      );
    }
    if (ctx.config.mode === 'read-only' && def.class !== 'read') {
      // These tools are not registered in read-only mode. This is a second lock on the same door.
      throw guardrailRefusal(
        `${def.name} is not available in read-only mode. Nothing was changed.`,
        {
          refusal: 'read_only_mode',
        },
      );
    }
    const output = await def.handler(args, ctx, call);
    outcome = 'ok';
    return finish(ctx, output.text, output.data, false);
  } catch (error) {
    errorKind = isFreesoloError(error) ? error.kind : 'internal';
    return failure(ctx, error);
  } finally {
    ctx.log({ event: 'tool', tool: def.name, outcome, errorKind, durationMs: ctx.now() - started });
  }
}

/** Compact JSON for the rare tool that wants to show raw data in its text. */
export function jsonBlock(value: unknown): string {
  return safeStringify(value, 2);
}
