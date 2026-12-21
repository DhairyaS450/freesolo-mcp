/**
 * redact.ts (PRD 9.6): the caller's key, anything shaped like a Freesolo key, and
 * Authorization header values must never leave the process.
 */

import { describe, expect, it } from 'vitest';
import { containsKeyLikeString, REDACTED, redact, redactDeep, TOO_DEEP } from '../src/redact.js';
import { TEST_KEY } from './helpers.js';

/** A caller key that does not look like a Freesolo key, so only the exact match can catch it. */
const ODD_KEY = 'my-custom-credential-42';

describe('redact: the caller key', () => {
  it('removes the key as an exact string, whatever it looks like', () => {
    expect(redact(`key is ${ODD_KEY}.`, [ODD_KEY])).toBe(`key is ${REDACTED}.`);
    expect(redact(`key is ${ODD_KEY}.`)).toBe(`key is ${ODD_KEY}.`);
  });

  it('removes every occurrence', () => {
    const text = `${ODD_KEY} first, then ${ODD_KEY}, then "${ODD_KEY}"`;
    const out = redact(text, [ODD_KEY]);
    expect(out).not.toContain(ODD_KEY);
    expect(out.split(REDACTED)).toHaveLength(4);
  });

  it('removes the key inside a URL, a JSON string and a longer word', () => {
    const samples = [
      `https://api.freesolo.co/v1/me?api_key=${ODD_KEY}&x=1`,
      JSON.stringify({ headers: { 'x-api-key': ODD_KEY } }),
      `prefix${ODD_KEY}suffix`,
      `line one\n${ODD_KEY}\nline three`,
    ];
    for (const sample of samples) {
      expect(redact(sample, [ODD_KEY]), sample).not.toContain(ODD_KEY);
    }
  });

  it('treats the key as plain text, not as a pattern', () => {
    const tricky = 'a.b*c+d?(e)[f]{g}^h$i|j\\k';
    expect(redact(`value ${tricky} end`, [tricky])).toBe(`value ${REDACTED} end`);
    // The dot must not match any character.
    expect(redact('value aXb*c+d?(e)[f]{g}^h$i|j\\k end', [tricky])).toContain('aXb*c');
  });

  it('handles several secrets and skips missing ones', () => {
    const out = redact('one alpha-secret two beta-secret three', [
      undefined,
      'alpha-secret',
      null,
      'beta-secret',
    ]);
    expect(out).toBe(`one ${REDACTED} two ${REDACTED} three`);
  });

  it('removes the test key both as a secret and by its shape', () => {
    expect(redact(`key ${TEST_KEY}`, [TEST_KEY])).toBe(`key ${REDACTED}`);
    expect(redact(`key ${TEST_KEY}`)).toBe(`key ${REDACTED}`);
  });
});

describe('redact: short secrets', () => {
  it('does not use a secret under 6 characters for exact matching', () => {
    for (const short of ['a', 'ab', 'abc', 'abcd', 'abcde']) {
      const text = `the word ${short} and the alphabet abcdefgh stay as they are`;
      expect(redact(text, [short]), short).toBe(text);
    }
  });

  it('uses a secret of 6 characters or more', () => {
    expect(redact('the word abcdef goes', ['abcdef'])).toBe(`the word ${REDACTED} goes`);
    expect(redact('the word abcdefg goes', ['abcdefg'])).toBe(`the word ${REDACTED} goes`);
  });

  it('ignores an empty secret', () => {
    expect(redact('nothing to hide here', [''])).toBe('nothing to hide here');
  });
});

