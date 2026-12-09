# omp-sync

Realtime, conflict-safe sync of **user-level omp state** across your own machines on a Tailscale tailnet (or a trusted LAN). File-level replication with content hashes, per-path ancestry, clean three-way text merges, session union merges, and data-preserving conflict copies.

## Quick start (local clone)

Prerequisites: omp on each machine; Tailscale signed into the **same tailnet user** on each machine for automatic discovery (or use token pairing on a trusted LAN); git is optional but recommended for clean text merges.

### 1. Clone and install the plugin

```bash
git clone https://github.com/eshahrabani/omp-sync.git ~/git/omp-sync
cd ~/git/omp-sync
omp plugin link "$PWD"
```

`omp plugin link "$PWD"` symlinks this checkout into `~/.omp/plugins`, so `git pull` updates the plugin without reinstalling. `omp plugin install "$PWD"` is equivalent for a local path. Confirm it registered:

```bash
omp plugin list
# ● omp-sync@0.2.1
```

### 2. Restart omp

Quit every omp session and start omp normally. Do **not** pass `--no-extensions` during the first run: that flag disables plugin discovery. The first main session starts the background daemon automatically.

### 3. Run the setup wizard

```text
/sync setup
```

Choose **Tailscale** for zero-touch same-user discovery, or **token** for LAN/manual pairing. The wizard sets the port, bind mode, autostart, and history preference, and offers to pin machines it already sees.

### 4. Add your other machines

Open `/sync` at any time to see the dashboard and live peer indicators.

Repeat steps 1–3 on each machine. With Tailscale same-user auth, no peer list is needed: online machines connect automatically. Verify with:

```text
/sync status
/sync machines
```

Pin a discovered machine explicitly with `/sync add`, or block one with `/sync remove` (blocked machines go into `ignorePeers` and cannot reconnect until `/sync add` or unblocking them).

Token mode prints an `omp-sync://…` payload from `/sync setup` (or `/sync pair`). On the other machine run `/sync join <payload>`.

### Verify and troubleshoot

```text
/sync doctor          # config, Bun runner, git, roots, secret fields, daemon checks
/sync peers           # connected peers
/sync log 50          # daemon log tail
```

If `/sync` is missing, run `omp plugin list --json` and make sure `omp-sync` is enabled, run `omp plugin doctor`, then restart omp. If the daemon does not start, `/sync doctor` names the missing Bun runner or root.

### Update or uninstall

```bash
cd ~/git/omp-sync
git pull
# restart omp; the symlinked plugin is already updated
```

```bash
# stop the daemon first, then remove the plugin
/sync stop
omp plugin uninstall omp-sync
```

Uninstalling leaves `<config-root>/sync/` (config, token, index, status) in place; delete it only if you want to reset this machine.

## What it does

One background daemon per machine watches your omp user roots and mirrors changes over an authenticated WebSocket/HTTP mesh. Every peer reconciles manifests by content hash, so restarts and missed events converge without copying whole trees.

- **Full mesh** — every node connects to every other node; no leader.
- **Deterministic** — SHA-256 content hashes, per-path ancestor chains, hybrid logical clocks for metadata ordering.
- **Conflict-safe** — identical edits converge; disjoint text edits merge cleanly; everything else keeps both versions as a conflict copy.
- **Sessions merge by entry id** — two machines appending to the same session produce one transcript with the union of entries.
- **Prompt history merges row-by-row** in SQLite (never copies the database file).

## Requirements

- omp on every machine, same user.
- Tailscale signed into the **same tailnet user** on every machine (`tailscale up`). Same-user peers are discovered automatically.
- Git is optional but recommended: clean 3-way merges use `git merge-file`. Without it, divergent text becomes conflict copies (still data-safe).

## Other install sources

```bash
omp plugin install <git-url-or-npm-spec>
```

The clone-based quick start above is the recommended path when you have the repository locally.

## First run

State and config live in `<config-root>/sync/` (`<config-root>` is `PI_CONFIG_DIR`, default `~/.omp`):

