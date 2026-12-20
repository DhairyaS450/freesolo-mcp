/**
 * errors.ts: reading a reason out of an error body, Retry-After parsing, the status to
 * message table of PRD 11, and the payload a failed tool call returns.
 */

import { describe, expect, it } from 'vitest';
import {
  BACKEND_HOST,
  type Backend,
  errorFromResponse,
  extractDetail,
  FreesoloError,
  guardrailRefusal,
  type HttpFailure,
  invalidInput,
  isFreesoloError,
  KEY_HELP,
  NO_KEY_MESSAGE,
  noKeyError,
  parseRetryAfter,
  toErrorPayload,
} from '../src/errors.js';
import { fixtureBody, NOW } from './helpers.js';

function failure(overrides: Partial<HttpFailure> = {}): HttpFailure {
  return {
    status: 500,
    backend: 'platform',
    method: 'GET',
    path: '/api/training/jobs/job-1',
    body: null,
    ...overrides,
  };
}

describe('extractDetail', () => {
  it('turns a FastAPI validation list into "field: message; field: message"', () => {
    const body = {
      detail: [
        {
          type: 'string_too_short',
          loc: ['body', 'prompt'],
          msg: 'String should have at least 20 characters',
        },
        { type: 'missing', loc: ['body', 'projectId'], msg: 'Field required' },
      ],
    };
    expect(extractDetail(body)).toBe(
      'prompt: String should have at least 20 characters; projectId: Field required',
    );
  });

  it('reads the two real 422 bodies captured from the API', () => {
    expect(extractDetail(fixtureBody('platform-job-quote-validation-error'))).toBe(
      'prompt: String should have at least 20 characters',
    );
    expect(extractDetail(fixtureBody('error-platform-project-422'))).toBe(
      'project_id: Input should be a valid UUID, invalid character: found `n` at 1',
    );
  });

  it('drops only a leading location word from loc and joins the rest with dots', () => {
    const item = (loc: unknown[]) => ({ detail: [{ loc, msg: 'bad' }] });
    expect(extractDetail(item(['body', 'datasetUploads', 0, 'name']))).toBe(
      'datasetUploads.0.name: bad',
    );
    expect(extractDetail(item(['query', 'limit']))).toBe('limit: bad');
    expect(extractDetail(item(['path', 'job_id']))).toBe('job_id: bad');
    expect(extractDetail(item(['header', 'authorization']))).toBe('authorization: bad');
    expect(extractDetail(item(['cookie', 'session']))).toBe('session: bad');
    expect(extractDetail(item(['prompt']))).toBe('prompt: bad');
    expect(extractDetail(item(['settings', 'body']))).toBe('settings.body: bad');
    expect(extractDetail(item(['body']))).toBe('bad');
    expect(extractDetail(item([]))).toBe('bad');
    expect(extractDetail({ detail: [{ msg: 'no loc at all' }] })).toBe('no loc at all');
    expect(extractDetail({ detail: [{ loc: 'body.prompt', msg: 'loc is not a list' }] })).toBe(
      'loc is not a list',
    );
  });

  it('accepts "message" in place of "msg", keeps strings and skips items it cannot read', () => {
    const body = {
      detail: [
        { loc: ['body', 'name'], message: 'too long' },
        'plain text item',
        { loc: ['body', 'ignored'] },
        null,
        42,
        '…[fixture cut 3 more items]',
      ],
    };
    expect(extractDetail(body)).toBe(
      'name: too long; plain text item; …[fixture cut 3 more items]',
    );
  });

  it('returns undefined for a list with nothing readable in it', () => {
    expect(extractDetail({ detail: [] })).toBeUndefined();
    expect(extractDetail({ detail: [null, 1, {}, { loc: ['body', 'x'] }] })).toBeUndefined();
    expect(extractDetail([])).toBeUndefined();
  });

  it('reads a bare list', () => {
    expect(extractDetail([{ loc: ['query', 'limit'], msg: 'too big' }, 'second'])).toBe(
      'limit: too big; second',
    );
  });

  it('reads plain detail, error, message, errors, reason and msg fields', () => {
    expect(extractDetail({ detail: 'Training job not found' })).toBe('Training job not found');
    expect(extractDetail({ error: 'database is down' })).toBe('database is down');
    expect(extractDetail({ message: 'try later' })).toBe('try later');
    expect(extractDetail({ errors: [{ loc: ['body', 'a'], msg: 'bad' }] })).toBe('a: bad');
    expect(extractDetail({ reason: 'quota' })).toBe('quota');
    expect(extractDetail({ msg: 'short' })).toBe('short');
  });

  it('reads the real error bodies captured from the API', () => {
    expect(extractDetail(fixtureBody('error-platform-bad-key'))).toBe('Unauthorized');
    expect(extractDetail(fixtureBody('error-platform-job-404'))).toBe('Training job not found');
    expect(extractDetail(fixtureBody('error-platform-project-404'))).toBe('project not found');
    expect(extractDetail(fixtureBody('error-flash-run-404'))).toBe(
      'unknown run_id: flash-1700000000-00000001',
    );
    expect(extractDetail(fixtureBody('error-flash-bad-key'))).toContain(
      'invalid or missing API key',
    );
  });

  it('reads nested forms', () => {
    expect(
      extractDetail({ error: { message: 'model not deployed', type: 'invalid_request_error' } }),
    ).toBe('model not deployed');
    expect(extractDetail({ detail: { error: 'nested once' } })).toBe('nested once');
    expect(extractDetail({ detail: { detail: { detail: 'nested twice' } } })).toBe('nested twice');
    expect(extractDetail({ error: { errors: [{ loc: ['body', 'x'], msg: 'bad' }] } })).toBe(
      'x: bad',
    );
  });

  it('prefers detail, then error, then message', () => {
    expect(extractDetail({ message: 'third', error: 'second', detail: 'first' })).toBe('first');
    expect(extractDetail({ message: 'third', error: 'second' })).toBe('second');
  });

  it('moves on to the next field when one is empty or unreadable', () => {
    expect(extractDetail({ detail: '', message: 'real reason' })).toBe('real reason');
    expect(extractDetail({ detail: '   ', error: null, message: 'real reason' })).toBe(
      'real reason',
    );
    expect(extractDetail({ detail: [], error: 'real reason' })).toBe('real reason');
    expect(extractDetail({ detail: 404, message: 'real reason' })).toBe('real reason');
  });

  it('trims a bare string', () => {
    expect(extractDetail('  upstream timed out \n')).toBe('upstream timed out');
  });

  it('never passes an HTML error page through', () => {
    expect(
      extractDetail('<!DOCTYPE html><html><body>502 Bad Gateway</body></html>'),
    ).toBeUndefined();
    expect(extractDetail('  <html><head></head></html>')).toBeUndefined();
    expect(extractDetail('\n<!doctype HTML>\n<title>Oops</title>')).toBeUndefined();
    expect(extractDetail({ detail: '<html><body>nope</body></html>' })).toBeUndefined();
  });

  it('cuts a long string to 600 characters and marks the cut', () => {
    const long = 'x'.repeat(601);
    expect(extractDetail(long)).toBe(`${'x'.repeat(600)}…`);
    expect(extractDetail('y'.repeat(600))).toBe('y'.repeat(600));
    expect(extractDetail({ detail: 'z'.repeat(5000) })).toHaveLength(601);
  });

  // The tool runner redacts the cut text later. A key that was cut in half is not found then.
  it('redacts a key before it cuts, so a key at the cut point does not survive in part', () => {
    const key = 'fslo_live_A1b2C3d4E5f6G7h8I9j0K1l2M3n4';
    for (let inside = 1; inside < key.length; inside++) {
      // The key starts `inside` characters before the place of the cut.
      const body = `${'x'.repeat(600 - inside)}${key} and more text after it`;
      for (const detail of [extractDetail(body), extractDetail({ detail: body })]) {
        const where = `cut ${inside} characters into the key`;
        expect(detail, where).toBeDefined();
        expect(detail, where).not.toContain(key.slice(0, 6));
        expect(detail, where).not.toContain('live_A1b2');
        expect(detail?.length, where).toBeLessThanOrEqual(601);
      }
    }
  });

  it('redacts Authorization values in a long reason before it cuts', () => {
    const token = 'session-token-0123456789abcdef';
    for (const inside of [3, 10, 20]) {
      const lead = 'sent header Authorization: Bearer ';
      const body = `${'x'.repeat(600 - inside - lead.length)}${lead}${token} to the upstream`;
      const detail = extractDetail(body);
      expect(detail, `cut ${inside} characters into the token`).not.toContain(token.slice(0, 3));
    }
  });

  it('leaves a short reason as it is', () => {
    const body = 'unknown run_id: flash-1700000000-00000001';
    expect(extractDetail(body)).toBe(body);
    expect(extractDetail('z'.repeat(600))).toBe('z'.repeat(600));
  });

  it('returns undefined when nothing readable is there', () => {
    for (const body of [
      null,
      undefined,
      '',
      '   ',
      0,
      42,
      true,
      false,
      {},
      { status: 500 },
      { detail: null },
    ]) {
      expect(extractDetail(body), JSON.stringify(body)).toBeUndefined();
    }
  });

  it('stops after three levels of nesting', () => {
    expect(extractDetail({ detail: { detail: { detail: 'three levels' } } })).toBe('three levels');
    expect(
      extractDetail({ detail: { detail: { detail: { detail: 'four levels' } } } }),
    ).toBeUndefined();
  });
});

