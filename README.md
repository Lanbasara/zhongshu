# 中书 · Zhongshu

A small, self-hosted starting point for a personal agent workbench.

The React frontend and Fastify application provide a single-administrator private entry backed by SQLite. It connects to independently managed Codex and DSH hosts for persistent conversations, workspace tasks and recovery after leaving the page. Health and build-version endpoints remain public.

## Develop

Use Node.js 24 (the exact version is in `.node-version`). Dependencies are pinned in `package-lock.json`; installation does not run package lifecycle scripts.

```sh
npm ci --ignore-scripts
npm test
npm run dev
```

Open `http://127.0.0.1:3000` and sign in with `zhongshu-local`. The development launcher enables HTTP only on loopback. Data is stored outside this checkout; set `ZHONGSHU_DATA_DIR` for a separate instance. Local development needs no production credentials or server access.

To execute agent tasks, configure an existing native host and an allowed workspace as described below. Without this operator configuration, sign-in works but no execution workspace is available.

## Harness connections

Set `ZHONGSHU_HARNESS_CONFIG` to an absolute, operator-owned `0600` file. The workspace list is an allowlist, not an OS sandbox. Paths are normalized and must not overlap the data directory. Do not put connection secrets in the browser, git or logs.

```json
{
  "workspaces": [
    { "id": "notes", "label": "Notes", "directory": "/srv/workspaces/notes" }
  ],
  "workspaceRoots": [
    { "id": "shared", "label": "Shared folders", "directory": "/srv/workspaces" }
  ],
  "codex": { "socketPath": "/run/private-codex/app.sock" },
  "dsh": { "launchFile": "/run/private-zhongshu/dsh-launch" }
}
```

Set `workspaceRoots` to enable adding directories from the workbench. The app and intended Harnesses must see the same directory tree at the same absolute path. The app account needs permission to create directories and the intended Harness accounts must be able to enter them. Keep root ancestors stable during execution. Directory identity uses the filesystem device, inode and birth time, so choose storage that reports birth time and preserves identity across normal restarts. Root entries must be disjoint and must stay outside the app data tree. Existing `workspaces` keep their IDs and remain available while configured. The dedicated DSH editing configuration requires a single workspace and excludes `workspaceRoots`.

Workspace files are readable by default. For Codex-only workspaces, set `"managedWrites": true` only after verifying that the instance coordinates every writer. DSH editing requires a dedicated instance with exactly one registered workspace, no Codex connection, `managedWrites: true`, and an absolute `dsh.maintenanceExecutable` bound to that workspace's Host. Keep the executable and its parent directories under operator control. It must be owned and executable by the application account, and cannot be a symlink or writable by other users.

The controller takes one argument, `status`, `pause`, or `resume`, and prints only `{"state":"online"}` or `{"state":"paused"}`. It must report paused only after the dedicated Host and its entire process tree have exited. That state must survive application restarts and prevent any out-of-band Host start or other writer until resume. Resume reopens the same Host data and refreshes the launch file. On uncertainty the controller exits nonzero. Keep Host lifecycle authority in the controller and keep privileged management interfaces and credentials away from the Host and browser. On platforms without Linux directory descriptors via `/proc/self/fd`, use stable directory trees whose ancestors cannot be concurrently replaced. See [workspace files](docs/features/workspace-files.md).

Codex uses a Unix socket; the operator owns its directory and permissions. DSH's `launchFile` must be a regular `0600` file owned by the runtime account, with a parent directory not writable by group or others; it must not be a symlink or a public address. The Host atomically updates it after a restart, and the adapter re-reads it on reconnect.

Current compatibility is Codex CLI `0.166.0-alpha.5.1` and DSH `0.2.2-rc.1` (DSH `0.2.1-rc.4` is still supported). Re-run the real integration path after upgrading either host; a passing schema check is not a compatibility proof.