| File | Purpose |
| --- | --- |
| `config.json` | Configuration (mode `0600`) |
| `token` | 32-byte base64url pairing token (created in every auth mode) |
| `node.json` | Stable node id |
| `state.db` | SQLite index of file hashes, ancestors, conflicts, peers |
| `status.json` | Live daemon status for the extension and tools |
| `objects/` | Last-known versions used as 3-way merge bases |
| `backups/` | Original bytes for session conflict copies |
| `logs/daemon.log` | Rotating JSON-lines log (10 MiB, `.1`/`.2`) |
| `daemon.sock` | Control socket (mode `0600`) |

Roots:

- config root: `PI_CONFIG_DIR`, else `~/.omp`
- data root: `$XDG_DATA_HOME/omp` when that directory exists, else the config root

Both roots are always represented. On a machine with a single `~/.omp` tree and another with XDG-relocated data, canonical path roles collapse labels so peers agree (`agent/sessions/**` is data; `agent/config.yml` is config).

`PI_CODING_AGENT_DIR`, when set to a directory outside both roots, becomes an additional `agent` root.

## Commands

| Command | Behavior |
| --- | --- |
| `/sync setup` (or `wizard`/`init`) | Interactive wizard: Tailscale vs token mode, port, bind, autostart, history, pin discovered machines |
| `/sync` | Opens the full-screen dashboard in the TUI, or prints a status summary elsewhere |
| `/sync status` | One-line status summary |
| `/sync ui` (or `dashboard`) | Open the full-screen dashboard explicitly |
| `/sync add [host[:port]]` | Pin a machine; no argument opens the discovered-machine picker |
| `/sync remove [host[:port]]` | Remove and block a machine; no argument opens a picker (select an ignored row to unblock) |
| `/sync machines` | Configured, auto-discovered, connected, and ignored machines |
| `/sync start` | Spawn the daemon |
| `/sync stop` | Stop the daemon |
| `/sync restart` | Stop, wait, spawn |
| `/sync now` | Force a full scan and peer reconciliation |
| `/sync peers` | Per-peer name, address, connection, last sync, error |
| `/sync peer add/remove [host[:port]]` | Aliases for `/sync add` and `/sync remove` |
| `/sync discover on\|off` | Toggle Tailscale peer discovery |
| `/sync conflicts` | Up to 10 open conflicts with copy path and age |
| `/sync resolve <root>:<path> <keep-local\|take-remote\|keep-both>` | Resolve a path; path may contain spaces |
| `/sync pair` | Print an `omp-sync://` pairing payload (token/auto auth) |
| `/sync join <payload>` | Adopt a token, add the peer, switch to token auth |
| `/sync doctor` | Config, state dir, Bun runner, git, roots, secret-field warnings, daemon checks |
| `/sync log [n]` | Tail the daemon log (default 20 lines) |

The model can call the read-only `sync_status` tool to read the same status and open conflicts.

## Dashboard

In an interactive terminal, run `/sync` (or `/sync ui`) to open a full-screen dashboard with live status indicators:

```text
┌──────────────────────────────────────────────────────────────┐
│ omp-sync  0.2.1   ● RUNNING                                  │
│ elan-desktop-omen  auto · 100.72.59.94:38471                  │
│ FILES 18,140   DATA 1.8 GiB   PENDING 0   APPLIED 0          │
│ CONFLICTS 0   HISTORY 1,144 rows                             │
│ PEERS 1 connected / 2 known                                  │
│ ● thinkpad  100.71.35.45:38471  connected · 3s ago           │
└──────────────────────────────────────────────────────────────┘
```

Keys:

| Key | Action |
| --- | --- |
| `s` | Start or stop the daemon |
| `n` | Request an immediate sync |
| `r` | Refresh |
| `c` | Toggle the conflict panel |
| `l` | Toggle the log panel |
| `w` / `a` / `x` | Open setup / add machine / remove machine |
| `q` or `Esc` | Close |

Machines discovered through Tailscale are shown by readable machine name (for example `Elan-Server` or `elan-thinkpad-z16`) instead of only a `100.x` IP. Existing address-only peers are upgraded automatically; names are stored in `peerNames` in `config.json` and never used for authentication.

While a session is open, the status line shows `sync ● N peers`, `sync ⚠ N conflicts`, or `sync ○ off`. A compact prompt widget appears only when the daemon is stopped, a fixed port is missing, conflicts are open, or the daemon reports an error.

RPC, print, and headless modes cannot mount the dashboard; `/sync` prints the summary there. The dashboard needs the interactive TUI.

## Setup and machines