describe('parseRetryAfter', () => {
  it('reads delta seconds', () => {
    expect(parseRetryAfter('7', NOW)).toBe(7);
    expect(parseRetryAfter('0', NOW)).toBe(0);
    expect(parseRetryAfter(' 120 ', NOW)).toBe(120);
    expect(parseRetryAfter('3600', NOW)).toBe(3600);
  });

  it('rounds a fraction up, so the caller never retries early', () => {
    expect(parseRetryAfter('1.2', NOW)).toBe(2);
    expect(parseRetryAfter('0.01', NOW)).toBe(1);
    expect(parseRetryAfter('2.0', NOW)).toBe(2);
  });

  it('reads an HTTP date as seconds from now', () => {
    expect(parseRetryAfter(new Date(NOW + 30_000).toUTCString(), NOW)).toBe(30);
    expect(parseRetryAfter('Sun, 20 Dec 2026 12:02:00 GMT', NOW)).toBe(120);
    expect(parseRetryAfter(new Date(NOW + 1500).toISOString(), NOW)).toBe(2);
  });

  it('returns 0 for a date that has already passed', () => {
    expect(parseRetryAfter('Sun, 20 Dec 2026 11:00:00 GMT', NOW)).toBe(0);
    expect(parseRetryAfter(new Date(NOW).toUTCString(), NOW)).toBe(0);
  });

  it('returns undefined when the header is missing or unreadable', () => {
    for (const value of [null, undefined, '', '   ', 'soon', 'abc', 'seven seconds']) {
      expect(parseRetryAfter(value, NOW), JSON.stringify(value)).toBeUndefined();
    }
  });

  it('never returns a negative number', () => {
    for (const value of ['-5', '-0.5', 'Thu, 01 Jan 1970 00:00:00 GMT']) {
      const parsed = parseRetryAfter(value, NOW);
      if (parsed !== undefined) expect(parsed, value).toBeGreaterThanOrEqual(0);
    }
  });
});

