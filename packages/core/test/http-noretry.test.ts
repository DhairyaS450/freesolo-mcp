import { describe, expect, it } from 'vitest';
import { HttpClient } from '../src/client/http.js';
import { ROUTES } from '../src/client/routes.js';

describe('HttpClient noRetry', () => {
  it('sends a GET once when noRetry is set, and retries it otherwise', async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return new Response('busy', { status: 503 });
    }) as typeof fetch;
    const client = new HttpClient({
      baseUrl: 'https://api.freesolo.co',
      backend: 'platform',
      apiKey: 'fslo_test_0000000000000000000000000000',
      fetch: fetchImpl,
      sleep: async () => {},
      userAgent: 'freesolo-mcp-test',
    });
    await expect(client.request(ROUTES.listJobs, { noRetry: true })).rejects.toThrow();
    expect(calls).toBe(1);
    calls = 0;
    await expect(client.request(ROUTES.listJobs)).rejects.toThrow();
    expect(calls).toBeGreaterThan(1);
  });
});