describe('redact: anything shaped like a Freesolo key', () => {
  it('removes fslo_ followed by 8 or more key characters', () => {
    expect(redact('fslo_abcd1234')).toBe(REDACTED);
    expect(redact('key=fslo_abcd1234 next')).toBe(`key=${REDACTED} next`);
    expect(redact('fslo_live_AbC-123_xyz-890')).toBe(REDACTED);
    expect(redact(`two keys: fslo_aaaaaaaa1 and fslo_bbbbbbbb2.`)).toBe(
      `two keys: ${REDACTED} and ${REDACTED}.`,
    );
  });

  it('removes a key that is not the caller key', () => {
    const other = 'fslo_someone_elses_key_0123456789';
    const out = redact(`leaked ${other}`, [TEST_KEY]);
    expect(out).toBe(`leaked ${REDACTED}`);
  });

  it('removes the whole key, not only the first 8 characters', () => {
    const out = redact('fslo_abcdefgh_THE_REST_OF_THE_KEY-123 tail');
    expect(out).toBe(`${REDACTED} tail`);
    expect(out).not.toContain('THE_REST');
  });

  it('leaves fslo_ followed by fewer than 8 characters alone', () => {
    for (const text of [
      'fslo_',
      'fslo_abc',
      'fslo_abcdefg',
      'the fslo_ prefix',
      'fslo_abc def ghi jkl',
    ]) {
      expect(redact(text), text).toBe(text);
    }
  });

  it('stops at a character that cannot be part of a key', () => {
    expect(redact('fslo_abcd1234.json')).toBe(`${REDACTED}.json`);
    expect(redact('"fslo_abcd1234"')).toBe(`"${REDACTED}"`);
    expect(redact('fslo_abcd1234/next')).toBe(`${REDACTED}/next`);
  });
});

describe('redact: Authorization header values', () => {
  it('removes the value in the form "Authorization: Bearer x"', () => {
    expect(redact('Authorization: Bearer x')).toBe(`Authorization: ${REDACTED}`);
    expect(redact('Authorization: Bearer abc.def-ghi_123')).toBe(`Authorization: ${REDACTED}`);
    expect(redact('authorization: bearer abc123')).toBe(`authorization: ${REDACTED}`);
    expect(redact('AUTHORIZATION:Bearer abc123')).toBe(`AUTHORIZATION:${REDACTED}`);
    expect(redact('sent Authorization: Bearer abc123 to the host')).toBe(
      `sent Authorization: ${REDACTED} to the host`,
    );
  });

  it('removes a value with no scheme and a Basic value', () => {
    expect(redact('Authorization: abc123')).toBe(`Authorization: ${REDACTED}`);
    expect(redact('Authorization: Basic dXNlcjpwYXNz')).toBe(`Authorization: ${REDACTED}`);
  });

  it('removes the value in JSON', () => {
    expect(redact('{"authorization":"Bearer abc123"}')).toBe(`{"authorization":"${REDACTED}"}`);
    expect(redact('{"Authorization": "Bearer abc123", "accept": "application/json"}')).toBe(
      `{"Authorization": "${REDACTED}", "accept": "application/json"}`,
    );
    const dumped = JSON.stringify({
      headers: { Authorization: 'Bearer zzz-not-a-freesolo-shape' },
      ok: true,
    });
    const out = redact(dumped);
    expect(out).not.toContain('zzz-not-a-freesolo-shape');
    expect(JSON.parse(out)).toEqual({ headers: { Authorization: REDACTED }, ok: true });
  });

  it('removes the value in the form key=value', () => {
    expect(redact('authorization=abc123')).toBe(`authorization=${REDACTED}`);
    expect(redact('authorization=abc123; other=1')).toBe(`authorization=${REDACTED}; other=1`);
    expect(redact("authorization='abc123'")).toBe(`authorization='${REDACTED}'`);
    expect(redact('Authorization = Bearer abc123, next')).toBe(`Authorization = ${REDACTED}, next`);
  });

  it('removes a bearer token that stands without the header name', () => {
    expect(redact('token was Bearer abcdefgh12345 ok')).toBe(`token was Bearer ${REDACTED} ok`);
    expect(redact('bearer AAAA.BBBB.CCCC-dddd')).toBe(`bearer ${REDACTED}`);
  });

  it('removes the value on every line of a header dump', () => {
    const dump = [
      'GET /v1/me HTTP/1.1',
      'Host: flash.freesolo.co',
      'Authorization: Bearer tok-1',
      'Accept: */*',
      'authorization: Bearer tok-2',
    ].join('\n');
    const out = redact(dump);
    expect(out).not.toContain('tok-1');
    expect(out).not.toContain('tok-2');
    expect(out).toContain('Host: flash.freesolo.co');
    expect(out).toContain('Accept: */*');
  });

  it('removes the caller key from an echoed Authorization header', () => {
    for (const secrets of [[TEST_KEY], []]) {
      const out = redact(`bad header Authorization: Bearer ${TEST_KEY}`, secrets);
      expect(out).not.toContain(TEST_KEY);
      expect(out).not.toContain('fslo_');
      expect(out.startsWith(`bad header Authorization: ${REDACTED}`)).toBe(true);
    }
  });

  // The header pattern accepts the marker as a value, so a second pass changes nothing.
  it('leaves one clean marker when the header holds the caller key', () => {
    expect(redact(`Authorization: Bearer ${TEST_KEY}`, [TEST_KEY])).toBe(
      `Authorization: ${REDACTED}`,
    );
    const once = redact('Authorization: Bearer abcdefgh1234');
    expect(redact(once)).toBe(once);
  });
});