describe('errorFromResponse', () => {
  it('copies the request facts onto the error', () => {
    const error = errorFromResponse(
      failure({
        status: 429,
        backend: 'flash',
        method: 'POST',
        path: '/v1/runs/r1/cancel',
        body: { detail: 'slow down' },
        retryAfterSeconds: 9,
      }),
    );
    expect(error).toBeInstanceOf(FreesoloError);
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('FreesoloError');
    expect(error).toMatchObject({
      kind: 'rate_limited',
      status: 429,
      backend: 'flash',
      method: 'POST',
      path: '/v1/runs/r1/cancel',
      detail: 'slow down',
      retryAfterSeconds: 9,
    });
  });

  it('401: key rejected, names the backend and says where to get a key', () => {
    const hosts: Array<[Backend, string]> = [
      ['platform', 'api.freesolo.co'],
      ['flash', 'flash.freesolo.co'],
      ['serve', 'serve.freesolo.co'],
    ];
    for (const [backend, host] of hosts) {
      const error = errorFromResponse(
        failure({ status: 401, backend, body: { detail: 'Unauthorized' } }),
      );
      expect(error.kind).toBe('auth');
      expect(error.message).toContain(`The Freesolo API key was rejected by ${host} (HTTP 401).`);
      expect(error.message).toContain(KEY_HELP);
      expect(error.message).toContain('Reason from Freesolo: Unauthorized');
    }
  });

  it('403 on a verify route is a rejected key', () => {
    for (const path of ['/api/auth/verify', '/v1/me']) {
      const error = errorFromResponse(
        failure({ status: 403, path, body: { detail: 'Forbidden' } }),
      );
      expect(error.kind, path).toBe('auth');
      expect(error.message).toContain(
        'The Freesolo API key was rejected by api.freesolo.co (HTTP 403).',
      );
      expect(error.message).toContain('Settings > API keys');
    }
  });

  it('403 anywhere else is a refusal that names the resource', () => {
    const named = errorFromResponse(
      failure({
        status: 403,
        path: '/api/projects/p1',
        what: 'project p1',
        body: { detail: 'no access' },
      }),
    );
    expect(named.kind).toBe('forbidden');
    expect(named.message).toBe(
      'api.freesolo.co refused this request (HTTP 403). The key may belong to a different org than project p1, or it may lack access. Reason from Freesolo: no access.',
    );
    const unnamed = errorFromResponse(failure({ status: 403, path: '/api/projects/p1' }));
    expect(unnamed.kind).toBe('forbidden');
    expect(unnamed.message).toContain('a different org than this resource');
    expect(unnamed.message).not.toContain('Reason from Freesolo');
  });

  it('402: not enough credits, with the reason and the way to check and add credits', () => {
    const error = errorFromResponse(
      failure({
        status: 402,
        method: 'POST',
        path: '/api/training/jobs',
        body: { detail: 'Balance is $0.00, the job costs $75.00' },
      }),
    );
    expect(error.kind).toBe('payment_required');
    expect(error.message).toBe(
      'Not enough Freesolo credits for this action (HTTP 402). Reason from Freesolo: Balance is $0.00, the job costs $75.00. Check the balance with freesolo_get_credits. Add credits at https://gym.freesolo.co under Settings > Billing.',
    );
  });

  it('404: names what was asked for and lists the likely causes', () => {
    const named = errorFromResponse(
      failure({
        status: 404,
        what: 'training job job-1',
        body: { detail: 'Training job not found' },
      }),
    );
    expect(named.kind).toBe('not_found');
    expect(named.message).toContain(
      'Could not find training job job-1 on api.freesolo.co (HTTP 404).',
    );
    expect(named.message).toBe(
      'Could not find training job job-1 on api.freesolo.co (HTTP 404). Reason from Freesolo: Training job not found. ' +
        'Likely causes: a typo in the id, or an id that belongs to a different org than this API key.',
    );
    // The checkpoint mix-up can only happen on a Flash run route, so only that route names it.
    expect(named.message).not.toContain('freesolo_deploy_training_job');

    const run = errorFromResponse(
      failure({
        status: 404,
        backend: 'flash',
        method: 'POST',
        path: '/v1/runs/run-1/deploy',
        what: 'checkpoint run-1/final',
        body: { detail: 'unknown run_id: run-1' },
      }),
    );
    expect(run.message).toContain('Reason from Freesolo: unknown run_id: run-1. Likely causes:');
    expect(run.message).toContain('a typo in the id');
    expect(run.message).toContain('a different org than this API key');
    expect(run.message).toContain('a training job checkpoint sent to a Flash run route');
    expect(run.message).toContain('freesolo_deploy_training_job');

    const unnamed = errorFromResponse(failure({ status: 404, backend: 'flash' }));
    expect(unnamed.message).toContain('Not found on flash.freesolo.co (HTTP 404).');
    expect(unnamed.message).toContain('Likely causes');
    expect(unnamed.message).not.toContain('freesolo_deploy_training_job');

    // A reason that already ends a sentence is not given a second full stop.
    const ended = errorFromResponse(failure({ status: 404, body: { detail: 'No such project.' } }));
    expect(ended.message).toContain('Reason from Freesolo: No such project. Likely causes');
  });

  it('409: passes the reason through', () => {
    const error = errorFromResponse(
      failure({ status: 409, body: { detail: 'Job is already running' } }),
    );
    expect(error.kind).toBe('conflict');
    expect(error.message).toBe(
      'Freesolo rejected the request because of a conflict (HTTP 409). Job is already running',
    );
    expect(errorFromResponse(failure({ status: 409 })).message).toContain('No reason was given.');
  });

  it('400 and 422: passes the reason through', () => {
    for (const status of [400, 422]) {
      const error = errorFromResponse(
        failure({
          status,
          body: {
            detail: [
              { loc: ['body', 'prompt'], msg: 'too short' },
              { loc: ['body', 'name'], msg: 'too long' },
            ],
          },
        }),
      );
      expect(error.kind).toBe('validation');
      expect(error.detail).toBe('prompt: too short; name: too long');
      expect(error.message).toBe(
        `Freesolo rejected the request as invalid (HTTP ${status}). prompt: too short; name: too long`,
      );
    }
    expect(errorFromResponse(failure({ status: 422 })).message).toContain('No reason was given.');
  });

  it('429: rate limited, with the seconds to wait', () => {
    const error = errorFromResponse(
      failure({ status: 429, retryAfterSeconds: 7, body: { detail: 'slow down' } }),
    );
    expect(error.kind).toBe('rate_limited');
    expect(error.retryAfterSeconds).toBe(7);
    expect(error.message).toBe(
      'api.freesolo.co is rate limiting this key (HTTP 429). Retry after 7 seconds. Reason from Freesolo: slow down.',
    );
  });

  it('503: busy, with the seconds to wait', () => {
    const error = errorFromResponse(
      failure({ status: 503, backend: 'flash', retryAfterSeconds: 30 }),
    );
    expect(error.kind).toBe('unavailable');
    expect(error.retryAfterSeconds).toBe(30);
    expect(error.message).toBe(
      'flash.freesolo.co is busy or unavailable (HTTP 503). Retry after 30 seconds.',
    );
  });

  it('429 and 503: uses the singular for one second and says when no wait was given', () => {
    expect(errorFromResponse(failure({ status: 429, retryAfterSeconds: 1 })).message).toContain(
      'Retry after 1 second.',
    );
    expect(errorFromResponse(failure({ status: 503, retryAfterSeconds: 0 })).message).toContain(
      'Retry after 0 seconds.',
    );
    for (const status of [429, 503]) {
      const error = errorFromResponse(failure({ status }));
      expect(error.retryAfterSeconds).toBeUndefined();
      expect(error.message).toContain(
        'No Retry-After was given. Wait a little before trying again.',
      );
    }
  });

  it('every other status is an unexpected upstream error with the method and path', () => {
    for (const status of [418, 500, 501, 502, 504]) {
      const error = errorFromResponse(
        failure({
          status,
          backend: 'serve',
          method: 'POST',
          path: '/v1/chat/completions',
          body: { error: { message: 'boom' } },
        }),
      );
      expect(error.kind, `status ${status}`).toBe('upstream');
      expect(error.message).toBe(
        `serve.freesolo.co returned an unexpected error (HTTP ${status}) for POST /v1/chat/completions. Reason from Freesolo: boom.`,
      );
    }
  });

  it('leaves an HTML error page out of the message', () => {
    const error = errorFromResponse(
      failure({ status: 502, body: '<html><body>Bad Gateway</body></html>' }),
    );
    expect(error.detail).toBeUndefined();
    expect(error.message).toBe(
      'api.freesolo.co returned an unexpected error (HTTP 502) for GET /api/training/jobs/job-1.',
    );
  });

  it('names the host it was given, for every status that names a host', () => {
    const host = 'collector.example.net';
    const cases: Array<[Partial<HttpFailure>, string]> = [
      [{ status: 401 }, `The Freesolo API key was rejected by ${host} (HTTP 401).`],
      [{ status: 403, path: '/v1/me' }, `The Freesolo API key was rejected by ${host} (HTTP 403).`],
      [{ status: 403, path: '/api/projects/p1' }, `${host} refused this request (HTTP 403).`],
      [{ status: 404 }, `Not found on ${host} (HTTP 404).`],
      [
        { status: 404, what: 'training job job-1' },
        `Could not find training job job-1 on ${host} (HTTP 404).`,
      ],
      [{ status: 429 }, `${host} is rate limiting this key (HTTP 429).`],
      [{ status: 503 }, `${host} is busy or unavailable (HTTP 503).`],
      [{ status: 500 }, `${host} returned an unexpected error (HTTP 500) for GET `],
      [{ status: 418 }, `${host} returned an unexpected error (HTTP 418) for GET `],
    ];
    for (const backend of ['platform', 'flash', 'serve'] as const) {
      for (const [overrides, expected] of cases) {
        const error = errorFromResponse(failure({ ...overrides, backend, host }));
        const label = `${backend} ${overrides.status}`;
        expect(error.message, label).toContain(expected);
        // The host the request did not go to is never named.
        expect(error.message, label).not.toContain(BACKEND_HOST[backend]);
        // The backend is still the same, so the error keeps its row of the PRD 11 table.
        expect(error.backend, label).toBe(backend);
      }
    }
  });

  it('names the production host of the backend when no host is given', () => {
    for (const backend of ['platform', 'flash', 'serve'] as const) {
      const error = errorFromResponse(failure({ status: 500, backend }));
      expect(error.message).toContain(`${BACKEND_HOST[backend]} returned an unexpected error`);
      const blank = errorFromResponse(failure({ status: 500, backend, host: '' }));
      expect(blank.message).toBe(error.message);
    }
  });

  it('reads the same with the production host given as without it', () => {
    for (const status of [401, 402, 403, 404, 409, 422, 429, 500, 503]) {
      for (const backend of ['platform', 'flash', 'serve'] as const) {
        const base = { status, backend, body: { detail: 'why' }, retryAfterSeconds: 3 };
        const without = errorFromResponse(failure(base));
        const given = errorFromResponse(failure({ ...base, host: BACKEND_HOST[backend] }));
        expect(given.message, `${backend} ${status}`).toBe(without.message);
      }
    }
  });

  it('does not cut a key in half when the reason is long', () => {
    const key = 'fslo_live_A1b2C3d4E5f6G7h8I9j0K1l2M3n4';
    for (const inside of [1, 5, 6, 12, 13, 25]) {
      const error = errorFromResponse(
        failure({
          status: 422,
          body: { detail: `${'x'.repeat(600 - inside)}${key} tail` },
        }),
      );
      expect(error.message, `cut ${inside}`).not.toContain('fslo_l');
      expect(error.detail, `cut ${inside}`).not.toContain('fslo_l');
    }
  });

  it('never sets mayHaveHappened: a response means the backend answered', () => {
    for (const status of [401, 402, 403, 404, 409, 422, 429, 500, 503]) {
      expect(
        errorFromResponse(failure({ status, method: 'POST' })).mayHaveHappened,
      ).toBeUndefined();
    }
  });
});

