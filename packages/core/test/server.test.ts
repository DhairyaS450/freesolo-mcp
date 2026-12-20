/**
 * Protocol-level test: a real MCP client talks to the real server object over an
 * in-memory HTTP handler. Checks what a client sees, not internal functions.
 */

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as z from 'zod/v4';
import type { ToolContext } from '../src/context.js';
import { GOAL_CHAR_LIMIT, trainAModelText } from '../src/prompts.js';
import { buildServer } from '../src/server.js';
import { type AnyToolDef, defineTool } from '../src/tools/define.js';
import { allTools } from '../src/tools/index.js';
import { FLASH, fixtureBody, makeContext, TEST_KEY } from './helpers.js';

/**
 * Tools that exist only in one test. The list is empty everywhere else, so the server
 * that every other test builds is the real one.
 */
const extra = vi.hoisted(() => ({ tools: [] as unknown[] }));

vi.mock('../src/tools/index.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/tools/index.js')>();
  return {
    ...original,
    toolsFor: (ctx: ToolContext) => [...original.toolsFor(ctx), ...(extra.tools as AnyToolDef[])],
  };
});

const cleanups: Array<() => Promise<void>> = [];

async function connect(ctx: ToolContext): Promise<Client> {
  const handler = createMcpHandler(() => buildServer(ctx));
  const transport = new StreamableHTTPClientTransport(new URL('http://test.local/mcp'), {
    fetch: (url, init) => handler.fetch(new Request(url, init)),
  });
  const client = new Client(
    { name: 'core-test', version: '0.0.0' },
    { versionNegotiation: { mode: 'auto' } },
  );
  await client.connect(transport);
  cleanups.push(async () => {
    await client.close();
    await handler.close();
  });
  return client;
}

afterEach(async () => {
  extra.tools.length = 0;
  while (cleanups.length) await cleanups.pop()?.();
});

/** Everything a caller got back, as one string. A rejected call gives its error text. */
async function everythingFrom(answer: Promise<unknown>): Promise<string> {
  try {
    return JSON.stringify(await answer);
  } catch (error) {
    const data = (error as { data?: unknown }).data;
    return `${String(error)}\n${(error as Error).message}\n${JSON.stringify(data ?? null)}`;
  }
}

describe('MCP server', () => {
  it('lists every tool with a freesolo_ name, a description and annotations', async () => {
    const { ctx } = makeContext();
    const client = await connect(ctx);
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual(
      allTools(ctx)
        .map((tool) => tool.name)
        .sort(),
    );
    for (const tool of tools) {
      expect(tool.name).toMatch(/^freesolo_[a-z0-9_]+$/);
      expect(tool.description?.length ?? 0).toBeGreaterThan(20);
      expect(tool.annotations?.openWorldHint).toBe(true);
      expect(tool.inputSchema.type).toBe('object');
    }
    const whoami = tools.find((tool) => tool.name === 'freesolo_whoami');
    expect(whoami?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    });
  });

  it('marks each tool class correctly', async () => {
    const { ctx } = makeContext();
    const client = await connect(ctx);
    const { tools } = await client.listTools();
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    for (const def of allTools(ctx)) {
      const listed = byName.get(def.name);
      expect(listed?.annotations?.readOnlyHint, def.name).toBe(def.class === 'read');
      expect(listed?.annotations?.destructiveHint, def.name).toBe(def.destructive === true);
    }
  });

  it('hides write and billable tools in read-only mode', async () => {
    const { ctx } = makeContext({}, { config: { mode: 'read-only' } });
    const client = await connect(ctx);
    const { tools } = await client.listTools();
    const names = tools.map((tool) => tool.name);
    expect(names).toContain('freesolo_whoami');
    for (const def of allTools(ctx)) {
      if (def.class === 'read') expect(names, def.name).toContain(def.name);
      else expect(names, def.name).not.toContain(def.name);
    }
    for (const tool of tools) expect(tool.annotations?.readOnlyHint, tool.name).toBe(true);
  });

  it('calls a tool and returns text plus structured content', async () => {
    const { ctx } = makeContext({
      [`GET ${FLASH}/v1/me`]: { json: fixtureBody('flash-me') },
      [`GET ${FLASH}/v1/health`]: { json: fixtureBody('flash-health') },
    });
    const client = await connect(ctx);
    const result = await client.callTool({ name: 'freesolo_whoami', arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(result.content)).toContain('user@example.com');
    expect(result.structuredContent).toMatchObject({ email: 'user@example.com' });
  });

  it('returns an error result, not a protocol error, for bad arguments', async () => {
    const { ctx, mock } = makeContext();
    const client = await connect(ctx);
    const result = await client.callTool({
      name: 'freesolo_whoami',
      arguments: { surprise: true },
    });
    expect(result.isError).toBe(true);
    expect(mock.calls).toHaveLength(0);
  });

  it('lists tools and answers with the setup message when there is no key', async () => {
    const { ctx, mock } = makeContext({}, { apiKey: undefined });
    const client = await connect(ctx);
    const { tools } = await client.listTools();
    expect(tools.length).toBeGreaterThan(0);
    const result = await client.callTool({ name: 'freesolo_whoami', arguments: {} });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('No Freesolo API key is configured');
    expect(mock.calls).toHaveLength(0);
  });

  it('offers both prompts', async () => {
    const { ctx } = makeContext();
    const client = await connect(ctx);
    const { prompts } = await client.listPrompts();
    expect(prompts.map((prompt) => prompt.name).sort()).toEqual(['check_my_jobs', 'train_a_model']);
    const train = await client.getPrompt({
      name: 'train_a_model',
      arguments: { goal: 'Answer support tickets' },
    });
    const text = JSON.stringify(train.messages);
    expect(text).toContain('freesolo_quote_training_job');
    expect(text).toContain('Answer support tickets');
    expect(text).toContain('$100.00');
    const check = await client.getPrompt({ name: 'check_my_jobs' });
    expect(JSON.stringify(check.messages)).toContain('freesolo_list_training_jobs');
  });
});

