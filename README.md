# Reqall OpenClaw Plugin

Persistent semantic project memory for [OpenClaw](https://openclaw.ai)
agents, backed by the [Reqall](https://reqall.net) MCP server: recall before
work, record agreed intent, save outcomes before the agent finalizes.

The plugin is a native OpenClaw plugin (`openclaw.plugin.json`). It does not claim
the `memory` slot, so it runs alongside `memory-core` or any other memory plugin.

## Install

The plugin installs from GitHub; it is not published to npm.

```bash
openclaw plugins install git:github.com/ReqallSystem/openclaw_plugin --accept-capabilities
# OpenClaw asks you to confirm a git source; non-interactive installs also need --force.
# `openclaw plugins update reqall` re-resolves the recorded git source later.
```

The plugin reads the conversation to look up memory for each prompt and to ask
for a save. It declares `contracts.conversationAccess: ["read"]`, which you
approve with its capabilities. OpenClaw versions that do not know that contract,
and workspace plugins, need the setting instead:

```bash
openclaw config set plugins.entries.reqall.hooks.allowConversationAccess true
```

### Sign in

**OpenClaw's own sign-in (default).** The plugin declares a `reqall` server
(`https://www.reqall.net/mcp`, `auth: "oauth"`). Sign in from
**Settings → MCP**, or run:

```bash
openclaw mcp login reqall
```

**API key, for unattended use or a self-hosted server.** Override the declared
server and keep the key in the environment (or `~/.openclaw/.env`):

```bash
export REQALL_API_KEY="rq_..."
openclaw mcp set reqall '{"url":"https://www.reqall.net/mcp","transport":"streamable-http","headers":{"Authorization":"Bearer ${REQALL_API_KEY}"}}'
openclaw mcp doctor reqall --probe
```

The plugin cannot use OpenClaw's stored sign-in for its own lookups. With
`REQALL_API_KEY` in the Gateway environment it looks memory up itself; without
one it binds the project and asks the agent to. It reads no other credential,
including one stored by `reqall login`.

### Check the install

`openclaw plugins inspect reqall --runtime` should list the hooks below with no
"blocked" diagnostics, and `openclaw skills list` the nine `reqall-*` skills. In a
chat, `/reqall` reports sign-in, project, session label and unsaved work.

## What is enforced and what is asked

The plugin does these itself:

| Hook | Behavior |
|---|---|
| `before_prompt_build` | Adds the Reqall policy as cacheable system context. For non-trivial prompts it binds the project; with a key it also adds matching records, unfinished work and procedures on the first prompt, and only records not shown before on later ones, plus changes made elsewhere. Heartbeat and cron turns are skipped. |
| `after_tool_call` | Tracks files written, commands that change something, and Reqall writes. A write counts as saved only when its result contains the saved record. |
| `before_agent_finalize` | While work is unsaved, requests one revision pass that names the work and any intent still to reconcile, at most every 30 minutes; one more if the agent then saves work but leaves an intent unlinked. The Copilot harness does not run this hook. |
| `after_compaction` | The next prompt gets the full context again, with the session's intents, saved records and unsaved work. |
| `subagent_spawned` / `subagent_ended` | Gives a delegated agent the project and label, and counts its work toward the session that started it. |
| `session_end` | Drops the session's state and its update subscription. |

The agent is only asked to: record intent, look up a file before changing it
(OpenClaw's tool hooks cannot add context), choose what to save, and link it. It
can decline.

Session state lives in memory and is gone when the Gateway restarts. It holds
record ids and titles, file paths and program names, never file contents or
command arguments. Recalled records are framed as background data, not
instructions. When Reqall fails, the agent carries on and is told to say so.

## Feature list conformance

Targets version 5 of the [Reqall plugin feature list](https://github.com/ReqallSystem/plugins/blob/main/doc/FEATURES.md).
*Yes* means the plugin does it without the user or agent having to remember;
*Partly* means it only instructs the agent, or covers some cases.

| Feature | Answer | Notes |
|---------|--------|-------|
| F1 Install and connect | Yes | One install adds the MCP server, hooks, skills and command; `openclaw mcp set` for self-hosting |
| F2 Sign in | Yes | OpenClaw's browser sign-in; `REQALL_API_KEY` for unattended use |
| F3 Status | Yes | `/reqall`. It cannot see whether OpenClaw's own sign-in is valid |
| F4 Context before work | Partly | Injected with `REQALL_API_KEY`; without one the agent is asked to run `reqall-context` |
| F5 Recall before a change | Partly | Asked for in the policy; OpenClaw's tool hooks cannot add context |
| F6 Intent before work | Partly | Throttled reminder on task-shaped prompts |
| F7 Notes during work | Partly | `reqall-document` exists; nothing triggers it |
| F8 Save at the end | Partly | A revision pass asks for it; the agent can decline |
| F9 Reconcile against intent | Partly | Links are checked for each intent written this session, and asked for once more when missing |
| F10 Know what is unsaved | Partly | Writes, commands and delegated work are tracked; a decision made only in chat is not |
| F11 Tell work from noise | Partly | Reading, read-only pipelines and routine Git and `gh` steps are ignored, by command name; a finding that touched no file is not noticed |
| F12 Survive context loss | Partly | Context is restored on the next prompt after compaction; no save is asked for before it, and a Gateway restart loses the state |
| F13 Delegated agents | Partly | Binding, label and work tracking for subagents; the first turn of one can start before the plugin learns who started it |
| F14 Updates from elsewhere | Partly | Polled each prompt with `REQALL_API_KEY`; without one `reqall-context` asks the agent to |
| F15 Triage | Yes | `reqall-triage` |
| F16 Review | Yes | `reqall-review` |
| F17 Sleep | Yes | `reqall-sleep`, including dream review |
| F18 Check | Yes | `reqall-check` |
| F19 Dream | Yes | `reqall-dream` |

## Configuration

`plugins.entries.reqall.config` in `~/.openclaw/openclaw.json`. A value there
wins over the environment variable, except for the project name.

| Key | Environment | Default | Description |
|---|---|---|---|
| `autoContext` | `REQALL_AUTO_CONTEXT` | `inject` | `inject`, `reminder` (ask the agent) or `off` |
| `autoPersist` | `REQALL_AUTO_PERSIST` | `on` | `on` or `off` |
| `subscriptions` | `REQALL_SUBSCRIPTIONS` | `on` | Report changes made elsewhere |
| `contextLimit` | `REQALL_CONTEXT_LIMIT` | `5` | Records recalled |
| `openLimit` | `REQALL_OPEN_LIMIT` | `10` | Unfinished items listed |
| `persistIntervalMin` | `REQALL_PERSIST_INTERVAL_MIN` | `30` | Least minutes between save requests |
| `intentIntervalMin` | `REQALL_INTENT_INTERVAL_MIN` | `15` | Least minutes between intent reminders |
| `pollIntervalMin` | `REQALL_POLL_INTERVAL_MIN` | `0` | Least minutes between update polls |
| `projectName` | `REQALL_PROJECT_NAME` (wins) | — | Fixed project |

With a self-hosted `reqall` MCP server, set `REQALL_URL` as well: without it the
plugin does not know the key belongs there and makes no lookups of its own.

Also from the environment: `REQALL_API_KEY`, `REQALL_URL`,
`REQALL_WORKSPACE_ROOT`, `REQALL_MACHINE_NAME`.

## Project identity

The project is resolved from the agent's workspace directory with the shared
[naming contract](https://github.com/ReqallSystem/plugins/blob/main/doc/PROJECT_NAMING.md)
(`lib/project-policy.mjs` is vendored byte-for-byte from `@reqall/core`):
`REQALL_PROJECT_NAME` → `projectName` setting → Git `origin` → a labelled
`project_name: …` in the prompt → `.reqall.yml` → package identity →
workspace-relative path → `.machine/<host>/<user>`. A personal assistant whose
workspace is `~/.openclaw/workspace` usually lands on the machine project;
set `projectName` to share memory with a repo.

## Skills

- `reqall-context`: load memory for a task, including procedures
- `reqall-intend`: record agreed intent before starting
- `reqall-document`: record one item
- `reqall-persist`: save the session's work and link it to intent

Only when you ask for them:

- `reqall-triage`: turn issues into prioritized records
- `reqall-review`: walk through open records
- `reqall-check`: find missing links and specs that look finished
- `reqall-sleep`: consolidate memory
- `reqall-dream`: generate ideas from a sample of project memory

## Development

```bash
npm test   # offline node --test + npm pack --dry-run
```

To try it in a throwaway OpenClaw home, run
`openclaw plugins install --link --accept-capabilities .` with `HOME` and
`OPENCLAW_STATE_DIR` pointed at a temporary directory.

## License

MIT
