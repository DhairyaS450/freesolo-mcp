# Freesolo plugin for Claude Code (unofficial)

Unofficial, community-built, not affiliated with Freesolo.

This plugin lets Claude Code work with your Freesolo account: check credits, start and watch Agent Training jobs, answer the training agent's questions, deploy the result and send it a test message. It can also build a training environment from the repository you have open.

## What it adds

| Piece      | Name                         | What it does                                                                                                                                       |
| ---------- | ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| MCP server | `freesolo`                   | Starts the local `freesolo-mcp` server with `npx -y freesolo-mcp`. It provides the `freesolo_*` tools.                                             |
| Skill      | `freesolo-train`             | The full training workflow: credits, project, price quote, your yes, start, monitor, deploy, one test chat.                                        |
| Skill      | `freesolo-build-environment` | Builds an environment from the current repository with the `flash` CLI, tests it, pushes it under a new name, then hands over to `freesolo-train`. |
| Command    | `/freesolo:status`           | A digest of all active jobs and your credit balance. It only reads.                                                                                |
| Command    | `/freesolo:train`            | Starts the `freesolo-train` skill. You can add a goal, a GitHub repository URL or an environment slug.                                             |

## Install

You need Claude Code and Node.js 20.3 or newer.

```
claude plugin marketplace add DhairyaS450/freesolo-mcp
claude plugin install freesolo@freesolo-mcp
```

Inside a Claude Code session the same thing is:

```
/plugin marketplace add DhairyaS450/freesolo-mcp
/plugin install freesolo@freesolo-mcp
```

On newer Claude Code versions one command does both: `/plugin install freesolo --marketplace DhairyaS450/freesolo-mcp`.

To update later, run `claude plugin update freesolo@freesolo-mcp`. To remove it, run `claude plugin uninstall freesolo@freesolo-mcp`.

## Set your API key

Create a key in the Freesolo dashboard at gym.freesolo.co, under Settings, API Keys. Then set `FREESOLO_API_KEY` in the environment that starts Claude Code, and start a new session.

macOS and Linux (bash or zsh):

```
export FREESOLO_API_KEY="your key here"
claude
```

Windows PowerShell, for the current window:

```
$env:FREESOLO_API_KEY = "your key here"
claude
```

Windows, for every new terminal (open a new terminal afterwards):

```
setx FREESOLO_API_KEY "your key here"
```

How the key is handled:

- Claude Code reads the variable when it starts the server. The plugin files hold only the name of the variable, never the key.
- If the variable is not set, the server uses the key saved by `flash login`, if there is one.
- The server sends the key only to Freesolo's own hosts.
- Never paste the key into the chat. No tool takes a key, and the skills are told never to ask for one.
- Run `/mcp` in a session to see whether the server connected. If the tools say no key is set, check the variable and start a new session.

## What costs money

| Action                                                                                | Cost                                                                                                                                                                                    |
| ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Reading: credits, projects, jobs, messages, runs, logs, environments, traces          | Nothing                                                                                                                                                                                 |
| A price quote (`freesolo_quote_training_job`) and any deploy dry run                  | Nothing                                                                                                                                                                                 |
| Starting an Agent Training job (`freesolo_start_training_job`)                        | A fixed price per job, charged once at the start. On 2026-12-20 the list showed 75 USD or 100 USD, depending on the base model. Your one free run, if you still have it, is used first. |
| Deploying a checkpoint (`freesolo_deploy_training_job`, `freesolo_deploy_checkpoint`) | Serving is billed per token once the model is deployed.                                                                                                                                 |
| Chatting with a deployed model (`freesolo_chat`)                                      | Billed per token.                                                                                                                                                                       |

The environment skill never starts training, deploys or chats. `flash env test` runs offline.

If a card is on file, Freesolo may charge it for a paid job that your balance does not cover. The quote says whether a card is on file.

## Guardrails

- A job cannot start without a fresh quote. The start tool needs the confirmation token from the quote, checks that the inputs did not change, and checks the price again.
- A spend cap refuses any job above 100 USD. Change it with the `FREESOLO_MAX_JOB_USD` environment variable.
- Set `FREESOLO_MCP_MODE=read-only` to hide every tool that changes or starts something.
- Deploy tools default to a dry run.
- The skills tell Claude to show the price and wait for your clear yes before a start, a real deploy or a chat.
- The plugin does not pre-approve any tool that writes or costs money. Claude Code's own permission prompt still applies to those calls, unless you have turned it off. `/freesolo:status` pre-approves three read tools only.

What this does not do: it cannot prove that a person approved a payment. It makes sure a price was fetched and shown, and that the job that starts is the job that was quoted. Read the price before you say yes.

## Environment skill requirements

The `freesolo-build-environment` skill installs the `freesolo-flash` CLI, so it needs Python 3.11 or 3.12 and either uv or pipx. It works in a new folder outside your repository. It never pushes your repository, and it never reuses the name of an existing environment.

## Links

- Source and full documentation: https://github.com/DhairyaS450/freesolo-mcp
- License: Apache-2.0