describe('answers written by the SDK itself are redacted (PRD 9.6)', () => {
  /** A caller key that the key pattern does not know. Only the exact match can find it. */
  const ODD_KEY = 'sk.live+abc/DEF=123~xyz-0123456789';

  it('takes a key-shaped argument name out of the list of invalid arguments', async () => {
    for (const apiKey of [TEST_KEY, ODD_KEY]) {
      const { ctx, mock } = makeContext({}, { apiKey });
      const client = await connect(ctx);
      const answer = await everythingFrom(
        client.callTool({ name: 'freesolo_whoami', arguments: { [apiKey]: true } }),
      );
      expect(answer).not.toContain(apiKey);
      expect(answer).not.toContain('fslo_test');
      // The answer still says what was wrong. Only the key is gone.
      expect(answer).toContain('[REDACTED]');
      expect(mock.calls).toHaveLength(0);
    }
  });

  it('takes a key-shaped value out of the list of invalid arguments', async () => {
    const { ctx, mock } = makeContext({}, { apiKey: ODD_KEY });
    const client = await connect(ctx);
    const answer = await everythingFrom(
      client.callTool({
        name: 'freesolo_get_training_job',
        arguments: { job_id: ODD_KEY, [`x-${ODD_KEY}`]: ODD_KEY },
      }),
    );
    expect(answer).not.toContain(ODD_KEY);
    expect(mock.calls).toHaveLength(0);
  });

  it('takes a key-shaped string out of the answer for an unknown tool', async () => {
    for (const apiKey of [TEST_KEY, ODD_KEY]) {
      const { ctx, mock } = makeContext({}, { apiKey });
      const client = await connect(ctx);
      const answer = await everythingFrom(
        client.callTool({ name: `freesolo_${apiKey}`, arguments: {} }),
      );
      expect(answer).not.toContain(apiKey);
      expect(answer).not.toContain('fslo_test');
      expect(answer).toContain('[REDACTED]');
      expect(mock.calls).toHaveLength(0);
    }
  });

  it('takes the caller key out of a prompt', async () => {
    for (const apiKey of [TEST_KEY, ODD_KEY]) {
      const { ctx } = makeContext({}, { apiKey });
      const client = await connect(ctx);
      const answer = await everythingFrom(
        client.getPrompt({
          name: 'train_a_model',
          arguments: { goal: `Sort tickets. My key is ${apiKey} if you need it.` },
        }),
      );
      expect(answer).not.toContain(apiKey);
      expect(answer).toContain('Sort tickets. My key is [REDACTED] if you need it.');
    }
  });

  it('takes the caller key out of the answer for an unknown prompt', async () => {
    const { ctx } = makeContext({}, { apiKey: ODD_KEY });
    const client = await connect(ctx);
    const answer = await everythingFrom(client.getPrompt({ name: `train_${ODD_KEY}` }));
    expect(answer).not.toContain(ODD_KEY);
    expect(answer).toContain('train_[REDACTED]');
  });
});