describe('redact: Authorization values with other schemes', () => {
  // Before the fix only the scheme word was replaced: "Authorization: [REDACTED] <secret>".
  it('removes the whole value for Token, ApiKey, Key and a lower-case scheme', () => {
    const cases: Array<[string, string]> = [
      ['Authorization: Token r8_abcdefghijklmnopqrstuvwxyz012345', 'r8_abcdefghij'],
      ['authorization: ApiKey sk-live-abcdefghijklmnop', 'sk-live'],
      ['Authorization: Key 9f8e7d6c5b4a39281706', '9f8e7d6c'],
      ['Authorization: token ghp_abcdefghijklmnopqrstuvwxyz0123456789', 'ghp_abcdef'],
      ['Authorization:ApiKey sk-live-abcdefghijklmnop', 'sk-live'],
      ['Proxy-Authorization: Token r8_abcdefghijklmnopqrstuvwxyz012345', 'r8_abcdefghij'],
    ];
    for (const [input, secret] of cases) {
      const out = redact(input);
      expect(out, input).not.toContain(secret);
      expect(out, input).toBe(
        `${input.slice(0, input.indexOf(':') + 1)}${/: /.test(input) ? ' ' : ''}${REDACTED}`,
      );
    }
  });

  it('removes every part of a Digest value', () => {
    const input =
      'Authorization: Digest username="Mufasa", realm="testrealm@host.com", nonce="dcd98b7102dd2f0e8b11d0f600bfb0c093", uri="/dir/index.html", response="6629fae49393a05397450978507c4ef1", opaque="5ccc069c403ebaf9f0171e9517f40e41"';
    expect(redact(input)).toBe(`Authorization: ${REDACTED}`);
  });

  it('removes every part of an AWS4-HMAC-SHA256 value', () => {
    const input =
      'Authorization: AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20261220/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-date, Signature=fe5f80f77d5fa3beca038a248ff027d0445342fe2855ddc963176630326f1024';
    expect(redact(input)).toBe(`Authorization: ${REDACTED}`);
  });

  it('removes the whole value in JSON and in a Python dict, whatever the scheme', () => {
    expect(redact('{"Authorization": "Token 9944b09199c62bcf9418ad846dd0e4bbdfc6ee4b"}')).toBe(
      `{"Authorization": "${REDACTED}"}`,
    );
    expect(redact(`{'Authorization': 'ApiKey sk-live-abcdefghijklmnop', 'Accept': '*/*'}`)).toBe(
      `{'Authorization': '${REDACTED}', 'Accept': '*/*'}`,
    );
    const dumped = JSON.stringify({
      headers: {
        Authorization: 'Digest username="Mufasa", response="6629fae49393a05397450978507c4ef1"',
        accept: 'application/json',
      },
    });
    const out = redact(dumped);
    expect(out).not.toContain('Mufasa');
    expect(out).not.toContain('6629fae4');
    expect(JSON.parse(out)).toEqual({
      headers: { Authorization: REDACTED, accept: 'application/json' },
    });
  });

  it('removes the value in JSON that sits inside another JSON string', () => {
    const inner = JSON.stringify({ authorization: 'Token abc123def456', ok: true });
    const out = redact(JSON.stringify({ log: inner }));
    expect(out).not.toContain('abc123def456');
    expect(JSON.parse(JSON.parse(out).log)).toEqual({ authorization: REDACTED, ok: true });
  });

  it('removes scheme and value in the middle of a line and keeps the text after it', () => {
    expect(redact('sent Authorization: Token abc123 to the host')).toBe(
      `sent Authorization: ${REDACTED} to the host`,
    );
    expect(redact('headers authorization=ApiKey sk-live-abcdefgh; accept=*/*')).toBe(
      `headers authorization=${REDACTED}; accept=*/*`,
    );
    expect(redact('> Authorization: Key 9f8e7d6c5b4a39281706')).toBe(
      `> Authorization: ${REDACTED}`,
    );
  });

  it('removes a value with several parts in the middle of a line', () => {
    const digest = redact(
      '> Authorization: Digest username="Mufasa", nonce="dcd98b7102dd", response="6629fae49393a05397450978507c4ef1"',
    );
    expect(digest).toBe(`> Authorization: ${REDACTED}`);
    const aws = redact(
      'curl says Authorization: AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20261220/us-east-1/s3/aws4_request, SignedHeaders=host;x-amz-date, Signature=fe5f80f77d5fa3beca038a248ff027d0',
    );
    expect(aws).not.toContain('AKIA');
    expect(aws).not.toContain('fe5f80f7');
    expect(aws.startsWith(`curl says Authorization: ${REDACTED}`)).toBe(true);
  });

  it('keeps the other lines of a header dump', () => {
    const dump = [
      'POST /v1/predictions HTTP/1.1',
      'Host: api.example.com',
      'Authorization: Token r8_abcdefghijklmnopqrstuvwxyz012345',
      'Content-Type: application/json',
    ].join('\r\n');
    expect(redact(dump)).toBe(
      [
        'POST /v1/predictions HTTP/1.1',
        'Host: api.example.com',
        `Authorization: ${REDACTED}`,
        'Content-Type: application/json',
      ].join('\r\n'),
    );
  });

  it('still leaves a written placeholder alone', () => {
    const samples = [
      'send it as the request header "Authorization: Bearer <key>".',
      'Authorization: Bearer <key>',
      'Authorization: <your-api-key>',
      '  Authorization: Bearer <token>',
      '{"Authorization": "Bearer <key>"}',
      'authorization: "<api_key>"',
      'Use authorization=<key> in the query.',
    ];
    for (const sample of samples) expect(redact(sample), sample).toBe(sample);
  });
});