Run `/sync setup` on each machine. The wizard asks for:

1. **Tailscale** (recommended) or **pairing token**.
2. Daemon port (empty keeps the current value).
3. Token mode only: listen on all interfaces (LAN/Tailscale) or loopback only.
4. Autostart with omp, and whether to sync prompt history.

Tailscale mode sets `auth: "auto"` (same-user `tailscale whois`, token fallback), `bind: "auto"`, and `discover: true`. Online machines signed into the same tailnet user connect automatically with **no peer list**; `/sync machines` shows them and `/sync add` pins one explicitly. The wizard offers to pin any machines it already sees.

Token mode sets `auth: "token"`, turns discovery off, and prints an `omp-sync://…` pairing payload. Choose **all interfaces** for a real machine-to-machine setup; loopback-only cannot be reached from another machine. Run `/sync join <payload>` on the other machine (or copy the token and use `/sync add <host:port>`). Pairing writes the shared token to both machines' `sync/token`.

Removing a machine with `/sync remove` deletes it from `peers` and adds it to `ignorePeers`, so discovery cannot reconnect it. Use `/sync add` (or select the ignored row in `/sync remove`) to allow it again. Turning `/sync discover off` stops automatic same-user connections entirely.

omp ships a built-in `/sync` (memory consolidation). This plugin intercepts `/sync …` before command expansion so the commands above always win; the built-in is shadowed while the plugin is enabled. The same surface is available as `/omp-sync …`.

## Configuration

`config.json` (defaults shown):

```json
{
  "version": 1,
  "port": 38471,
  "bind": "auto",
  "discover": true,
  "peers": [],
  "ignorePeers": [],
  "auth": "auto",
  "autostart": true,
  "debounceMs": 300,
  "scanIntervalMs": 5000,
  "maxAncestors": 8,
  "maxMergeBytes": 8388608,
  "includeSecrets": false,
  "syncHistory": true,
  "allowLoopback": false,
  "exclude": []
}
```

- `bind`: `auto` uses the first Tailscale IPv4, falling back to `127.0.0.1`. `tailscale` requires a Tailscale IP. `loopback`/`all`/an explicit IP are available for LAN or tests.
- `auth`: `tailscale` (same-user `tailscale whois`), `token`, or `auto` (same-user first, token fallback).
- `allowLoopback`: allow loopback requests with no token (off by default; tests opt in).
- `maxAncestors`: 4–32, default 8.
- `maxMergeBytes`: files above this are copied/conflicted, never merged.
- `ignorePeers`: machine names, hostnames, IPs, or `host:port` entries excluded from discovery and connections. `/sync remove` adds entries here so auto-discovery cannot immediately reconnect a removed machine.
- `exclude`: extra glob patterns; `**`/`*`/`?` supported.

The daemon watches `config.json`, validates changes, and restarts the affected runtime (scanner, peers, listener). Invalid JSON keeps the last good config and records an error; the daemon never crashes on bad config.

## What syncs

User roots only — project `./.omp` directories are repository-owned and never scanned.

Synced: `agent/config.yml`, `mcp.json`, `models.yml`, skills, memories, profiles, plugin manifests/lockfiles, sessions (`agent/sessions/**`), blobs (`agent/blobs/**`), and other regular files not excluded.

Excluded by default: credential stores (`agent.db`, `models.db`, `skill-descriptions.db`, `stats.db` and their WAL/SHM), `secrets.yml`, `secret-placeholder.key`, `auth-broker.token`, `auth-gateway.token`, `.env*`, `run/`, `cache/`, `predict/`, `terminal-sessions/`, `plugins/cache/`, `node_modules/`, `.git/`, locks/temp files, logs, reports, and the sync state directory itself.

`includeSecrets: true` re-enables only the plaintext config files (`secrets.yml`, `.env*`, `secret-placeholder.key`). It never enables `agent.db` or auth tokens.

### Warning: synced config can contain credentials

`config.yml`, `mcp.json`, `models.yml`, and `plugins/omp-plugins.lock.json` are replicated **as-is**. They may contain literal API keys, bearer tokens, or `apiKey` fields. `includeSecrets` does not scrub file contents. Use environment-variable references where possible; `/sync doctor` warns when these fields are found.

### Plugins

Plugin manifests and lockfiles sync; `node_modules/` does not. Run `omp plugin install` on the other machine after a plugin change.