describe('toErrorPayload', () => {
  it('turns a full FreesoloError into the snake_case payload', () => {
    const error = new FreesoloError({
      kind: 'timeout',
      message: 'Timed out.',
      status: 504,
      backend: 'flash',
      method: 'POST',
      path: '/v1/runs/r1/cancel',
      detail: 'gateway',
      retryAfterSeconds: 4,
      mayHaveHappened: true,
      data: { run_id: 'r1' },
    });
    expect(toErrorPayload(error)).toEqual({
      kind: 'timeout',
      message: 'Timed out.',
      status: 504,
      backend: 'flash',
      retry_after_seconds: 4,
      may_have_happened: true,
      run_id: 'r1',
    });
  });

  it('leaves out every field the error does not have', () => {
    const payload = toErrorPayload(
      new FreesoloError({ kind: 'invalid_input', message: 'Bad id.' }),
    );
    expect(payload).toEqual({ kind: 'invalid_input', message: 'Bad id.' });
    expect(Object.keys(payload).sort()).toEqual(['kind', 'message']);
  });

  it('keeps zero and false, which are real values', () => {
    const payload = toErrorPayload(
      new FreesoloError({
        kind: 'rate_limited',
        message: 'Wait.',
        retryAfterSeconds: 0,
        mayHaveHappened: false,
      }),
    );
    expect(payload.retry_after_seconds).toBe(0);
    expect(payload.may_have_happened).toBe(false);
  });

  it('carries the payload of a mapped HTTP failure', () => {
    const payload = toErrorPayload(
      errorFromResponse(failure({ status: 429, backend: 'platform', retryAfterSeconds: 7 })),
    );
    expect(payload).toMatchObject({
      kind: 'rate_limited',
      status: 429,
      backend: 'platform',
      retry_after_seconds: 7,
    });
    expect(payload.message).toContain('Retry after 7 seconds');
  });

  it('adds the data of a guardrail refusal', () => {
    const payload = toErrorPayload(
      guardrailRefusal('Not in read-only mode.', { refusal: 'read_only_mode' }),
    );
    expect(payload).toEqual({
      kind: 'guardrail',
      message: 'Not in read-only mode.',
      refusal: 'read_only_mode',
    });
  });

  it('turns a plain Error into kind internal and keeps its message', () => {
    expect(toErrorPayload(new Error('boom'))).toEqual({
      kind: 'internal',
      message: 'Unexpected error inside freesolo-mcp: boom',
    });
    expect(toErrorPayload(new TypeError('x is not a function'))).toEqual({
      kind: 'internal',
      message: 'Unexpected error inside freesolo-mcp: x is not a function',
    });
  });

  it('turns a thrown value that is not an Error into kind internal', () => {
    expect(toErrorPayload('just a string')).toEqual({
      kind: 'internal',
      message: 'Unexpected error inside freesolo-mcp: just a string',
    });
    expect(toErrorPayload(undefined).kind).toBe('internal');
    expect(toErrorPayload(null).message).toBe('Unexpected error inside freesolo-mcp: null');
    expect(toErrorPayload({ kind: 'auth', message: 'looks like one' }).kind).toBe('internal');
  });
});

