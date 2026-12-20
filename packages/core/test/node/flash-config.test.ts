/**
 * Key lookup for the local server (PRD 8.1). Every test passes its own env object and a
 * temp folder as the home folder, so the real environment and the real home folder are
 * never read. The keys below are made up.
 */

import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { flashConfigPath, readFlashCliKey, resolveApiKey } from '../../src/node/flash-config.js';

const ENV_KEY = 'fslo_test_env_key_0123456789abcdef';
const FILE_KEY = 'fslo_test_file_key_0123456789abcdef';
const OTHER_KEY = 'fslo_test_other_key_0123456789abcdef';

let home: string;

beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), 'freesolo-mcp-home-'));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

/** Write `<dir>/config.json`. A string is written as is, anything else as JSON. */
async function writeConfig(dir: string, content: unknown): Promise<string> {
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, 'config.json');
  await writeFile(file, typeof content === 'string' ? content : JSON.stringify(content));
  return file;
}

/** The folder the Flash CLI uses by default, under the temp home. */
const defaultDir = () => path.join(home, '.flash');

describe('flashConfigPath', () => {
  it('is .flash/config.json under the home folder by default', () => {
    expect(flashConfigPath({}, home)).toBe(path.join(home, '.flash', 'config.json'));
  });

  it('uses FLASH_DATA_DIR instead of the home folder when it is set', () => {
    const dataDir = path.join(home, 'custom-flash');
    expect(flashConfigPath({ FLASH_DATA_DIR: dataDir }, home)).toBe(
      path.join(dataDir, 'config.json'),
    );
  });

  it('trims FLASH_DATA_DIR', () => {
    const dataDir = path.join(home, 'custom-flash');
    expect(flashConfigPath({ FLASH_DATA_DIR: `  ${dataDir}\n` }, home)).toBe(
      path.join(dataDir, 'config.json'),
    );
  });

  it('falls back to the home folder when FLASH_DATA_DIR is blank', () => {
    for (const blank of ['', '   ', '\n']) {
      expect(flashConfigPath({ FLASH_DATA_DIR: blank }, home)).toBe(
        path.join(home, '.flash', 'config.json'),
      );
    }
  });
});