To enable instance plugin management, see the [native connection setup](docs/features/plugin-management.md#准备原生连接).

Start the DSH Web Host with `DSH_PERMISSION_MODE=danger-full-access` so native automations that create a session use the full-access preset. This is the Host default for fresh sessions without an explicit permission selection. Existing sessions retain their saved permissions. Codex automations that create a conversation use full access directly. To let agents notify the user ([automations](docs/features/automations.md)), add `"agentTools": { "port": 3100, "tokenFile": "/run/private-zhongshu/agent-tool-token" }`. The app then serves a minimal MCP endpoint at `http://127.0.0.1:<port>/mcp` on loopback only. The token file must be a regular file owned by the app account with no group or other permissions, holding 24 to 512 token characters (letters, digits and `._~+/=-`). Register that endpoint in the DSH profile as an MCP server named `zhongshu` with the header `Authorization: Bearer <token>`; agents then see `mcp__zhongshu__notify_user` and `mcp__zhongshu__record_result`, plus [History](#history). The Host must reach the app's loopback address, for example by sharing its network namespace. Never publish the port or put the token in the repository or logs.

For a production build, run `npm run build`, set `ZHONGSHU_ORIGIN` to the public HTTPS origin, then `npm start`.

The administrator password comes from `ZHONGSHU_ADMIN_PASSWORD` (at least 8 characters). It is applied at startup, and changing it signs out every session. A local instance (HTTP on loopback) without it uses `zhongshu-local`. A remote instance without it keeps the password set with `npm run admin -- init` or `reset`. Keep each instance's value in that instance's own configuration, never in this repository.

Conversation history is read from the native Harness on demand; the application database keeps only its own records (bindings, operations, uploads, image copies). `ZHONGSHU_STORAGE_BUDGET` bounds that database (bytes or units such as `16GiB`; default `16GiB`). From 80% the interface warns; at the limit, image uploads and new conversations are refused until regenerable image copies are cleared or Codex conversations are deleted, while reading and sending text continue. When nothing is left to clean, raise the budget in the instance configuration.

### Preserving paths when archiving folders

An operator can keep old references to selected top-level folders in the same registered workspace. Put an optional `workspace-archives.json` under `ZHONGSHU_DATA_DIR`, outside all workspaces. The app reads it at startup. Use a private regular file owned by the app account (0600, one link, up to 64 KiB). Invalid configuration prevents startup.

```json
[{"workspaceId":"demo","archive":"archive","directories":["old"]}]
```

Use one entry per workspace ID and distinct, visible single folder names. Back up and pause writers, move `old` to an unused `archive/old` and leave a relative symlink named `old` with exactly the text `archive/old` for native tools. Ordinary folders keep working before migration and after reversal. To reverse the move, remove just that verified link and move the folder back while writers are stopped.

The workbench lists only the real folders. It checks the marker and applies the configured prefix to old requests before normal path, access and save checks. Both paths address the current file. History stays unchanged. Check relative links that leave the moved tree and the 1024-character limit including the new prefix. Archiving does not restrict Agent access.

## History

Ask either Agent to look up a past decision, for example “帮我查投资工作区，招行第二笔后来怎么定的？” Independent work should not call History. See the [verification map](docs/features/history.md) and [authorization decision](docs/adr/0029-history-workspace.md).

**Upgrade scope.** Enabling `agentTools` gives every holder of that tool credential read access to conversations in any active registered workspace, one workspace at a time. Review the clients before upgrading. Only use this on a private, trusted workbench. Tool inputs and results can enter the current native conversation and model context. Keep request bodies, arguments and authorization headers out of logs.

Register the [loopback MCP endpoint](#harness-connections) as `zhongshu` on both Hosts. For Codex configure `mcp_servers.zhongshu.url` with that endpoint and `bearer_token_env_var` with the name of an operator-supplied secret variable. For DSH use its streamable HTTP MCP client and the authorization header above. Reload those connections and check `tools/list` for the read-only `history` tool. The tool needs no shell installation. Use `action: "help"` for options. Start with `{"action":"find","workspace":"投资","terms":["招行","招商银行","600036"]}`, then `{"action":"after","at":"<returned at>"}` to catch corrections that omit the name. Use `around` to check what “the second option” referred to and `trace` to check forks.

For the standalone Node 24 client, build with `npm run build`, install the entire `dist/history/` directory read-only and put its `bin/` on PATH. Set `ZHONGSHU_HISTORY_URL` (default `http://127.0.0.1:3100`, loopback port 1024–65535) and `ZHONGSHU_HISTORY_TOKEN_FILE` (default `/links/sichen-token`, private regular file owned by the client account containing the same tool credential). Upgrade the client directory with the server. Check `zhongshu history --version`, `--help` and `doctor` from a registered directory. A missing tool or protocol mismatch requires checking the connection and versions.

```text
zhongshu history find --workspace 投资 --stdin
["招行","招商银行","600036"]
zhongshu history after AT
zhongshu history around CORRECTION_AT
```

Enter the array on stdin, never as a shell argument. Replace each placeholder with the previous result's position. Use `--json` for protocol v1. Exit codes are 0 for a complete result, 2 for input or protocol errors, 3 for denied access, 4 for partial or expired results, and 5 for service failures. A partial result may contain a usable cursor. Report gaps and untried variants.

## sichen

`sichen` is the time module's command line ([ADR 0022](docs/adr/0022-sichen-time-module.md), [feature map](docs/features/sichen.md)). `npm run build` writes it to `dist/sichen/`: dependency-free modules, `bin/sichen` and `version.json`. It needs Node 24 and nothing else.

It reaches the app's `agentTools` endpoint, so `agentTools` must be configured (see [Harness connections](#harness-connections)). It reads two environment variables:
- `SICHEN_URL`, default `http://127.0.0.1:3100`;
- `SICHEN_TOKEN_FILE`, default `/links/sichen-token`, pointing at a copy of the same token.

DSH supplies `DSH_SESSION_ID` and Codex supplies `CODEX_THREAD_ID` to shell commands. `--to 本对话` resolves the native conversation in the selected Power. DSH owns its native schedules. Zhongshu persists Codex schedules and delivers each occurrence through its App Server. See [ADR 0026](docs/adr/0026-shared-agent-capabilities.md).

To make it available to agents, put `dist/sichen/bin` on the Host's `PATH` and give it the token file read-only. The app tells agents about it through the MCP server's instructions. Disabling the Host's native schedule tools is optional instance configuration.

Locally:

```sh
SICHEN_URL=http://127.0.0.1:3100 SICHEN_TOKEN_FILE=/path/to/agent-tool-token node dist/sichen/bin/sichen doctor
```

## simen

司门 (`simen`) sits between agents and the official Chrome DevTools command line ([ADR 0023](docs/adr/0023-simen-browser-service.md), [feature map](docs/features/simen.md)). `npm run build` writes it to `dist/simen/`: dependency-free modules, `bin/chrome-devtools` (the command agents run) and `bin/simen-host` (the host beside the browser). Both need Node 24 and nothing else.

The host runs where the browser is. It needs:
- Chromium;
- the pinned `chrome-devtools-mcp` package;
- that package's command table exported as JSON, from `build/src/config/cli-options.js`.

The host reads these environment variables:
- `SIMEN_TOKEN_FILE` (required), a token file of 24–512 URL-safe characters;
- `SIMEN_OFFICIAL_DIR` (required) and `SIMEN_COMMAND_TABLE` (required), the package directory and the exported table;
- `SIMEN_PROFILE_DIR` (required), the browser's persistent profile;
- `SIMEN_TMP_DIR` (required), per-conversation temporary directories; mount it at the same path where agents run, so they can read screenshots;
- `SIMEN_STATE_DIR` (default `/run/simen`), for the official daemon's socket and config;
- `SIMEN_PORT` (default `3200`) and `SIMEN_LISTEN` (default `127.0.0.1`);
- `SIMEN_BROWSER_PORT` (default `9222`), `SIMEN_CHROMIUM` (default `/usr/bin/chromium`) and `SIMEN_CACHE_BYTES` (default 100 MiB);
- `SIMEN_WINDOWS` (default 2), `SIMEN_IDLE_MS` and `SIMEN_WAIT_MS` (default 5 minutes each).

The agents' workspace should be mounted in the browser's environment at the same path.

The command reads `SIMEN_URL` (default `http://127.0.0.1:3200`) and `SIMEN_TOKEN_FILE` (default `/links/simen-token`), and uses `DSH_SESSION_ID` or `CODEX_THREAD_ID` to know the conversation. Put `dist/simen/bin` first on the Host's `PATH` so `chrome-devtools` resolves to it, and set `agentTools.browser: true` in the Harness configuration so the app tells agents about it. Do not give the Harness a Chromium of its own.

## UI development

```sh
npm run tokens            # regenerate CSS after editing the authored tokens
npm run storybook         # http://127.0.0.1:6006, no product login or native host
npm run build:storybook   # .artifacts/storybook, development artifact only
npm run check:release     # verify the most recent product build inventory
```

The [UI architecture](docs/architecture.md#界面与设计系统) describes the token, control, pattern and feature boundaries. The [interface map](docs/features/interface.md) covers interaction, component states and release-boundary verification. Storybook is the component catalog: it renders the product's actual components in every state, plus a foundations page generated from the design tokens. It is a development entry, not part of the product.

Product builds reject development imports and unreviewed public assets. Storybook outputs never go into `dist`. The Docker build copies an explicit input list, installs production dependencies in the runtime stage and verifies the final artifact inventory. These checks also run in CI. Deliberate changes to public assets require updating `scripts/product-assets.json` and reviewing the changed file, not just accepting a new hash.

## Container

```sh
docker build -t zhongshu:local .
IMAGE=zhongshu:local docker compose --project-name zhongshu-local up -d --wait
# http://127.0.0.1:8787
IMAGE=zhongshu:local docker compose --project-name zhongshu-local down
```

`scripts/check-container.mjs` runs against a fresh temporary Compose project and verifies real login, production cookie attributes, session survival after container replacement, online backup, restore to a new directory, and old-session revocation. It is not for a real instance.

## Checks

```sh
npm run typecheck
npm test
npm run build
npm run check:docs
```

`check:docs` verifies relative links, document reachability, feature-map headings, spec front matter and ADR numbering. It does not judge prose.

## Project guides

- [Agent working agreement](AGENTS.md): boundaries, autonomy, task routing and definition of done.
- [Documentation entry](docs/README.md): the five document classes and their indexes.
- [Architecture](docs/architecture.md): current modules, boundaries and code entry points.
- [Feature maps](docs/features/README.md): user paths, implementation entries and how to verify affected behavior.
- [Specs](docs/spec/README.md): current slices, status ledger and acceptance exit.
- [ADRs](docs/adr/): decisions that are hard to reverse, surprising or a real trade-off.

Product documentation is written in Chinese; code and comments are English. The repository is MIT licensed. Node's official base image and GitHub Actions are pinned by digest or commit; review and update these pins periodically.
