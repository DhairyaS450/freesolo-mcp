/**
 * The page served at GET /. Static HTML with inline CSS. No scripts, no images, no fonts,
 * no forms, and nothing loaded from another host.
 */

export const SOURCE_URL = 'https://github.com/DhairyaS450/freesolo-mcp';

/** Cursor expands this itself. The dollar sign is written as an escape so it is not read as a template here. */
const CURSOR_KEY_PLACEHOLDER = '\u0024{env:FREESOLO_API_KEY}';

/**
 * Claude Code expands this itself each time it starts, so its config file holds this
 * reference and never the key. Written with an escape for the same reason as above.
 */
const CLAUDE_CODE_KEY_PLACEHOLDER = '\u0024{FREESOLO_API_KEY}';

export interface LandingOptions {
  /** Public origin of this server, for example https://example.vercel.app. */
  origin: string;
  rateLimitPerMin: number;
  /** Keys rejected by Freesolo that one client address may send per minute. */
  rejectedKeysPerMin: number;
  /** Requests per minute from one client address with keys that this server has not seen accepted. */
  unseenKeyRequestsPerMin: number;
  /** Keys rejected by Freesolo that one IPv6 /48 network may send per minute. */
  rejectedKeysPer48PerMin: number;
  /** Requests per minute from one IPv6 /48 network with keys that this server has not seen accepted. */
  unseenKeyRequestsPer48PerMin: number;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const STYLE = `
:root { color-scheme: light dark; }
body { margin: 0; font: 16px/1.55 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; background: #fbfbfa; color: #1c1c1a; }
main { max-width: 44rem; margin: 0 auto; padding: 2rem 1.25rem 4rem; }
h1 { font-size: 1.7rem; margin: 0 0 1rem; }
h2 { font-size: 1.2rem; margin: 2.2rem 0 0.6rem; }
h3 { font-size: 1rem; margin: 1.4rem 0 0.4rem; }
p, ul, ol { margin: 0.6rem 0; }
li { margin: 0.3rem 0; }
a { color: #1a55b0; }
code, pre { font: 0.9em/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
code { background: #ecece8; padding: 0.1em 0.3em; border-radius: 3px; }
pre { background: #ecece8; padding: 0.8rem 1rem; border-radius: 6px; overflow-x: auto; white-space: pre; }
.notice { border: 1px solid #b98900; background: #fff6d6; padding: 0.7rem 1rem; border-radius: 6px; }
@media (prefers-color-scheme: dark) {
  body { background: #161615; color: #e7e7e2; }
  a { color: #8ab4f8; }
  code, pre { background: #262624; }
  .notice { background: #33290a; border-color: #8a6a00; }
}
`;

export function landingPage(options: LandingOptions): string {
  const origin = escapeHtml(options.origin);
  const limit = escapeHtml(String(options.rateLimitPerMin));
  const rejectedLimit = escapeHtml(String(options.rejectedKeysPerMin));
  const unseenLimit = escapeHtml(String(options.unseenKeyRequestsPerMin));
  const rejectedLimit48 = escapeHtml(String(options.rejectedKeysPer48PerMin));
  const unseenLimit48 = escapeHtml(String(options.unseenKeyRequestsPer48PerMin));
  const source = escapeHtml(SOURCE_URL);
  const claudeCodeConfig = escapeHtml(
    JSON.stringify(
      {
        mcpServers: {
          freesolo: {
            type: 'http',
            url: `${options.origin}/mcp`,
            headers: { Authorization: `Bearer ${CLAUDE_CODE_KEY_PLACEHOLDER}` },
          },
        },
      },
      null,
      2,
    ),
  );
  const cursorConfig = escapeHtml(
    JSON.stringify(
      {
        mcpServers: {
          freesolo: {
            url: `${options.origin}/mcp`,
            headers: { Authorization: `Bearer ${CURSOR_KEY_PLACEHOLDER}` },
          },
        },
      },
      null,
      2,
    ),
  );

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>freesolo-mcp (unofficial)</title>
<style>${STYLE}</style>
</head>
<body>
<main>
<h1>freesolo-mcp</h1>
<p class="notice"><strong>Unofficial.</strong> This server is community-built. It is not affiliated with Freesolo, and Freesolo does not endorse or support it.</p>

<h2>What this is</h2>
<p>An MCP server for Freesolo (Flash and Agent Training). An MCP client such as Claude can use it to check credits, list projects and training jobs, get a price for a job, start a job after you agree to the price, and deploy a trained model.</p>
<p>The MCP address is <code>${origin}/mcp</code>. It accepts POST requests only.</p>

<h2>How your API key is handled</h2>
<ul>
<li>Your MCP client sends your Freesolo API key in a request header with each request.</li>
<li>This server forwards the key to Freesolo over HTTPS (api.freesolo.co, flash.freesolo.co and serve.freesolo.co) and to no other host.</li>
<li>The key is never stored and never logged. It is held in memory only while one request is handled.</li>
<li>This is an API key in a header. It is not MCP OAuth. There is no sign-in page, and this server never asks you to sign in.</li>
<li>Never put the key in the address. A request with a key in the address is refused, whatever the path, and the answer tells you to delete that key and create a new one.</li>
<li>The server writes one log line per tool call: the time, the tool name, whether it worked and the kind of error if it did not, the status Freesolo answered with, and how long it took.</li>
<li>It writes one log line per call it makes to Freesolo: which Freesolo service, the route name, the method, the status, how long it took, and the attempt number.</li>
<li>It writes one log line with a fixed reason for a request that it refuses or that the MCP library rejects.</li>
<li>Log lines carry the first 12 characters of a salted hash of the key. The server never logs request bodies, response bodies, headers, tool arguments, client addresses or the key.</li>
<li>In memory, the server keeps counters for its rate limits, the salted hashes of keys that Freesolo accepted, and a list of used quotes, so that one quote starts at most one job on one server instance. All of them hold hashes only, never a key and never a client address. A start that is sent again can reach another server instance. If the first start is still running then, or its job does not show in the job list yet, a second job can be created, and that job is charged.</li>
<li>The company that hosts this server keeps its own request logs. This project does not control those.</li>
<li>If you do not want to send your key through a server that someone else runs, run the server on your own computer or host it yourself. Both options are described below.</li>
</ul>

<h2>Setup</h2>
<p>Create a key at <a href="https://gym.freesolo.co" rel="noreferrer">gym.freesolo.co</a> under Settings, API keys.</p>

<h3>Claude Code</h3>
<p>Put the key in the <code>FREESOLO_API_KEY</code> environment variable. Then add this to <code>.mcp.json</code> in your project:</p>
<pre>${claudeCodeConfig}</pre>
<p>Copy the block as it is. Claude Code fills in the key from the environment variable each time it starts, so the file holds a reference to the key and not the key itself.</p>

<h3>Claude.ai and the Claude apps</h3>
<ol>
<li>Open Settings, then Connectors, then Add custom connector.</li>
<li>Enter the address <code>${origin}/mcp</code>.</li>
<li>For sign-in choose API key. Under Send as choose Authorization: Bearer. Paste the key alone, without the word Bearer.</li>
<li>If API key is not offered, choose No sign-in and add a request header named <code>authorization</code> with the value <code>Bearer YOUR_KEY</code>.</li>
</ol>
<p>Do not choose OAuth. This server does not support it.</p>

<h3>Cursor</h3>
<p>Add this to <code>.cursor/mcp.json</code>:</p>
<pre>${cursorConfig}</pre>

<h2>Read-only address</h2>
<p><code>${origin}/mcp/readonly</code> offers only the tools that read. Tools that change something or can cost money are not listed there, and no header can turn them back on. Use it when you only want to look.</p>
<p>Clients that can send custom headers have two more options on <code>/mcp</code>: the header <code>X-Freesolo-Mcp-Mode: read-only</code>, and the header <code>X-Freesolo-Max-Job-Usd: 25</code> to set the most one training job may cost, in dollars. Write a plain number. If the server cannot read the value, it refuses paid jobs until the header is fixed.</p>

<h2>Limits</h2>
<ul>
<li>${limit} tool calls per minute for each key. The count is kept on each server instance, so this is a best effort limit and not an exact one.</li>
<li>${rejectedLimit} keys that Freesolo rejects per minute for each client address. Freesolo rejects a key when it answers 401, or 403 to the key check. A 403 for one thing, such as an environment outside your namespace, does not count against a key that worked. A key that Freesolo accepts is not counted.</li>
<li>${unseenLimit} requests per minute for each client address with keys that this server has not seen Freesolo accept yet. After Freesolo accepts a key, it is counted per key only.</li>
<li>A limit for a client address counts an IPv6 address as its /64 network. The two limits above for keys also count the /48 network that holds the address: ${rejectedLimit48} rejected keys and ${unseenLimit48} requests per minute for each /48. A request needs room in both, so a client that holds a whole /48 cannot get past the limits by sending from a new /64 each time.</li>
<li>One JSON-RPC message per request. Batches are refused.</li>
<li>Request bodies up to 1 MB.</li>
<li>No file uploads. Use the local server for those.</li>
</ul>

<h2>Run it yourself</h2>
<p>Run the server on your own computer. The key then goes from your computer straight to Freesolo:</p>
<pre>npx -y freesolo-mcp</pre>
<p>Or host this HTTP server yourself. The code and the steps are in the repository under <code>packages/server-http</code>.</p>

<h2>Source</h2>
<p><a href="${source}" rel="noreferrer">${source}</a>, Apache-2.0 license.</p>
</main>
</body>
</html>
`;
}