### Remote changes land on disk

omp's settings watcher picks up `config.yml` automatically. MCP servers and skills may need `/mcp reload` or an omp restart to take effect.

## Conflicts

The reconciler classifies each incoming version:

- **SAME** — identical content; later HLC supplies mode/mtime.
- **FAST_FORWARD** — remote descends from local; apply it.
- **IGNORE** — local descends from remote.
- **DIVERGED** — apply these rules:
  - both deleted → stay deleted;
  - deletion vs edit → ancestry decides; otherwise the content is kept (never silently deleted);
  - both edited text with a known base → clean `git merge-file` merge (validated JSON for `.json`), broadcast as a merge;
  - both sessions with the same id → entry union merge, preserving all ids and parents;
  - otherwise → conflict copies.

A conflict copy is named `<name>.sync-conflict-<first16-of-other-hash><ext>` and contains the other version. The canonical path keeps local content and is marked conflicted until resolved; later incoming versions are preserved as additional content-hash-named copies (up to 16 pending). Session conflicts are **forked**: the copy gets a fresh session id, `parentSession` points at the original, and the original remote bytes are backed up under `sync/backups/`.

Resolve with `/sync resolve <root>:<path> <keep-local|take-remote|keep-both>`. `take-remote` picks the newest pending version; other preserved copies remain on disk. The resolution propagates to peers.

First sync (no common ancestor) adopts the higher `(mtime, hash)` deterministically, writes the loser as a copy on both sides, and does **not** mark the path conflicted.

## Prompt history

`history.db` is discovered at `agent/history.db` and `profiles/*/agent/history.db`. Peers exchange a canonical, sorted JSON export (digest-addressed) and merge in a transaction:

- prompts: earliest `created_at`, maximum `use_count`, lexicographically smaller non-null `cwd`/`session_id`;
- session titles: later `updated_at` wins, ties break on the greater title;
- recaps: deduplicated by `(session_id, created_at, recap)`;
- the FTS index is rebuilt after import.

A missing database is created with the current omp schema. History **deletions are not propagated in v1**; a deleted prompt may reappear from another machine.

## Daemon lifecycle and security

The daemon is spawned detached through omp's embedded Bun, holds a singleton control socket, and survives omp exit. After a reboot, the first omp launch starts it again. `--verbose` mirrors logs to stderr; the extension spawns with ignored stdio, so normal logs are file-only.

Optional boot-time unit (`~/.config/systemd/user/omp-sync.service`):

```ini
[Unit]
Description=omp-sync daemon
After=network-online.target

[Service]
ExecStart=%h/.local/bin/omp-sync-daemon
Restart=on-failure

[Install]
WantedBy=default.target
```

Point `ExecStart` at a launcher that runs the daemon entry with Bun, e.g.:

```bash
#!/bin/sh
exec env BUN_BE_BUN=1 omp /path/to/omp-sync/src/daemon/main.ts
```

Security model:

- transport is WireGuard/Tailscale-encrypted; there is **no TLS in the app**;
- `auth: tailscale` requires `tailscale whois` to report the same tailnet user for the peer IP;
- `auth: token` uses a constant-time comparison against `<stateDir>/token` (mode `0600`);
- loopback is not trusted unless `allowLoopback` is explicitly enabled;
- no token or file content is logged; state and status files are `0600`;
- token mode over plain TCP is intended for loopback/LAN testing or a trusted network.

## Limitations

- `agent.db` (provider auth, OAuth refresh state, encrypted user secrets) is never synced: **re-authenticate providers and MCP servers on each machine**.
- `$$…$$` secret placeholders already written into synced sessions may not resolve on another machine.
- OAuth and MCP credentials must be established per machine.
- Prompt-history deletions do not converge (see above).
- Project-level `./.omp` config is not synced.
- Machine-local stores are not synced: `agent.db` (auth/settings/usage), `models.db`, `stats.db`, `skill-descriptions.db`, `predict/`, `cache/`, `terminal-sessions/`, `run/`. omp rebuilds caches; credentials must be re-established.
- Disk/write failures keep the pending entry and retry; a failed apply never deletes the local source.
- Clock skew can change first-sync winner choice or metadata ordering, but content correctness relies on hashes/ancestry, so it cannot cause a silent overwrite.
