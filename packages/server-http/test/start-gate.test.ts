/**
 * One quote starts at most one job on the hosted server.
 *
 * The hosted server builds a new context for every HTTP request. The memory of used quotes
 * therefore has to live on the app, not on the context: all requests to one app instance
 * share one start gate. These tests count real starts, which are the POST requests to
 * /api/training/jobs whose body does not say `dryRun: true`.
 *
 * The fake job list never shows a new job (see `paidJobRoutes`), so the check of the job
 * list that the start tool also makes cannot be what stops the second start here.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { TEST_KEY } from '../../core/test/helpers.js';
import {
  type Harness,
  type HarnessOptions,
  JOB_ARGS,
  makeHarness,
  paidJobRoutes,
  QUOTE_TOOL,
  realStarts,
  resultText,
  START_TOOL,
} from './harness.js';

const harnesses: Harness[] = [];

function start(options: HarnessOptions = {}): Harness {
  const harness = makeHarness(options);
  harnesses.push(harness);
  return harness;
}

afterEach(async () => {
  while (harnesses.length) await harnesses.pop()?.close();
});

const AUTH = { authorization: `Bearer ${TEST_KEY}` };
const ENV = { CONFIRMATION_SECRET: 'a-long-enough-confirmation-secret' };

type Client = Awaited<ReturnType<Harness['connect']>>;

/** Quote the job and return the confirmation token. */
async function tokenFrom(client: Client): Promise<string> {
  const quote = await client.callTool({ name: QUOTE_TOOL, arguments: JOB_ARGS });
  expect(quote.isError, resultText(quote)).toBeFalsy();
  expect(quote.structuredContent).toMatchObject({ quote: { price_cents: 7500, free_run: false } });
  const data = (quote.structuredContent ?? {}) as Record<string, unknown>;
  const token = data.confirmation_token;
  if (typeof token !== 'string') throw new Error('the quote returned no confirmation token');
  return token;
}

function startWith(client: Client, token: string) {
  return client.callTool({
    name: START_TOOL,
    arguments: { ...JOB_ARGS, confirmation_token: token },
  });
}

describe('one quote, one job', () => {
  it('two HTTP requests with the same confirmation token give exactly one real start', async () => {
    const h = start({ env: ENV, routes: paidJobRoutes() });
    const client = await h.connect({ headers: AUTH });
    const token = await tokenFrom(client);
    expect(realStarts(h)).toHaveLength(0);

    const first = await startWith(client, token);
    expect(first.isError, resultText(first)).toBeFalsy();
    expect(resultText(first)).toContain('Training job started');
    expect(realStarts(h)).toHaveLength(1);

    // The same call again, for example after the first answer was lost on the way back.
    const second = await startWith(client, token);
    expect(second.isError).toBe(true);
    expect(resultText(second)).not.toContain('Training job started');
    expect(realStarts(h)).toHaveLength(1);

    // A third try through a new connection reaches the same app instance and the same gate.
    const other = await h.connect({ headers: AUTH });
    const third = await startWith(other, token);
    expect(third.isError).toBe(true);
    expect(realStarts(h)).toHaveLength(1);
  });

  it('two requests at the same moment with the same token give exactly one real start', async () => {
    const h = start({ env: ENV, routes: paidJobRoutes() });
    const a = await h.connect({ headers: AUTH });
    const b = await h.connect({ headers: AUTH });
    const token = await tokenFrom(a);

    const results = await Promise.all([startWith(a, token), startWith(b, token)]);
    expect(results.filter((result) => !result.isError)).toHaveLength(1);
    expect(results.filter((result) => result.isError === true)).toHaveLength(1);
    expect(realStarts(h)).toHaveLength(1);
  });

  it('refuses a batch of starts with one token and sends nothing to Freesolo', async () => {
    const h = start({ env: ENV, routes: paidJobRoutes() });
    const client = await h.connect({ headers: AUTH });
    const token = await tokenFrom(client);
    const before = h.mock.calls.length;

    const batch = [1, 2, 3, 4, 5].map((id) => ({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name: START_TOOL, arguments: { ...JOB_ARGS, confirmation_token: token } },
    }));
    const response = await h.rpc('/mcp', batch, AUTH);
    expect(response.status).toBe(400);
    expect(await response.text()).toContain('batches are not supported');
    expect(h.mock.calls).toHaveLength(before);
    expect(realStarts(h)).toHaveLength(0);
  });

  it('a new quote can start another job', async () => {
    const h = start({ env: ENV, routes: paidJobRoutes() });
    const client = await h.connect({ headers: AUTH });
    const first = await startWith(client, await tokenFrom(client));
    expect(first.isError, resultText(first)).toBeFalsy();

    // A quote made later has a later expiry, so it is another quote with another token.
    h.advance(5_000);
    const second = await startWith(client, await tokenFrom(client));
    expect(second.isError, resultText(second)).toBeFalsy();
    expect(realStarts(h)).toHaveLength(2);
  });
});