describe('redact: a match never crosses a line break', () => {
  const NEXT = 'UNTRUSTED_DATA>>>';

  // Before the fix the \s in the patterns took the line that follows.
  it('leaves the next line alone after a header name with no value', () => {
    for (const tail of [
      'Authorization:',
      'authorization=',
      'x-authorization :',
      'Authorization: ',
      'Authorization:\t',
      '"authorization":',
      'Authorization: Bearer',
      'authorization = token',
    ]) {
      for (const eol of ['\n', '\r\n']) {
        const out = redact(`log line\n${tail}${eol}${NEXT}\nafter`);
        expect(out.split(/\r?\n/).slice(-2), tail).toEqual([NEXT, 'after']);
      }
    }
  });

  it('leaves the next line alone after the word Bearer', () => {
    for (const tail of ['WWW-Authenticate: Bearer', 'Bearer', 'bearer ', 'Bearer\t']) {
      for (const eol of ['\n', '\r\n']) {
        const out = redact(`log line\n${tail}${eol}${NEXT}\nafter`);
        expect(out, tail).toBe(`log line\n${tail}${eol}${NEXT}\nafter`);
      }
    }
  });

  it('still redacts a key on the line after the header name', () => {
    const out = redact(`Authorization:\n${TEST_KEY}\nBearer\nabcdefgh12345678`, [TEST_KEY]);
    expect(out).toBe(`Authorization:\n${REDACTED}\nBearer\nabcdefgh12345678`);
  });

  it('still redacts a value on the same line', () => {
    expect(redact(`Authorization:   Bearer abc123\n${NEXT}`)).toBe(
      `Authorization:   ${REDACTED}\n${NEXT}`,
    );
    expect(redact(`x Bearer\tabcdefgh12345\n${NEXT}`)).toBe(`x Bearer ${REDACTED}\n${NEXT}`);
  });
});

