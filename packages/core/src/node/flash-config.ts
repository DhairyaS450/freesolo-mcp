/**
 * Fallback key source for the local server (PRD 8.1): the Flash CLI's saved login.
 * Read only. This file is never written, created, or modified here.
 */

import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export interface KeyLookup {
  key?: string;
  source: 'env' | 'flash-cli-config' | 'none';
}

export function flashConfigPath(
  env: { FLASH_DATA_DIR?: string },
  homeDir: string = os.homedir(),
): string {
  const dataDir = env.FLASH_DATA_DIR?.trim() || path.join(homeDir, '.flash');
  return path.join(dataDir, 'config.json');
}

/** Returns the `api_key` field of the Flash CLI config, or undefined when the file is missing or unusable. */
export async function readFlashCliKey(
  env: { FLASH_DATA_DIR?: string },
  homeDir?: string,
): Promise<string | undefined> {
  try {
    const raw = await readFile(flashConfigPath(env, homeDir), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      const key = (parsed as Record<string, unknown>).api_key;
      if (typeof key === 'string' && key.trim() !== '') return key.trim();
    }
  } catch {
    // Missing file, unreadable file, or bad JSON all mean "no saved login".
  }
  return undefined;
}

/** `FREESOLO_API_KEY` first, then the Flash CLI config. */
export async function resolveApiKey(
  env: { FREESOLO_API_KEY?: string; FLASH_DATA_DIR?: string },
  homeDir?: string,
): Promise<KeyLookup> {
  const fromEnv = env.FREESOLO_API_KEY?.trim();
  if (fromEnv) return { key: fromEnv, source: 'env' };
  const fromFile = await readFlashCliKey(env, homeDir);
  if (fromFile) return { key: fromFile, source: 'flash-cli-config' };
  return { source: 'none' };
}
