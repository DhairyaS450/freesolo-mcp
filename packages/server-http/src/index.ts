/**
 * Hosted Streamable HTTP server for freesolo-mcp. `createApp` returns a web-standard
 * `{ fetch(request) }` object. Entry files for each host are next to this file:
 * `vercel.ts` for Vercel and `dev-server.ts` for local checks.
 */

export {
  type App,
  type AppLimits,
  type CreateAppOptions,
  createApp,
  DEFAULT_RATE_LIMIT_PER_MIN,
  type HostedEnv,
  type LogLine,
  MAX_BODY_BYTES,
  pickEnv,
  REJECTED_KEYS_PER_CLIENT_PER_MIN,
} from './app.js';
