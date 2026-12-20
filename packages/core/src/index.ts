/**
 * Public surface of the core package. Runs on Node and on edge runtimes: nothing exported
 * from here touches the file system. Node-only pieces live in `@freesolo-mcp/core/node`.
 */

export { FlashClient } from './client/flash.js';
export { HttpClient, type HttpClientOptions, type UpstreamLog } from './client/http.js';
export {
  type Job,
  type JobScope,
  type Json,
  PlatformClient,
  type StartJobParams,
} from './client/platform.js';
export {
  FORBIDDEN_ROUTES,
  forbiddenReason,
  isAllowedRoute,
  ROUTES,
  type Route,
  type RouteName,
} from './client/routes.js';
export { ServeClient } from './client/serve.js';
export {
  bearerFromHeaders,
  type CoreConfig,
  cleanEnvValue,
  configFromEnv,
  configFromHeaders,
  DASHBOARD_URL,
  type Mode,
  PACKAGE_NAME,
  PACKAGE_VERSION,
  PROD_FLASH_URL,
  PROD_PLATFORM_URL,
  PROD_SERVE_URL,
  parseBaseUrl,
  parseMaxJobUsd,
  parseMode,
  type StdioEnv,
  type Transport,
  USER_AGENT,
} from './config.js';
export {
  type CreateContextOptions,
  createContext,
  type LimiterDecision,
  type LogEntry,
  type ToolContext,
  type ToolLog,
  type UploadFile,
  type UploadOptions,
  type UploadsPort,
} from './context.js';
export {
  type ErrorKind,
  type ErrorPayload,
  FreesoloError,
  guardrailRefusal,
  invalidInput,
  isFreesoloError,
  KEY_HELP,
  NO_KEY_MESSAGE,
  toErrorPayload,
} from './errors.js';
export { formatUsd, usdToCents } from './format/money.js';
export { UNTRUSTED_NOTE, untrustedBlock, untrustedData } from './format/untrusted.js';
export { sha256Hex } from './guardrails/canonical.js';
export { createStartGate, MAX_REMEMBERED_QUOTES, type StartGate } from './guardrails/gate.js';
export { DEFAULT_MAX_JOB_CENTS } from './guardrails/spend.js';
export {
  QUOTE_TTL_SECONDS,
  randomSecret,
  signQuote,
  type TokenSecret,
  verifyQuote,
} from './guardrails/token.js';
export { checkMyJobsText, registerPrompts, trainAModelText } from './prompts.js';
export { containsKeyLikeString, REDACTED, redact, redactDeep } from './redact.js';
export { buildServer, SERVER_INSTRUCTIONS } from './server.js';
export {
  type AnyToolDef,
  annotationsFor,
  defineTool,
  refuseIfCancelled,
  runTool,
  type ToolCall,
  type ToolCallResult,
  type ToolClass,
  type ToolDef,
  type ToolOutput,
} from './tools/define.js';
export { allTools, toolsFor } from './tools/index.js';