describe('resolveApiKey', () => {
  it('uses FREESOLO_API_KEY when it is set', async () => {
    expect(await resolveApiKey({ FREESOLO_API_KEY: ENV_KEY }, home)).toEqual({
      key: ENV_KEY,
      source: 'env',
    });
  });

  it('prefers FREESOLO_API_KEY over a saved Flash CLI login', async () => {
    await writeConfig(defaultDir(), { api_key: FILE_KEY });
    expect(await resolveApiKey({ FREESOLO_API_KEY: ENV_KEY }, home)).toEqual({
      key: ENV_KEY,
      source: 'env',
    });
  });

  it('prefers FREESOLO_API_KEY over a login in FLASH_DATA_DIR too', async () => {
    const dataDir = path.join(home, 'custom-flash');
    await writeConfig(dataDir, { api_key: FILE_KEY });
    expect(
      await resolveApiKey({ FREESOLO_API_KEY: ENV_KEY, FLASH_DATA_DIR: dataDir }, home),
    ).toEqual({
      key: ENV_KEY,
      source: 'env',
    });
  });

  it('uses the saved Flash CLI login when the env var is missing', async () => {
    await writeConfig(defaultDir(), { api_key: FILE_KEY });
    expect(await resolveApiKey({}, home)).toEqual({ key: FILE_KEY, source: 'flash-cli-config' });
  });

  it('treats a blank env var as missing', async () => {
    await writeConfig(defaultDir(), { api_key: FILE_KEY });
    for (const blank of ['', '   ', '\t\n']) {
      expect(await resolveApiKey({ FREESOLO_API_KEY: blank }, home)).toEqual({
        key: FILE_KEY,
        source: 'flash-cli-config',
      });
    }
  });

  it('reads the login from FLASH_DATA_DIR when it is set', async () => {
    const dataDir = path.join(home, 'custom-flash');
    await writeConfig(dataDir, { api_key: FILE_KEY });
    // A different key in the default folder proves which folder was read.
    await writeConfig(defaultDir(), { api_key: OTHER_KEY });
    expect(await resolveApiKey({ FLASH_DATA_DIR: dataDir }, home)).toEqual({
      key: FILE_KEY,
      source: 'flash-cli-config',
    });
  });

  it('does not fall back to the home folder when FLASH_DATA_DIR has no login', async () => {
    const dataDir = path.join(home, 'empty-flash');
    await mkdir(dataDir);
    await writeConfig(defaultDir(), { api_key: OTHER_KEY });
    expect(await resolveApiKey({ FLASH_DATA_DIR: dataDir }, home)).toEqual({ source: 'none' });
  });

  it('gives source none when the file is missing', async () => {
    const result = await resolveApiKey({}, home);
    expect(result).toEqual({ source: 'none' });
    expect(result.key).toBeUndefined();
    expect('key' in result).toBe(false);
  });

  it('gives source none when the folder exists but the file does not', async () => {
    await mkdir(defaultDir());
    expect(await resolveApiKey({}, home)).toEqual({ source: 'none' });
  });

  it('gives source none when the home folder does not exist', async () => {
    expect(await resolveApiKey({}, path.join(home, 'no-such-user'))).toEqual({ source: 'none' });
  });

  it('gives source none for bad JSON', async () => {
    const broken = [
      '',
      '   ',
      '{',
      '{"api_key": ',
      `api_key=${FILE_KEY}`,
      `{'api_key': '${FILE_KEY}'}`,
    ];
    for (const content of broken) {
      await writeConfig(defaultDir(), content);
      expect(await resolveApiKey({}, home), JSON.stringify(content)).toEqual({ source: 'none' });
    }
  });

  it('gives source none for a file without api_key', async () => {
    const without: unknown[] = [
      {},
      { base_url: 'https://flash.freesolo.co' },
      { apiKey: FILE_KEY },
      { API_KEY: FILE_KEY },
      { auth: { api_key: FILE_KEY } },
    ];
    for (const content of without) {
      await writeConfig(defaultDir(), content);
      expect(await resolveApiKey({}, home), JSON.stringify(content)).toEqual({ source: 'none' });
    }
  });

  it('gives source none when api_key is not a usable string', async () => {
    const unusable: unknown[] = [
      { api_key: '' },
      { api_key: '   ' },
      { api_key: null },
      { api_key: 12345678 },
      { api_key: true },
      { api_key: [FILE_KEY] },
      { api_key: { value: FILE_KEY } },
    ];
    for (const content of unusable) {
      await writeConfig(defaultDir(), content);
      expect(await resolveApiKey({}, home), JSON.stringify(content)).toEqual({ source: 'none' });
    }
  });

  it('gives source none when the JSON is not an object', async () => {
    for (const content of [null, FILE_KEY, 42, true, [{ api_key: FILE_KEY }]]) {
      await writeConfig(defaultDir(), content);
      expect(await resolveApiKey({}, home), JSON.stringify(content)).toEqual({ source: 'none' });
    }
  });

  it('gives source none when config.json is a folder', async () => {
    await mkdir(path.join(defaultDir(), 'config.json'), { recursive: true });
    expect(await resolveApiKey({}, home)).toEqual({ source: 'none' });
  });

  it('trims whitespace around the env var', async () => {
    expect(await resolveApiKey({ FREESOLO_API_KEY: `  ${ENV_KEY}\n` }, home)).toEqual({
      key: ENV_KEY,
      source: 'env',
    });
  });

  it('trims whitespace around the saved key', async () => {
    await writeConfig(defaultDir(), { api_key: `\t${FILE_KEY} \n` });
    expect(await resolveApiKey({}, home)).toEqual({ key: FILE_KEY, source: 'flash-cli-config' });
  });

  it('reads only api_key and ignores the other fields of the file', async () => {
    await writeConfig(defaultDir(), {
      api_key: FILE_KEY,
      base_url: 'https://elsewhere.example.test',
      org_id: 'org-1',
    });
    expect(await resolveApiKey({}, home)).toStrictEqual({
      key: FILE_KEY,
      source: 'flash-cli-config',
    });
  });

  it('never writes to the config file or creates one', async () => {
    const pretty = `{\n  "api_key": "${FILE_KEY}",\n  "base_url": "https://flash.freesolo.co"\n}\n`;
    const file = await writeConfig(defaultDir(), pretty);
    await resolveApiKey({}, home);
    await resolveApiKey({ FREESOLO_API_KEY: ENV_KEY }, home);
    expect(await readFile(file, 'utf8')).toBe(pretty);
    expect(await readdir(defaultDir())).toEqual(['config.json']);

    const emptyHome = path.join(home, 'fresh-user');
    await mkdir(emptyHome);
    await resolveApiKey({}, emptyHome);
    expect(await readdir(emptyHome)).toEqual([]);
  });
});

describe('readFlashCliKey', () => {
  it('returns the saved key', async () => {
    await writeConfig(defaultDir(), { api_key: FILE_KEY });
    expect(await readFlashCliKey({}, home)).toBe(FILE_KEY);
  });

  it('returns the key from FLASH_DATA_DIR', async () => {
    const dataDir = path.join(home, 'custom-flash');
    await writeConfig(dataDir, { api_key: FILE_KEY });
    expect(await readFlashCliKey({ FLASH_DATA_DIR: dataDir }, home)).toBe(FILE_KEY);
    expect(await readFlashCliKey({ FLASH_DATA_DIR: ` ${dataDir} ` }, home)).toBe(FILE_KEY);
  });

  it('returns undefined when there is no usable login', async () => {
    expect(await readFlashCliKey({}, home)).toBeUndefined();
    await writeConfig(defaultDir(), '{ not json');
    expect(await readFlashCliKey({}, home)).toBeUndefined();
    await writeConfig(defaultDir(), { api_key: '  ' });
    expect(await readFlashCliKey({}, home)).toBeUndefined();
  });
});