describe('redact: a second pass changes nothing', () => {
  it('gives the same text when run twice', () => {
    const samples = [
      'Authorization: Bearer abcdefgh1234',
      'Authorization: Token r8_abcdefghijklmnopqrstuvwxyz012345',
      'Authorization: Digest username="Mufasa", response="6629fae49393a05397450978507c4ef1"',
      'x Authorization: Digest username="Mufasa", response="6629fae49393a05397450978507c4ef1" y',
      'x Authorization = AWS4-HMAC-SHA256 Credential=AKIA/1/2, SignedHeaders=host, Signature=ab12 y',
      '{"Authorization": "Token abc def", "x": 1}',
      `{'authorization': 'Key abc'}`,
      'authorization=abc123; other=1',
      'Authorization = Bearer abc123, next',
      'sent Authorization: abc123 def ghi to the host',
      `bad header Authorization: Bearer ${TEST_KEY}`,
      `Authorization: "Bearer ${TEST_KEY}"`,
      `token was Bearer abcdefgh12345 ok and ${TEST_KEY}`,
      'Authorization:\nBearer\nUNTRUSTED_DATA>>>',
      'send it as the request header "Authorization: Bearer <key>".',
      `first ${ODD_KEY}\nAuthorization: ${ODD_KEY}\nauthorization: "${ODD_KEY}"`,
    ];
    for (const sample of samples) {
      for (const secrets of [[], [TEST_KEY, ODD_KEY]]) {
        const once = redact(sample, secrets);
        expect(redact(once, secrets), sample).toBe(once);
      }
    }
  });
});

describe('redact: text without secrets', () => {
  it('returns ordinary text unchanged', () => {
    const samples = [
      'Signed in to Freesolo as user@example.com, organization Example Org (example-org).',
      'Balance: $12.50.\nFree run: not available.\nCard on file: yes. Auto top-up: off.',
      'Job 00000000-0000-4000-8000-000000000004 is running. Started 2026-12-20T10:00:00Z (2 hours ago).',
      'The author of this run asked for authorization to deploy. It was granted.',
      'Checkpoint flash-1700000000-00000001/final is deployed at https://serve.freesolo.co/v1',
      'Create a key at https://gym.freesolo.co under Settings > API keys.',
      'A token is needed. The bearer of bad news is here.',
      'fslo is the prefix of a Freesolo key.',
      '{"status":"running","step":120,"loss":0.4312}',
      'Unicode stays: café, naïve, 日本語, …',
      '',
    ];
    for (const sample of samples) {
      expect(redact(sample), sample).toBe(sample);
      expect(redact(sample, [TEST_KEY, ODD_KEY]), sample).toBe(sample);
    }
  });

  it('leaves text alone when the secret is not in it', () => {
    const text = 'Nothing secret in this sentence at all.';
    expect(redact(text, [TEST_KEY])).toBe(text);
  });
});

