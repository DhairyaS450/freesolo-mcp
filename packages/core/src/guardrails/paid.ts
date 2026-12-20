/**
 * Proof that the paid-start checks ran, tied to one request.
 *
 * What the code enforces:
 *  - `PlatformClient.startPaidJob` only accepts a `PaidStartAuthorization`, and the only way
 *    to make one is `authorizePaidStart`. It cannot be built by hand, copied or subclassed.
 *  - `authorizePaidStart` compares the request's parameter hash with the quoted one, checks
 *    that a quoted free run is still free, that the price did not go up, and that the price
 *    is within the spend cap.
 *  - An authorization holds the exact start request it was made for, frozen. `startPaidJob`
 *    takes no other input, so it cannot send a different request.
 *  - An authorization can be used once. `consumePaidStartAuthorization` marks it as used and
 *    says no the second time.
 *
 * What tests enforce on top (packages/core/test/routes.test.ts scans the source of the core
 * package and of the stdio server): the start route is named only in client/platform.ts,
 * where it is used for the dry run and for the one paid start, and network calls are made
 * only in client/http.ts and node/upload-port.ts.
 *
 * What is not enforced here:
 *  - `authorizePaidStart` trusts its caller that `quoted` is the payload of a verified token
 *    and that `request` is the request the hash was made from. The start tool is the only
 *    caller.
 *  - `HttpClient.request` does not look at the body. Code that builds its own HttpClient
 *    could send a real start. The source scan above is what catches that in this repository.
 */

import type { StartJobParams } from '../client/platform.js';
import { guardrailRefusal } from '../errors.js';
import { formatUsd } from '../format/money.js';
import { checkSpendCap } from './spend.js';
import type { QuotePayload } from './token.js';

// None of these leaves this module. The key is never stored on an instance, so it cannot
// be read off a real authorization, and a copy of a real authorization is not in the set
// of issued ones.
const CONSTRUCTOR_KEY: unique symbol = Symbol('freesolo-mcp.paid-start');
const ISSUED = new WeakSet<object>();
const USED = new WeakSet<object>();

/** A frozen copy, so the request cannot be changed after it was authorized. */
function frozenRequest(request: StartJobParams): StartJobParams {
  const copy: StartJobParams = { ...request };
  if (request.datasetUploads) {
    copy.datasetUploads = Object.freeze(
      request.datasetUploads.map((ref) => Object.freeze({ ...ref })),
    ) as StartJobParams['datasetUploads'];
  }
  return Object.freeze(copy);
}

export class PaidStartAuthorization {
  readonly paramsHash: string;
  readonly priceCents: number | undefined;
  readonly freeRun: boolean;
  /**
   * The start request this authorization is for. Left out on the first price check of a
   * start that still has files to upload. `startPaidJob` refuses an authorization without it.
   */
  readonly request: StartJobParams | undefined;

  /** @internal Use `authorizePaidStart`. */
  constructor(
    key: symbol,
    paramsHash: string,
    priceCents: number | undefined,
    freeRun: boolean,
    request?: StartJobParams,
  ) {
    if (key !== CONSTRUCTOR_KEY) {
      throw new Error('PaidStartAuthorization cannot be constructed directly');
    }
    this.paramsHash = paramsHash;
    this.priceCents = priceCents;
    this.freeRun = freeRun;
    this.request = request === undefined ? undefined : frozenRequest(request);
    Object.freeze(this);
    ISSUED.add(this);
  }
}

export function isPaidStartAuthorization(value: unknown): value is PaidStartAuthorization {
  return typeof value === 'object' && value !== null && ISSUED.has(value);
}

/**
 * Mark an authorization as used. Returns true the first time. Returns false on every later
 * call with the same authorization, and for anything that is not a real one. Synchronous on
 * purpose: nothing else runs between the check and the mark.
 */
export function consumePaidStartAuthorization(value: unknown): boolean {
  if (!isPaidStartAuthorization(value) || USED.has(value)) return false;
  USED.add(value);
  return true;
}

export interface PaidStartCheck {
  /** Payload of a token whose signature and expiry were already verified. */
  quoted: QuotePayload;
  /** SHA-256 of the canonical parameters of the start request about to be sent. */
  paramsHash: string;
  /** Price from the dry run repeated just now. */
  freshPriceCents: number | undefined;
  /** Free-run flag from the dry run repeated just now. */
  freshFreeRun: boolean;
  maxJobCents: number;
  raiseCapHint: string;
  /**
   * The exact start request that will be sent. Leave it out only for a first check that is
   * followed by uploads and a second check. An authorization without it cannot start a job.
   */
  request?: StartJobParams;
}

/**
 * PRD 9.3 step 3. Refuses when:
 *  - the parameters differ from the quoted ones
 *  - the quote said "free run" and the fresh check says it is no longer free
 *  - the fresh price is higher than the quoted price
 *  - the fresh price is above the spend cap, or the price or the cap is unreadable
 */
export function authorizePaidStart(check: PaidStartCheck): PaidStartAuthorization {
  const { quoted, paramsHash, freshPriceCents, freshFreeRun, maxJobCents, raiseCapHint } = check;

  if (quoted.paramsHash !== paramsHash) {
    throw guardrailRefusal(
      'The job parameters are different from the ones that were quoted. Nothing was started. ' +
        'Call freesolo_quote_training_job again with the exact parameters you want, show the new price, and get a yes.',
      { refusal: 'params_changed' },
    );
  }

  if (quoted.freeRun && !freshFreeRun) {
    throw guardrailRefusal(
      `The quote said this job would use the free run, but it is no longer free${
        typeof freshPriceCents === 'number' ? ` (it now costs ${formatUsd(freshPriceCents)})` : ''
      }. Nothing was started. Call freesolo_quote_training_job again and show the new price.`,
      { refusal: 'free_run_gone', fresh_price_cents: freshPriceCents ?? null },
    );
  }

  if (!freshFreeRun) {
    if (typeof freshPriceCents === 'number' && freshPriceCents > quoted.priceCents) {
      throw guardrailRefusal(
        `The price went up since the quote: it was ${formatUsd(quoted.priceCents)} and is now ${formatUsd(freshPriceCents)}. ` +
          'Nothing was started. Call freesolo_quote_training_job again and show the new price.',
        {
          refusal: 'price_increased',
          quoted_price_cents: quoted.priceCents,
          fresh_price_cents: freshPriceCents,
        },
      );
    }
  }

  const cap = checkSpendCap({
    priceCents: freshPriceCents,
    freeRun: freshFreeRun,
    maxJobCents,
    raiseHint: raiseCapHint,
  });
  if (!cap.ok) {
    throw guardrailRefusal(cap.message, {
      refusal: 'spend_cap',
      // A cap that could not be read is NaN. It is reported as null, never as a number.
      max_job_cents: Number.isFinite(maxJobCents) ? maxJobCents : null,
      fresh_price_cents: freshPriceCents ?? null,
    });
  }

  return new PaidStartAuthorization(
    CONSTRUCTOR_KEY,
    paramsHash,
    freshPriceCents,
    freshFreeRun,
    check.request,
  );
}