describe('the abort signal of a request reaches the tool', () => {
  /** A tool that waits until its call is cancelled and records the signal it was given. */
  function signalProbe() {
    const seen: { signal?: AbortSignal; started: boolean } = { started: false };
    let markStarted: () => void = () => {};
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const tool = defineTool({
      name: 'freesolo_signal_probe',
      title: 'Signal probe',
      description: 'A tool that exists only in this test. It waits until its call is cancelled.',
      class: 'read',
      input: z.strictObject({}),
      handler: (_args, _ctx, call) =>
        new Promise((resolve) => {
          seen.signal = call.signal;
          seen.started = true;
          markStarted();
          const finish = () => resolve({ text: 'The call was cancelled.', data: {} });
          if (!call.signal || call.signal.aborted) finish();
          else call.signal.addEventListener('abort', finish, { once: true });
        }),
    });
    return { tool, seen, started };
  }

  it('gives the handler a signal and aborts it when the client cancels the call', async () => {
    const probe = signalProbe();
    extra.tools.push(probe.tool);
    const { ctx } = makeContext();
    const client = await connect(ctx);
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toContain('freesolo_signal_probe');

    const controller = new AbortController();
    const pending = client.callTool(
      { name: 'freesolo_signal_probe', arguments: {} },
      { signal: controller.signal },
    );
    const outcome = pending.then(
      () => 'answered',
      () => 'rejected',
    );
    await probe.started;
    expect(probe.seen.signal).toBeInstanceOf(AbortSignal);
    expect(probe.seen.signal?.aborted).toBe(false);

    controller.abort();
    await vi.waitFor(() => expect(probe.seen.signal?.aborted).toBe(true), { timeout: 5000 });
    // The caller gave up, so its own promise is rejected and no result arrives late.
    expect(await outcome).toBe('rejected');
  });

  it('leaves the signal alone for a call that is not cancelled', async () => {
    let seen: AbortSignal | undefined;
    extra.tools.push(
      defineTool({
        name: 'freesolo_signal_probe',
        title: 'Signal probe',
        description: 'A tool that exists only in this test. It answers at once.',
        class: 'read',
        input: z.strictObject({}),
        handler: async (_args, _ctx, call) => {
          seen = call.signal;
          return { text: `aborted: ${call.signal?.aborted}`, data: {} };
        },
      }),
    );
    const { ctx } = makeContext();
    const client = await connect(ctx);
    const result = await client.callTool({ name: 'freesolo_signal_probe', arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(result.content)).toContain('aborted: false');
    expect(seen).toBeInstanceOf(AbortSignal);
  });
});

describe('the train_a_model prompt', () => {
  /** A caller key that the key pattern does not know. Only the exact match can find it. */
  const ODD_KEY = 'sk.live+abc/DEF=123~xyz-0123456789';

  it('redacts the caller key and any key-shaped text in the goal', () => {
    const { ctx } = makeContext({}, { apiKey: ODD_KEY });
    const text = trainAModelText(
      ctx,
      `Use ${ODD_KEY} and also fslo_live_A1b2C3d4E5f6G7h8 and Authorization: Bearer abcdefgh12345678`,
    );
    expect(text).not.toContain(ODD_KEY);
    expect(text).not.toContain('fslo_live');
    expect(text).not.toContain('abcdefgh12345678');
    expect(text).toContain('What I want the model to do: Use [REDACTED] and also [REDACTED]');
  });

  it('cuts a long goal, and redacts before it cuts', () => {
    const { ctx } = makeContext({}, { apiKey: ODD_KEY });
    const long = trainAModelText(ctx, 'g'.repeat(50_000));
    expect(long).toContain(`What I want the model to do: ${'g'.repeat(GOAL_CHAR_LIMIT)}…`);
    expect(long).not.toContain('g'.repeat(GOAL_CHAR_LIMIT + 1));
    expect(long.length).toBeLessThan(GOAL_CHAR_LIMIT + 2500);

    // A key that straddles the cut must not survive in part.
    for (const key of [ODD_KEY, 'fslo_live_A1b2C3d4E5f6G7h8I9j0']) {
      for (const inside of [1, 6, 12, key.length - 1]) {
        const goal = `${'g'.repeat(GOAL_CHAR_LIMIT - inside)}${key} and more`;
        const text = trainAModelText(ctx, goal);
        expect(text, `cut ${inside} characters into the key`).not.toContain(key.slice(0, 6));
      }
    }
  });

  it('keeps a short goal as it is and asks for one when there is none', () => {
    const { ctx } = makeContext();
    expect(trainAModelText(ctx, '  Answer support tickets  ')).toContain(
      'What I want the model to do: Answer support tickets\n',
    );
    for (const goal of [undefined, '', '   ']) {
      expect(trainAModelText(ctx, goal)).toContain(
        'Ask me what I want the model to do if I have not said.',
      );
    }
  });

  it('names every step and the spend cap in standard mode', () => {
    const { ctx } = makeContext({}, { config: { maxJobCents: 2500 } });
    const text = trainAModelText(ctx, 'Answer support tickets');
    expect(text.startsWith('Help me train a model on Freesolo')).toBe(true);
    for (const tool of [
      'freesolo_get_credits',
      'freesolo_list_projects',
      'freesolo_create_project',
      'freesolo_list_environments',
      'freesolo_quote_training_job',
      'freesolo_start_training_job',
      'freesolo_get_training_job',
      'freesolo_send_job_message',
      'freesolo_deploy_training_job',
      'freesolo_chat',
    ]) {
      expect(text, tool).toContain(tool);
    }
    expect(text).toContain('This server refuses any job above $25.00.');
    expect(text).toContain('never start, deploy or chat without my yes');
    expect(text).not.toContain('read-only');
  });

  it('puts the read-only note first and names only tools a read-only server offers', () => {
    const { ctx } = makeContext({}, { config: { mode: 'read-only' } });
    const text = trainAModelText(ctx, 'Answer support tickets');
    const lines = text.split('\n');
    expect(lines[0]).toMatch(/^Note: this server is in read-only mode\./);
    expect(text).toContain('What I want the model to do: Answer support tickets');

    // Every tool the text names is one this server registers.
    const offered = new Set(
      allTools(ctx)
        .filter((tool) => tool.class === 'read')
        .map((tool) => tool.name),
    );
    const named = text.match(/freesolo_[a-z0-9_]+/g) ?? [];
    expect(named.length).toBeGreaterThan(3);
    for (const name of named) expect(offered.has(name), name).toBe(true);
    for (const tool of [
      'freesolo_get_credits',
      'freesolo_list_projects',
      'freesolo_quote_training_job',
    ]) {
      expect(text, tool).toContain(tool);
    }
    for (const tool of [
      'freesolo_create_project',
      'freesolo_start_training_job',
      'freesolo_send_job_message',
      'freesolo_deploy_training_job',
      'freesolo_chat',
    ]) {
      expect(text, tool).not.toContain(tool);
    }

    // One line stands in for the start, message, deploy and chat steps.
    const standIn = lines.filter((line) => line.includes('need a server in standard mode'));
    expect(standIn).toHaveLength(1);
    expect(standIn[0]).toContain(
      'Starting the job, sending it messages, deploying the model and chatting',
    );
    expect(lines.filter((line) => /^\d+\. /.test(line))).toHaveLength(5);
    expect(text).toContain('A new project cannot be created in read-only mode.');
  });

  it('serves the read-only shape over MCP and says so in the prompt list', async () => {
    const { ctx } = makeContext({}, { config: { mode: 'read-only' } });
    const client = await connect(ctx);
    const { prompts } = await client.listPrompts();
    const listed = prompts.find((prompt) => prompt.name === 'train_a_model');
    expect(listed?.description).toContain('read-only mode');
    expect(listed?.description).not.toContain('deploy');
    const train = await client.getPrompt({
      name: 'train_a_model',
      arguments: { goal: 'Sort mail' },
    });
    const text = JSON.stringify(train.messages);
    expect(text).toContain('Note: this server is in read-only mode.');
    expect(text).not.toContain('freesolo_start_training_job');
  });

  it('never shows a spend cap that could not be read as money', () => {
    const cases = [
      { transport: 'stdio', setting: 'the FREESOLO_MAX_JOB_USD environment variable' },
      { transport: 'http', setting: 'the X-Freesolo-Max-Job-Usd request header' },
    ] as const;
    for (const { transport, setting } of cases) {
      const { ctx } = makeContext({}, { config: { maxJobCents: Number.NaN, transport } });
      const text = trainAModelText(ctx);
      expect(text).toContain(
        `The spend cap of this server could not be read, so it refuses every paid job until ${setting} is fixed. A free run can still start.`,
      );
      expect(text).not.toContain('NaN');
      expect(text).not.toContain('unknown');
      expect(text).not.toContain('refuses any job above');
      expect(text).not.toContain('$');
    }
  });

  it('holds no dash characters and no emoji in any mode', () => {
    for (const mode of ['standard', 'read-only'] as const) {
      for (const maxJobCents of [10_000, Number.NaN]) {
        const { ctx } = makeContext({}, { config: { mode, maxJobCents } });
        const text = trainAModelText(ctx, 'goal');
        expect(text).not.toMatch(/[\u2013\u2014]/);
        expect(text).not.toMatch(/\p{Extended_Pictographic}/u);
      }
    }
  });
});