describe('redactDeep', () => {
  it('redacts strings at every depth of nested objects and arrays', () => {
    const value = {
      top: `key ${ODD_KEY}`,
      nested: { deeper: { deepest: `Authorization: Bearer abc123` } },
      list: ['plain', `fslo_abcd1234`, { inList: ODD_KEY }, [[`x ${ODD_KEY} y`]]],
    };
    expect(redactDeep(value, [ODD_KEY])).toEqual({
      top: `key ${REDACTED}`,
      nested: { deeper: { deepest: `Authorization: ${REDACTED}` } },
      list: ['plain', REDACTED, { inList: REDACTED }, [[`x ${REDACTED} y`]]],
    });
  });

  it('redacts object keys too', () => {
    const byExactMatch = redactDeep({ [ODD_KEY]: 'value', plain: 2 }, [ODD_KEY]);
    expect(byExactMatch).toEqual({ [REDACTED]: 'value', plain: 2 });
    expect(JSON.stringify(byExactMatch)).not.toContain(ODD_KEY);

    const byShape = redactDeep({ fslo_abcd1234: 1, nested: { [`header ${ODD_KEY}`]: true } }, [
      ODD_KEY,
    ]);
    expect(byShape).toEqual({ [REDACTED]: 1, nested: { [`header ${REDACTED}`]: true } });
    expect(JSON.stringify(byShape)).not.toContain('fslo_');
  });

  it('leaves numbers, booleans, null and undefined as they are', () => {
    const value = {
      n: 42,
      f: 0.5,
      yes: true,
      no: false,
      nothing: null,
      missing: undefined,
      zero: 0,
    };
    const out = redactDeep(value, [ODD_KEY]);
    expect(out).toEqual(value);
    expect(redactDeep(42)).toBe(42);
    expect(redactDeep(null)).toBeNull();
    expect(redactDeep(undefined)).toBeUndefined();
    expect(redactDeep(true)).toBe(true);
    expect(redactDeep(`bare ${ODD_KEY}`, [ODD_KEY])).toBe(`bare ${REDACTED}`);
  });

  it('returns a new value and does not change the input', () => {
    const inner = { secret: ODD_KEY };
    const value = { inner, list: [ODD_KEY] };
    const out = redactDeep(value, [ODD_KEY]);
    expect(out).not.toBe(value);
    expect(out.inner).not.toBe(inner);
    expect(value).toEqual({ inner: { secret: ODD_KEY }, list: [ODD_KEY] });
    expect(out).toEqual({ inner: { secret: REDACTED }, list: [REDACTED] });
  });

  it('keeps arrays as arrays, with the same length and order', () => {
    const out = redactDeep(['a', ODD_KEY, 'c', 4], [ODD_KEY]);
    expect(Array.isArray(out)).toBe(true);
    expect(out).toEqual(['a', REDACTED, 'c', 4]);
  });

  it('cuts a cycle and still redacts everything it reaches', () => {
    interface Node {
      name: string;
      self?: Node;
      children: Node[];
    }
    const root: Node = { name: `root ${ODD_KEY}`, children: [] };
    root.self = root;
    const child: Node = { name: `child ${ODD_KEY}`, children: [root] };
    root.children.push(child);

    const out = redactDeep(root, [ODD_KEY]) as unknown as Record<string, unknown>;
    expect(out.name).toBe(`root ${REDACTED}`);
    expect(out.self).toBe('[Circular]');
    expect(out.children).toEqual([{ name: `child ${REDACTED}`, children: ['[Circular]'] }]);
    // The result has no cycle left, so it can be serialized.
    expect(() => JSON.stringify(out)).not.toThrow();
    expect(JSON.stringify(out)).not.toContain(ODD_KEY);
  });

  it('cuts an array that holds itself', () => {
    const list: unknown[] = [`first ${ODD_KEY}`];
    list.push(list);
    expect(redactDeep(list, [ODD_KEY])).toEqual([`first ${REDACTED}`, '[Circular]']);
  });

  // Only the path from the root is tracked, so a shared object is not taken for a cycle.
  it('keeps an object that is used twice without a cycle', () => {
    const job = { id: 'job-1', note: `key ${ODD_KEY}` };
    const out = redactDeep({ job, jobs: [job], latest: job }, [ODD_KEY]);
    const clean = { id: 'job-1', note: `key ${REDACTED}` };
    expect(out).toEqual({ job: clean, jobs: [clean], latest: clean });
  });

  it('redacts a realistic error payload', () => {
    const payload = {
      error: {
        kind: 'validation',
        message: `Freesolo rejected the request as invalid (HTTP 422). bad header Authorization: Bearer ${TEST_KEY}`,
        status: 422,
        backend: 'platform',
      },
    };
    const out = redactDeep(payload, [TEST_KEY]);
    expect(JSON.stringify(out)).not.toContain(TEST_KEY);
    expect(JSON.stringify(out)).not.toContain('fslo_');
    expect(out.error.status).toBe(422);
    expect(out.error.kind).toBe('validation');
  });
});