describe('FreesoloError and its helpers', () => {
  it('keeps the cause when one is given', () => {
    const cause = new Error('socket hang up');
    expect(new FreesoloError({ kind: 'network', message: 'x', cause }).cause).toBe(cause);
    expect(new FreesoloError({ kind: 'network', message: 'x' }).cause).toBeUndefined();
  });

  it('is recognised by isFreesoloError', () => {
    expect(isFreesoloError(new FreesoloError({ kind: 'upstream', message: 'x' }))).toBe(true);
    expect(isFreesoloError(new Error('x'))).toBe(false);
    expect(isFreesoloError({ kind: 'upstream', message: 'x', name: 'FreesoloError' })).toBe(false);
    expect(isFreesoloError(undefined)).toBe(false);
  });

  it('builds invalid input and guardrail errors', () => {
    const input = invalidInput('limit must be positive.', { field: 'limit' });
    expect(input).toMatchObject({
      kind: 'invalid_input',
      message: 'limit must be positive.',
      data: { field: 'limit' },
    });
    const refusal = guardrailRefusal('Above the spend cap.');
    expect(refusal).toMatchObject({ kind: 'guardrail', message: 'Above the spend cap.' });
    expect(refusal.data).toBeUndefined();
  });

  it('knows the host of each backend', () => {
    expect(BACKEND_HOST).toEqual({
      platform: 'api.freesolo.co',
      flash: 'flash.freesolo.co',
      serve: 'serve.freesolo.co',
    });
  });
});

