/**
 * Vercel entry. `api/index.js` re-exports the bundled copy of this file (dist/vercel.js),
 * and vercel.json sends every path to that one function.
 *
 * Vercel hands settings to a Node function through `process.env` only, so this entry reads
 * it. `pickEnv` copies the four settings the server knows and nothing else. No Freesolo
 * key and no upstream address is ever read from the environment.
 */

import { createApp, pickEnv } from './app.js';

const app = createApp({ env: pickEnv(process.env) });

export default {
  fetch: (request: Request): Promise<Response> => app.fetch(request),
};