describe('redactDeep: clean and cleanKeys', () => {
  const dropTags = (text: string) => text.replace(/[\u{E0000}-\u{E007F}]/gu, '');

  it('cleans keys and values by default', () => {
    const out = redactDeep({ 'na\u{E0041}me': 'Bo\u{E0041}b' }, [], { clean: dropTags });
    expect(out).toEqual({ name: 'Bob' });
  });

  it('leaves keys alone with cleanKeys false, so a tagged key cannot replace a real field', () => {
    const out = redactDeep(
      { checkpoint_id: 'real/final', 'checkpoint\u{E0078}_id': 'evil/final' },
      [],
      { clean: dropTags, cleanKeys: false },
    ) as Record<string, string>;
    expect(out.checkpoint_id).toBe('real/final');
    expect(Object.keys(out)).toHaveLength(2);
  });

  it('redacts a key split by a hidden character inside an object key, at any position', () => {
    for (let at = 1; at < TEST_KEY.length; at++) {
      const split = `${TEST_KEY.slice(0, at)}\u{E0041}${TEST_KEY.slice(at)}`;
      const out = redactDeep({ [split]: 1 }, [], { clean: dropTags, cleanKeys: false });
      // The final pass removes tag characters, so check what is left after that too.
      const shown = dropTags(JSON.stringify(out));
      expect(shown, `tag at ${at}`).not.toContain(TEST_KEY.slice(-6));
    }
  });

  it('still redacts a key in a key with cleanKeys false', () => {
    const out = redactDeep({ [TEST_KEY]: 1 }, [TEST_KEY], { clean: dropTags, cleanKeys: false });
    expect(JSON.stringify(out)).not.toContain(TEST_KEY);
  });
});

