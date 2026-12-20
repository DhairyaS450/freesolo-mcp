/**
 * Spend cap (PRD 9.4).
 * A job whose price is above the cap is refused. A free run always passes.
 * A paid job with no readable price is refused: the cap cannot be checked, so
 * the safe answer is no. The same goes for a cap that is not a readable number.
 */

import { formatUsd } from '../format/money.js';

export const DEFAULT_MAX_JOB_CENTS = 10_000;

export interface SpendCheckInput {
  priceCents: number | undefined;
  freeRun: boolean;
  maxJobCents: number;
  /** How the caller can raise the cap, shown in the refusal. */
  raiseHint: string;
}

export type SpendCheckResult =
  { ok: true; reason: 'free_run' | 'within_cap' } | { ok: false; message: string };

/**
 * Shown when the configured cap is not a number, for example after a typo such as "$50".
 * It names the fix for both servers, because this module does not know which one it runs in.
 */
export const UNREADABLE_CAP_MESSAGE =
  'The spend cap on this server is not a readable number, so no paid job can be checked against it. ' +
  'Nothing was started. To fix it on the local server, set the FREESOLO_MAX_JOB_USD environment variable ' +
  'to a plain dollar amount such as 50 and restart the MCP client. On the hosted server, send the request ' +
  'header "X-Freesolo-Max-Job-Usd" with a plain dollar amount such as 50.';

export function checkSpendCap(input: SpendCheckInput): SpendCheckResult {
  const { priceCents, freeRun, maxJobCents, raiseHint } = input;
  if (freeRun) return { ok: true, reason: 'free_run' };
  if (typeof priceCents !== 'number' || !Number.isFinite(priceCents) || priceCents < 0) {
    return {
      ok: false,
      message:
        'Freesolo did not return a readable price for this job, so the spend cap cannot be checked. Nothing was started.',
    };
  }
  if (typeof maxJobCents !== 'number' || !Number.isFinite(maxJobCents) || maxJobCents < 0) {
    return { ok: false, message: UNREADABLE_CAP_MESSAGE };
  }
  if (priceCents > maxJobCents) {
    return {
      ok: false,
      message:
        `This job costs ${formatUsd(priceCents)}, which is above the spend cap of ${formatUsd(maxJobCents)}. ` +
        `Nothing was started. ${raiseHint}`,
    };
  }
  return { ok: true, reason: 'within_cap' };
}
