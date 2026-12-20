# freesolo-mcp

An MCP server for [Freesolo](https://freesolo.co) (Flash and Agent Training). It runs on your machine and talks to your MCP client over stdio. With it, a chat client can check credits, price and start Agent Training jobs, follow them, answer the training agent, deploy a checkpoint and chat with it.

**Unofficial. Community-built. Not affiliated with, endorsed by, or supported by Freesolo.** It calls the same public API routes that Freesolo's own open-source `flash` CLI calls.

Full docs, the tool list, the hosted server and the Claude Code plugin are in the repository: https://github.com/DhairyaS450/freesolo-mcp

## Setup

You need Node.js 20.3 or newer and a Freesolo API key. Create a key at [gym.freesolo.co](https://gym.freesolo.co) under Settings > API keys. Put it in the `FREESOLO_API_KEY` environment variable of the shell or app that starts your MCP client. Do not paste the key into a chat or into a config file.

### Claude Code

```bash
claude mcp add freesolo --env 'FREESOLO_API_KEY=${FREESOLO_API_KEY}' -- npx -y freesolo-mcp
```

Keep the single quotes (in cmd.exe use double quotes). They make Claude Code save the reference `${FREESOLO_API_KEY}` and read the real key from your environment each time it starts the server. Without the quotes, or with `$FREESOLO_API_KEY`, your shell pastes the key itself into the Claude Code config file.

Claude Code also passes its whole environment to the server, so this shorter form works too when the variable is set:

```bash
claude mcp add freesolo -- npx -y freesolo-mcp
```

Then ask: "Who am I on Freesolo, and how much credit do I have?"

### Other MCP clients

Use the command `npx` with the arguments `-y freesolo-mcp`, and pass `FREESOLO_API_KEY` from your environment in the way your client supports. Cursor, for example:

```json
{
  "mcpServers": {
    "freesolo": {
      "command": "npx",
      "args": ["-y", "freesolo-mcp"],
      "env": { "FREESOLO_API_KEY": "${env:FREESOLO_API_KEY}" }
    }
  }
}
```

### No key yet

The server still starts and lists its tools. Every tool call answers with the steps to create a key and where to set it.

If you have run `flash login`, the server finds that saved login (`~/.flash/config.json`) when `FREESOLO_API_KEY` is not set. It only reads that file.

## Configuration

All settings are environment variables. An empty value counts as not set. So does a value that is still a literal `${NAME}` placeholder, which some clients pass on when the variable does not exist.

| Variable               | Default                     | What it does                                                                                                                           |
| ---------------------- | --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `FREESOLO_API_KEY`     | none                        | Your Freesolo API key.                                                                                                                 |
| `FLASH_DATA_DIR`       | `~/.flash`                  | Folder that holds the Flash CLI `config.json`, used when `FREESOLO_API_KEY` is not set.                                                |
| `FREESOLO_MCP_MODE`    | `standard`                  | `standard` or `read-only`. Read-only mode hides every tool that changes something or can cost money. An unknown value means read-only. |
| `FREESOLO_MAX_JOB_USD` | `100`                       | Highest price in dollars for one training job. A job that costs more is refused.                                                       |
| `FREESOLO_UPLOAD_ROOT` | current working directory   | Folder that files for a training job must be inside. The server warns at startup when it is a drive root or your home folder.         |
| `FREESOLO_BASE_URL`    | `https://api.freesolo.co`   | Platform API address. Same name the Flash CLI uses.                                                                                    |
| `FLASH_API_URL`        | `https://flash.freesolo.co` | Flash API address. Same name the Flash CLI uses.                                                                                       |
| `FREESOLO_SERVE_URL`   | `https://serve.freesolo.co` | Serving API address for deployed checkpoints.                                                                                          |
| `FREESOLO_MCP_DEBUG`   | off                         | Set to `1` to write one JSON line to stderr for each tool call and each API call. Keys, arguments and results are not logged.          |

Address overrides must use `https`, except for `localhost`.

## What to know before you use it

- **Money.** Starting a training job, deploying a checkpoint and chatting with a deployed model can cost money. A job cannot start without a fresh price quote, one quote starts at most one job, and the server refuses a job above `FREESOLO_MAX_JOB_USD`. This does not prove that a person approved the spend. Use your client's tool approval prompts.
- **Your key.** It is held in memory, sent only to the three API addresses in use, and removed from every result and error message. Those are the Freesolo addresses above unless you set an address variable. The server prints a warning at startup for each one that is set, and `freesolo_whoami` shows it. The key is never written to disk or to stderr.
- **Your files.** Only files you name for a training job are read, and only from inside `FREESOLO_UPLOAD_ROOT`. Dotfiles, `.env` files and key or credential files are refused by name. The Flash CLI config, a file whose first megabyte contains anything shaped like a Freesolo key, a file with more than one hard link and a Windows alternate data stream are refused too. A missing file and a file outside the folder get the same answer on purpose. All uploads of one start share 100 seconds.
- **Output.** stdout carries only MCP messages. One start line, configuration warnings and debug lines go to stderr.

## Command line

```
freesolo-mcp            Start the MCP server on stdio. MCP clients start it this way.
freesolo-mcp --version  Print the version.
freesolo-mcp --help     Print the settings.
```

## License

Apache-2.0. See `LICENSE` and `NOTICE`. The bundle also contains third-party software. Its license texts are in `dist/THIRD_PARTY_LICENSES.txt`.