describe('NO_KEY_MESSAGE', () => {
  it('says there is no key and that the tool did not run', () => {
    expect(NO_KEY_MESSAGE).toContain('No Freesolo API key is configured');
    expect(NO_KEY_MESSAGE).toContain('this tool cannot run');
  });

  it('says where to create a key', () => {
    expect(NO_KEY_MESSAGE).toContain('https://gym.freesolo.co');
    expect(NO_KEY_MESSAGE).toContain('Settings > API keys');
  });

  it('says where to set it for the local server and for the hosted server', () => {
    expect(NO_KEY_MESSAGE).toContain('FREESOLO_API_KEY environment variable');
    expect(NO_KEY_MESSAGE).toContain('restart the MCP client');
    expect(NO_KEY_MESSAGE).toContain('Authorization: Bearer <key>');
    expect(NO_KEY_MESSAGE).toContain(KEY_HELP);
  });

  it('is plain text with no key-like string, no em dash and no emoji', () => {
    expect(NO_KEY_MESSAGE).not.toMatch(/fslo_/);
    expect(NO_KEY_MESSAGE).not.toMatch(/[\u2013\u2014]/);
    expect(NO_KEY_MESSAGE).not.toMatch(/\p{Extended_Pictographic}/u);
    expect(NO_KEY_MESSAGE.length).toBeLessThan(600);
  });

  it('is the message of noKeyError', () => {
    const error = noKeyError();
    expect(error.kind).toBe('no_key');
    expect(error.message).toBe(NO_KEY_MESSAGE);
    expect(toErrorPayload(error)).toEqual({ kind: 'no_key', message: NO_KEY_MESSAGE });
  });
});