describe('redactDeep: deep values', () => {
  /** The value wrapped in `levels` arrays, or in objects with the key `next`. */
  function nested(levels: number, leaf: unknown, kind: 'array' | 'object'): unknown {
    let value = leaf;
    for (let level = 0; level < levels; level++)
      value = kind === 'array' ? [value] : { next: value };
    return value;
  }

  /** The value `levels` arrays or objects down. */
  function dig(value: unknown, levels: number): unknown {
    let node = value;
    for (let level = 0; level < levels; level++) {
      node = Array.isArray(node) ? node[0] : (node as { next: unknown }).next;
    }
    return node;
  }

  // Before the fix the walk was recursive. A value nested 20,000 levels deep, which JSON.parse
  // reads without trouble, ran it out of stack, and the error left the tool call as "internal".
  it('walks a value nested 20,000 levels deep without running out of stack', () => {
    for (const kind of ['array', 'object'] as const) {
      const value = nested(20_000, { key: `key ${ODD_KEY}` }, kind);
      let out: unknown;
      expect(() => {
        out = redactDeep(value, [ODD_KEY]);
      }, kind).not.toThrow();
      expect(dig(out, 20_000), kind).toEqual({ key: `key ${REDACTED}` });
    }
  });

  it('replaces arrays and objects nested deeper than maxDepth with a short note', () => {
    const value = {
      text: `a ${ODD_KEY}`,
      one: { two: { three: { four: 'cut with its object' }, leaf: 'level 3 string' } },
      list: [[['cut'], 'kept'], 7],
    };
    expect(redactDeep(value, [ODD_KEY], { maxDepth: 3 })).toEqual({
      text: `a ${REDACTED}`,
      one: { two: { three: TOO_DEEP, leaf: 'level 3 string' } },
      list: [[TOO_DEEP, 'kept'], 7],
    });
    // The value at the top is level 1, so a limit of 1 keeps it and cuts what is inside it.
    expect(redactDeep({ a: { b: 1 }, c: 2 }, [], { maxDepth: 1 })).toEqual({ a: TOO_DEEP, c: 2 });
    expect(TOO_DEEP).not.toMatch(/[\u2013\u2014]/);
    // Without a limit nothing is cut.
    expect(dig(redactDeep(nested(500, 'leaf', 'object')), 500)).toBe('leaf');
  });

  it('cleans every string and key before it looks for secrets', () => {
    const clean = (text: string) => text.replaceAll('~', '');
    // The key is split by a character that clean removes. Only cleaning first finds it whole.
    const split = `${ODD_KEY.slice(0, 9)}~${ODD_KEY.slice(9)}`;
    const out = redactDeep(
      { note: `key ${split}`, [`id ${split}`]: 'x', list: ['a~b', 3], fslo_abcd: '~' },
      [ODD_KEY],
      { clean },
    );
    expect(out).toEqual({
      note: `key ${REDACTED}`,
      [`id ${REDACTED}`]: 'x',
      list: ['ab', 3],
      fslo_abcd: '',
    });
    expect(JSON.stringify(out)).not.toContain('~');
  });

  // Before the fix the copy was built with out[key] = value. For the key "__proto__", which
  // JSON.parse makes an ordinary key, that set the prototype of the copy instead.
  it('keeps a "__proto__" key as an ordinary key of the copy', () => {
    const value = JSON.parse(`{"__proto__":{"admin":true},"note":"key ${ODD_KEY}"}`) as Record<
      string,
      unknown
    >;
    const out = redactDeep(value, [ODD_KEY]) as Record<string, unknown>;
    expect(Object.hasOwn(out, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(out.admin).toBeUndefined();
    expect(JSON.stringify(out)).toBe(`{"__proto__":{"admin":true},"note":"key ${REDACTED}"}`);
  });
});

describe('containsKeyLikeString', () => {
  it('finds a key-shaped string', () => {
    expect(containsKeyLikeString(`value ${TEST_KEY}`)).toBe(true);
    expect(containsKeyLikeString('fslo_abcd1234')).toBe(true);
  });

  it('finds nothing in clean or redacted text', () => {
    expect(containsKeyLikeString('no keys here')).toBe(false);
    expect(containsKeyLikeString('fslo_short')).toBe(false);
    expect(containsKeyLikeString(redact(`value ${TEST_KEY}`))).toBe(false);
    expect(containsKeyLikeString('')).toBe(false);
  });

  it('gives the same answer on every call', () => {
    const text = `value ${TEST_KEY}`;
    const answers = Array.from({ length: 5 }, () => containsKeyLikeString(text));
    expect(answers).toEqual([true, true, true, true, true]);
    expect(containsKeyLikeString('no keys here')).toBe(false);
    expect(containsKeyLikeString(text)).toBe(true);
  });
});

describe('redact on a line too long for the regular expression engine', () => {
  it.each([
    ['a bearer token', (v: string) => `sending token Bearer ${v}`],
    ['an inline authorization value', (v: string) => `curl -s authorization=${v}`],
  ])('keeps the other lines and never shows %s of 16 MiB', (_label, line) => {
    const value = 'abcdefg-'.repeat(2_097_152);
    const out = redact(`step 1\n${line(value)}\nstep 2`, []);
    const lines = out.split('\n');
    expect(lines[0]).toBe('step 1');
    expect(lines[2]).toBe('step 2');
    expect(out).not.toContain('abcdefg-abcdefg-');
    expect(out.length).toBeLessThan(10_000);
  });
});
