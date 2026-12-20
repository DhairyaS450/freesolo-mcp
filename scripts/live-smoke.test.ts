import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { assertSafeRequest, guardFetch } from './live-smoke.js';

const platform = (path: string) => new URL(`https://api.freesolo.co${path}`);
const flash = (path: string) => new URL(`https://flash.freesolo.co${path}`);

/** A stand-in for fetch that sends nothing and remembers what it was asked to send. */
function recorder() {
  const sent: Array<{ url: string; init: RequestInit | undefined }> = [];
  const send: typeof fetch = async (input, init) => {
    sent.push({ url: String(input instanceof Request ? input.url : input), init });
    return new Response('{}', { status: 200 });
  };
  return { sent, guarded: guardFetch(send) };
}

describe('live smoke network guard', () => {
  it('allows GET on the two production hosts', () => {
    expect(() =>
      assertSafeRequest('GET', platform('/api/billing/credits'), undefined),
    ).not.toThrow();
    expect(() => assertSafeRequest('GET', flash('/v1/me'), undefined)).not.toThrow();
  });

  it('allows the three dry-run POSTs only with the flag set to true', () => {
    expect(() =>
      assertSafeRequest('POST', platform('/api/training/jobs'), JSON.stringify({ dryRun: true })),
    ).not.toThrow();
    expect(() =>
      assertSafeRequest(
        'POST',
        platform('/api/training/jobs/abc/deploy'),
        JSON.stringify({ dryRun: true }),
      ),
    ).not.toThrow();
    expect(() =>
      assertSafeRequest(
        'POST',
        flash('/v1/runs/run-1/deploy'),
        JSON.stringify({ dry_run: true, checkpoint_id: 'run-1/final' }),
      ),
    ).not.toThrow();
  });

  it('refuses a real start, a real deploy, and a missing or wrong flag', () => {
    const bodies = [{ dryRun: false }, {}, { dryRun: 'true' }, { dry_run: true }, { dryRun: 1 }];
    for (const body of bodies) {
      expect(
        () => assertSafeRequest('POST', platform('/api/training/jobs'), JSON.stringify(body)),
        JSON.stringify(body),
      ).toThrow(/refused/);
    }
    expect(() => assertSafeRequest('POST', platform('/api/training/jobs'), undefined)).toThrow(
      /refused/,
    );
    expect(() => assertSafeRequest('POST', platform('/api/training/jobs'), 'not json')).toThrow(
      /refused/,
    );
    expect(() =>
      assertSafeRequest('POST', flash('/v1/runs/run-1/deploy'), JSON.stringify({ dryRun: true })),
    ).toThrow(/refused/);
    expect(() =>
      assertSafeRequest(
        'POST',
        platform('/api/training/jobs/abc/deploy'),
        JSON.stringify({ dryRun: false }),
      ),
    ).toThrow(/refused/);
  });

  it('refuses every other write, even with a dry-run flag', () => {
    const dry = JSON.stringify({ dryRun: true, dry_run: true });
    expect(() =>
      assertSafeRequest('POST', platform('/api/training/jobs/abc/messages'), dry),
    ).toThrow(/refused/);
    expect(() => assertSafeRequest('POST', platform('/api/training/jobs/abc/stop'), dry)).toThrow(
      /refused/,
    );
    expect(() => assertSafeRequest('POST', platform('/api/projects'), dry)).toThrow(/refused/);
    expect(() => assertSafeRequest('POST', flash('/v1/runs/run-1/chat'), dry)).toThrow(/refused/);
    expect(() => assertSafeRequest('POST', flash('/v1/runs/run-1/cancel'), dry)).toThrow(/refused/);
    expect(() => assertSafeRequest('DELETE', flash('/v1/runs/run-1/deploy'), undefined)).toThrow(
      /refused/,
    );
    expect(() => assertSafeRequest('PUT', platform('/api/training/jobs'), dry)).toThrow(/refused/);
    expect(() => assertSafeRequest('PATCH', platform('/api/training/jobs'), dry)).toThrow(
      /refused/,
    );
  });

  it('refuses other hosts and plain http', () => {
    expect(() =>
      assertSafeRequest('GET', new URL('https://serve.freesolo.co/v1/models'), undefined),
    ).toThrow(/refused/);
    expect(() =>
      assertSafeRequest('GET', new URL('https://example.com/api/billing/credits'), undefined),
    ).toThrow(/refused/);
    expect(() =>
      assertSafeRequest('GET', new URL('http://api.freesolo.co/api/billing/credits'), undefined),
    ).toThrow(/refused/);
    expect(() =>
      assertSafeRequest('GET', new URL('https://api.freesolo.co.evil.test/x'), undefined),
    ).toThrow(/refused/);
  });

  it('refuses another port on the right host', () => {
    for (const url of [
      'https://api.freesolo.co:8443/api/projects',
      'https://flash.freesolo.co:8443/v1/me',
      'https://api.freesolo.co:80/api/projects',
      'https://flash.freesolo.co:444/v1/runs',
    ]) {
      expect(() => assertSafeRequest('GET', new URL(url), undefined), url).toThrow(/refused/);
    }
    expect(() =>
      assertSafeRequest(
        'POST',
        new URL('https://api.freesolo.co:8443/api/training/jobs'),
        JSON.stringify({ dryRun: true }),
      ),
    ).toThrow(/refused a request to https:\/\/api\.freesolo\.co:8443/);
    // The default port written out is the same origin.
    expect(() =>
      assertSafeRequest('GET', new URL('https://api.freesolo.co:443/api/projects'), undefined),
    ).not.toThrow();
  });

  it('refuses a URL that carries a user name or a password', () => {
    expect(() =>
      assertSafeRequest(
        'GET',
        new URL('https://user:secret@api.freesolo.co/api/projects'),
        undefined,
      ),
    ).toThrow(/refused/);
    expect(() =>
      assertSafeRequest(
        'GET',
        new URL('https://flash.freesolo.co@api.freesolo.co/v1/me'),
        undefined,
      ),
    ).toThrow(/refused/);
  });

  it('refuses a GET on a route that core forbids', () => {
    // Internal machine-to-machine routes, on either host and at any depth.
    for (const url of [
      platform('/api/runs/internal/checkpoints'),
      platform('/internal'),
      platform('/api/internal/billing/charge'),
      flash('/v1/internal/runs'),
      flash('/v1/runs/run-1/INTERNAL/state'),
      platform('/api/runs/%69nternal/checkpoints'),
    ]) {
      expect(() => assertSafeRequest('GET', url, undefined), url.href).toThrow(
        /refused GET .*forbidden route \(internal/,
      );
    }
    // Billing routes other than the credit balance.
    for (const url of [
      platform('/api/billing/invoices'),
      platform('/api/billing'),
      platform('/api/billing/payment-methods'),
      platform('/api/billing/credits/history'),
    ]) {
      expect(() => assertSafeRequest('GET', url, undefined), url.href).toThrow(
        /refused GET .*forbidden route \(billing/,
      );
    }
    // The one billing route the tools read stays open.
    expect(() =>
      assertSafeRequest('GET', platform('/api/billing/credits'), undefined),
    ).not.toThrow();
  });

  it('refuses a dry-run POST that is sent to the wrong host', () => {
    // The start and the job deploy belong to the platform host. Flash has other routes
    // under the same paths, and a flag that host does not read protects nothing.
    expect(() =>
      assertSafeRequest('POST', flash('/api/training/jobs'), JSON.stringify({ dryRun: true })),
    ).toThrow(/refused/);
    expect(() =>
      assertSafeRequest(
        'POST',
        flash('/api/training/jobs/abc/deploy'),
        JSON.stringify({ dryRun: true }),
      ),
    ).toThrow(/refused/);
    // The run deploy belongs to the flash host.
    expect(() =>
      assertSafeRequest(
        'POST',
        platform('/v1/runs/run-1/deploy'),
        JSON.stringify({ dry_run: true }),
      ),
    ).toThrow(/refused/);
    // Both flags at once do not help.
    expect(() =>
      assertSafeRequest(
        'POST',
        platform('/v1/runs/run-1/deploy'),
        JSON.stringify({ dry_run: true, dryRun: true }),
      ),
    ).toThrow(/refused/);
  });

  it('reads the method without regard to case', () => {
    expect(() => assertSafeRequest('get', platform('/api/projects'), undefined)).not.toThrow();
    expect(() =>
      assertSafeRequest('post', platform('/api/training/jobs'), JSON.stringify({ dryRun: true })),
    ).not.toThrow();
    expect(() =>
      assertSafeRequest('post', platform('/api/training/jobs'), JSON.stringify({})),
    ).toThrow(/refused/);
    expect(() => assertSafeRequest('delete', platform('/api/projects/x'), undefined)).toThrow(
      /refused/,
    );
    expect(() => assertSafeRequest('get', platform('/api/billing/invoices'), undefined)).toThrow(
      /refused/,
    );
  });
});

describe('live smoke guarded fetch', () => {
  it('refuses a Request object, whatever it holds, and sends nothing', async () => {
    const { sent, guarded } = recorder();
    // A real start inside a Request object. The options are empty, so the method and the
    // body can only be seen inside the object.
    const start = new Request('https://api.freesolo.co/api/training/jobs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ projectId: 'p', prompt: 'x' }),
    });
    await expect(guarded(start)).rejects.toThrow(/refused.*Request object/);
    // The same with options that claim it is a GET.
    await expect(guarded(start.clone(), { method: 'GET' })).rejects.toThrow(/refused/);
    // A harmless GET inside a Request object is refused too. The rule has no exceptions.
    await expect(guarded(new Request('https://flash.freesolo.co/v1/me'))).rejects.toThrow(
      /refused/,
    );
    // Something that is neither text nor a URL.
    await expect(
      guarded({ url: 'https://api.freesolo.co/api/projects' } as unknown as URL),
    ).rejects.toThrow(/refused/);
    expect(sent).toHaveLength(0);
  });

  it('checks every request before it is sent', async () => {
    const { sent, guarded } = recorder();
    const refused: Array<[string | URL, RequestInit | undefined]> = [
      ['https://api.freesolo.co/api/training/jobs', { method: 'POST', body: '{"prompt":"x"}' }],
      ['https://api.freesolo.co/api/training/jobs', { method: 'POST' }],
      ['https://api.freesolo.co/api/runs/internal/checkpoints', undefined],
      ['https://api.freesolo.co/api/billing/invoices', { method: 'GET' }],
      ['https://api.freesolo.co:8443/api/projects', undefined],
      ['https://flash.freesolo.co/api/training/jobs', { method: 'POST', body: '{"dryRun":true}' }],
      [
        'https://api.freesolo.co/v1/runs/run-1/deploy',
        { method: 'POST', body: '{"dry_run":true}' },
      ],
      [new URL('https://flash.freesolo.co/v1/runs/run-1/chat'), { method: 'POST', body: '{}' }],
      ['https://flash.freesolo.co/v1/runs/run-1/deploy', { method: 'DELETE' }],
      ['http://api.freesolo.co/api/projects', undefined],
      ['https://example.com/api/projects', undefined],
      // A dry-run body that is not text cannot be read, so it is refused.
      [
        'https://api.freesolo.co/api/training/jobs',
        { method: 'POST', body: new TextEncoder().encode('{"dryRun":true}') },
      ],
    ];
    for (const [input, init] of refused) {
      await expect(guarded(input, init), String(input)).rejects.toThrow(/refused/);
    }
    await expect(guarded('not a url')).rejects.toThrow(/refused/);
    await expect(guarded('/api/projects')).rejects.toThrow(/refused/);
    expect(sent).toHaveLength(0);
  });

  it('passes an allowed request on, with the URL it checked and redirects turned off', async () => {
    const { sent, guarded } = recorder();
    const get = await guarded('https://api.freesolo.co/api/projects?limit=5', {
      headers: { accept: 'application/json' },
    });
    expect(get.status).toBe(200);
    await guarded(new URL('https://flash.freesolo.co/v1/me'), { method: 'GET' });
    await guarded('https://api.freesolo.co/api/training/jobs', {
      method: 'POST',
      body: JSON.stringify({ dryRun: true, prompt: 'x' }),
      // The lock decides this, not the caller.
      redirect: 'follow',
    });
    await guarded('https://flash.freesolo.co/v1/runs/run-1/deploy', {
      method: 'POST',
      body: JSON.stringify({ dry_run: true }),
    });
    expect(sent.map((call) => call.url)).toEqual([
      'https://api.freesolo.co/api/projects?limit=5',
      'https://flash.freesolo.co/v1/me',
      'https://api.freesolo.co/api/training/jobs',
      'https://flash.freesolo.co/v1/runs/run-1/deploy',
    ]);
    for (const call of sent) expect(call.init?.redirect).toBe('error');
    expect(sent[0]?.init?.headers).toEqual({ accept: 'application/json' });
    expect(sent[2]?.init).toMatchObject({ method: 'POST', body: '{"dryRun":true,"prompt":"x"}' });
  });
});

/**
 * scripts/phase0-probe.ts reads the real key when it loads, so it is never imported here.
 * These checks read its source as text. They pin the order of the guard in `send`: the URL
 * is built first, and the rules are applied to that URL.
 */
describe('phase 0 probe guard (source check, the script is never loaded)', () => {
  const source = readFileSync(new URL('./phase0-probe.ts', import.meta.url), 'utf8');
  /** The text of one top-level function, from its first line to the closing brace in column 0. */
  function body(name: string): string {
    const start = source.search(new RegExp(`^(async )?function ${name}\\(`, 'm'));
    expect(start, name).toBeGreaterThanOrEqual(0);
    const end = source.indexOf('\n}\n', start);
    expect(end, name).toBeGreaterThan(start);
    return source.slice(start, end + 2);
  }

  it('send builds and checks the URL through checkedUrl and never checks the path text itself', () => {
    const send = body('send');
    expect(send).toContain('const url = checkedUrl(method, host, pathname, options.body);');
    expect(send).not.toContain('assertSafe(');
    expect(send).not.toContain('new URL(host + pathname)');
    // The request is made with that URL and no other.
    expect(send).toMatch(/await fetch\(url, \{/);
    expect(send).toContain("redirect: 'error'");
    // Nothing else in the script sends a request.
    expect(source.match(/\bfetch\(/g)).toHaveLength(1);
  });

  it('checkedUrl refuses a path that the URL parser would change, then applies the rules to the URL', () => {
    const guard = body('checkedUrl');
    const at = (text: string): number => {
      const index = guard.indexOf(text);
      expect(index, text).toBeGreaterThanOrEqual(0);
      return index;
    };
    const built = at('url = new URL(host + pathname);');
    const rules = at('assertSafe(method, host, url.pathname, body);');
    // Every check comes before the rules, and the rules come after the URL is built.
    expect(at("if (!pathname.startsWith('/'))")).toBeLessThan(built);
    expect(at("if (pathname.includes('\\\\'))")).toBeLessThan(built);
    expect(at('url.origin !== host')).toBeGreaterThan(built);
    expect(at('url.origin !== host')).toBeLessThan(rules);
    expect(at('const asked = pathname.split(/[?#]/)[0];')).toBeLessThan(rules);
    expect(at('if (url.pathname !== asked)')).toBeLessThan(rules);
    expect(built).toBeLessThan(rules);
    // The rules never see the path text that was passed in.
    expect(guard).not.toContain('assertSafe(method, host, pathname');
    expect(guard.match(/assertSafe\(/g)).toHaveLength(1);
    // Each failed check stops the request.
    expect(guard.match(/throw new Error\(/g)?.length).toBeGreaterThanOrEqual(6);
    expect(guard.trimEnd().endsWith('return url;\n}')).toBe(true);
  });

  it('assertSafe still holds the host, deny list, method and dry-run rules', () => {
    const rules = body('assertSafe');
    expect(rules).toContain('if (host !== PLATFORM && host !== FLASH)');
    expect(rules).toContain('forbiddenReason(method, pathname)');
    expect(rules).toContain("if (method !== 'POST') throw new Error(");
    expect(rules).toContain('entry.host === host && entry.pattern.test(pathname)');
    expect(rules).toContain('if (body?.[rule.flag] !== true)');
  });
});
