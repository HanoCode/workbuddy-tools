# WorkBuddy Tools

> Turn multi-account upkeep from endless clicking into one floating panel backed by one local service.
> **Account pool · Session continuity · Auto check-in · Free-quota tracking · External models** | v0.5.7 | macOS / Windows / Linux | AGPL-3.0

[简体中文](./README.md) · [LICENSE](./LICENSE) · [Full Console](http://127.0.0.1:47832/console)

![WorkBuddy Tools accounts panel](./docs/assets/panel-accounts.png)

*Live panel screenshot: 8 tabs, account pool, credits, free-quota remaining and reset countdown at a glance.*

---

## 1. Why this exists

Managing several WorkBuddy accounts means repetitive friction: checking in one by one, losing chat history and long-term memory on account switch, missing expiring credits, opening official pages just to see remaining free quota, hand-editing `models.json` for external models.

WorkBuddy Tools takes a deliberately narrow path: **it never modifies official client files, never clicks the UI on your behalf, and never provides bulk registration**. A floating panel is injected into the WorkBuddy window; all data, scheduling and credential handling live in a local daemon. The panel is the view; the daemon is the engine.

| Boundary | Detail |
|---|---|
| CDP injection | UI only; no page scraping, no input automation, no clicks on official buttons |
| Data plane | Loopback HTTP `127.0.0.1:47832` with a local token |
| Credentials | Byte-for-byte backups of official login files (0600); **tokens are never returned by the API** |
| Ownership | Everything stays on your machine; encrypted export / import supported |

---

## 2. Architecture: the panel looks, the daemon works

![WorkBuddy Tools architecture](./docs/assets/architecture.png)

- `channels/cdp.js`: debug-port probe, panel injection / re-injection, mount self-healing; hides the official dev-mode performance overlay via CSS only.
- `platform-paths.js`: single source of truth for macOS / Windows / Linux paths (app-support root, extension data root, login credentials, client binary candidates).
- `bin/wdctl.js`: unified cross-platform lifecycle entry; `boot-client.js` handles client launch and panel injection once the daemon boots.
- `adapter.js`: centralized official endpoints (primary + fallback prefix) and capability matrix `GET /api/capabilities`.
- `verify.js`: never trusts a bare HTTP 200 — check-in, claim, redeem and activity are confirmed by reading back server state (`CLAIMED / ALREADY / PENDING / UNVERIFIED …`).
- `pool-select.js`: weighted selection, credit floor, cooldowns / circuit breaking, group filtering, multi-slot schedules with jitter.
- `scheduler.js`: always-on schedule — token keepalive, activity keepalive, check-in, health inspection, reward sweep, auto switch.
- `session-keep.js` / `session-fork.js` / `session-sync.js` / `session-maint.js`: session continuity, anchor-based forking, incremental sync and copy repair.
- `usage.js` / `free-quota.js`: token & credit usage statistics, read-only free-quota queries and reset-time normalization.
- `doctor.js` / `groups.js` / `trash.js` / `config-pack.js`: redacted self-check, groups, recycle bin and credential-free config packs.
- `daemon.js` / `handlers.js` / `switch-flow.js`: boot orchestration, HTTP handlers, account-switch transaction and crash recovery.
- `server.js` / `core-routes.js` / `routes.js` / `console-page.js`: HTTP security layer, core routes, extension route table, local console page.
- `panel/panel.js` + `panel/src/*.js`: Apple HIG style injected panel (8 tabs; split by domain, assembled into one IIFE at injection).

---

## 3. Account switch: 6 steps behind one click

![Account switch flow](./docs/assets/switch-flow.png)

Switching is not "overwrite one file": back up current credentials → write target credentials → `accountSnapshot` navigation (no restart needed) → full copy of source sessions (JSONL rebinding + SQLite transaction + lineage idempotency) → merge agent long-term memory (in-place marker refresh, chain carry-over protection) → JWT identity verification with automatic restart on mismatch.

The switch runs as an asynchronous daemon task, so navigation or a client restart cannot break it. The task is persisted in `switch-task.json`; if the daemon dies mid-way, restart automatically resumes session continuity and memory migration.

---

## 4. Inside the panel

### Accounts · pick the right account at a glance

Each card shows credits and expiry, health state, check-in badge, plus a **free-quota remaining tag and reset countdown tag** (e.g. `Free 10%`, `Reset 22h13m`). Hover for per-model remaining percentages and exact absolute reset times. The active account is the only solid-accent badge; abnormal states surface first.

### Models · free quota and external providers

![Free-quota card](./docs/assets/panel-models.png)

The top card reads official promotion info and per-account free-quota percentages (read-only: no quota consumed, no model switching), with lowest remaining, reset countdown and exact reset time. Below it, custom "provider → models" definitions sync to official `models.json`, with CC Switch / Magpie import and per-model testing; API responses never include secret keys.

### Other six tabs

| Tab | Highlights |
|---|---|
| Sessions | Per-account session counts, lineage map, manual sync, anchor-based forking, test-copy cleanup |
| Automation | Auto check-in toggle / run now / sweep details / cadence |
| Growth | Streaks, makeup cards, task claims, tier redemption, reward sweep |
| Usage | 7/30/90-day token & credit stats (by model / by account), credit sync |
| System | Capability matrix, token/activity keepalive, rate limits, sleep prevention, autostart, updates, doctor self-check, groups / trash / config pack |
| Settings | Scheduling & safety switches, instance management, client restart and panel re-injection |

CLI included: `npm run cli -- status|accounts|credits|limits|checkin|sweep|switch|doctor|todo|groups|trash|config|pack` (with `--json`).

---

## 5. Quick start (macOS / Windows / Linux, Node ≥ 22.5)

| Platform | Start | Stop | Artifact |
|---|---|---|---|
| macOS | `sh start.sh` | `sh stop.sh` | `WorkBuddy-Tools-<v>-darwin.zip` |
| Windows | double-click `Start-WorkBuddy-Tools.cmd` | double-click `Stop-WorkBuddy-Tools.cmd` | `WorkBuddy-Tools-<v>-win64.zip` |
| Linux | `sh start.sh` | `sh stop.sh` | `WorkBuddy-Tools-<v>-linux.zip` |

All three archives contain the same pure-Node source (zero third-party dependencies); only the root launchers differ, and each ships a `.sha256`. The Windows `.cmd` files are pure CRLF / ASCII, preferring WorkBuddy's bundled Node runtime, then `node` on PATH, with a clear error if neither exists.

Unified entry (works on all platforms, wraps `node bin/wdctl.js`):

```bash
sh scripts/wdctl.sh start                 # start daemon + inject panel
sh scripts/wdctl.sh start --profile=ai   # WorkBuddy AI instance (47836 / 9225)
sh scripts/wdctl.sh stop                 # stop daemon and relaunch client in normal mode
sh scripts/wdctl.sh status               # platform / ports / injection / data dir
sh scripts/wdctl.sh dev                  # development mode (--watch auto restart)
sh scripts/wdctl.sh watchdog start|stop|status   # watchdog: exponential-backoff restart

bash scripts/relaunch-with-cdp.sh       # legacy macOS alias (equivalent to wdctl start)
sbin/pack.sh       # package three platform zips + individual SHA-256
sbin/release.sh    # tag + GitHub Release (uploads every platform asset)
npm test           # offline unit tests (HTTP auth / Pro gate / scheduler policy / platform matrix / regression)
```

> Requires Node ≥ 22.5 (built-in `node:sqlite` landed in 22.5; 22.13+ needs no experimental flag). `wdctl` and the daemon check the version at startup and print upgrade guidance. CI runs `npm test` on macOS / Windows / Linux via GitHub Actions.

Console: `http://127.0.0.1:47832/console`

Platform data roots (aligned with the official client layout, resolved by `platform-paths.js`):

| Purpose | macOS | Windows | Linux |
|---|---|---|---|
| App-support root (tool data) | `~/Library/Application Support` | `%APPDATA%` | `$XDG_CONFIG_HOME` (`~/.config`) |
| Extension data root (credentials) | same as app support | `%LOCALAPPDATA%` | `$XDG_DATA_HOME` (`~/.local/share`) |
| Login file | `<extension root>/CodeBuddyExtension/Data/Public/auth/<id>.info` | same | same |

Tool data lives in `<app-support root>/WorkDaddy` (shared with original WorkDaddy; existing backups work without migration); the AI instance uses `WorkDaddy-AI-lite`.

> Seeing a `CPU / Memory / FPS` overlay? It is the official dev-mode indicator, tied to the same `NODE_ENV=development` switch that keeps the CDP port from being stripped. The daemon hides it with CSS only.

### ⚠️ Client version limitation (verified)

WorkBuddy CN **5.14.1** strips `--remote-debugging-port` and similar switches early at startup, so the CDP panel cannot be injected (original WorkDaddy fails on that version too). The daemon data plane is unaffected.

| Client | Version | Panel injection | Notes |
|---|---|---|---|
| WorkBuddy CN | 5.14.1 | ❌ stripped | Auto backup, switching and `/console` still work |
| WorkBuddy AI | 5.11.7 | ✅ working | `sh scripts/wdctl.sh start --profile=ai` |

---

## 6. Security & live verification

**Security boundaries**: loopback only with `Host` restricted to loopback (DNS-rebinding guard); no credentials in responses; token-less `/api/summary` and `/api/client/relaunch` accept loopback origins only (third-party pages and sandboxed-iframe `null` origins are rejected); byte-level backups of official files (0600); no tokens in error logs; destructive operations (copy/directory repair, pruning, update apply/rollback) default to preview or require `confirm:true`; exported config packs contain no login credentials, tokens or model API keys.

**Capabilities that consume real calls should be verified one account at a time** (off by default or manually triggered):

1. `GET /api/capabilities` — confirm `keyring / sqlite / authfiles` are ok.
2. Token keepalive `POST /api/token/keepalive/run {force:true}` → inspect `GET /api/token/keepalive`.
3. Activity keepalive `POST /api/growth/keepalive {id, force:true}` → inspect heatmap and rate-limit ledger.
4. Reward sweep: "Sweep" button on Growth tab; results land in `lastSweepDetail`.
5. Session fork: `GET /api/session/anchors` → `POST /api/session/fork {id, until:'#n'}`.
6. Auto-update: the default path is GitHub Releases (`/api/release/*`: `status` → `check` → `apply`); `/api/update/*` (custom feed + ed25519 signature) is a legacy compatibility channel, now marked deprecated and only intended for custom manifests.
7. Cleanup operations: dryRun first, then `confirm:true`.
8. Read-back verification: `POST /api/checkin` / `POST /api/growth/sweep` should return `status / verified`.
9. Selection policy: `GET /api/select` → `POST /api/select/pick {dryRun:true}` → set strategy and groups.
10. Incremental session sync: `compare` → `POST /api/session/sync {dryRun:true}` before `confirm:true`.
11. Self-check & todo: `POST /api/doctor`, `GET /api/todo`, CLI `doctor|todo`.
12. Growth plus: `POST /api/growth/plus` on one account; `autoNightOwl` stays off by default.
13. Groups / trash / config pack: check `GET /api/config-pack/export` for absence of credentials before import.

### Cross-platform verification matrix (v0.3.1 measurements)

No Windows/Linux machine was available here, so these branches were covered by **platform injection** (child process with a spoofed `process.platform` plus matching env vars) and **real release artifacts**. `npm test` is the reproducible part (31 suites at v0.3.1: 7 matrix + 9 regression; expanded in later versions). Windows is additionally exercised by the GitHub Actions three-platform matrix.

| Verified | Windows | Linux | macOS |
|---|---|---|---|
| App-support / extension-data roots, login + app-level credential dirs | `%APPDATA%`, `%LOCALAPPDATA%` | `$XDG_CONFIG_HOME`, `$XDG_DATA_HOME` | `~/Library/Application Support` |
| Client binary candidates & discovery (faked install dirs) | `%LOCALAPPDATA%/Programs` → `WorkBuddy.exe` | `~/.local/share`, `/opt`, executable files only | `*.app` bundles |
| Autostart branch | schtasks (task name / `cmd.exe /c` command) | systemd user unit (`[Unit]` / `ExecStart` / `WantedBy`) | launchd |
| Client process detection | `powershell.exe` matched on `ExecutablePath`; empty output is not "running" | `ps`/`pgrep` | `ps`/`pgrep` |
| Unified entry `bin/wdctl.js status` (run under injected platform) | `platform win32`, default data root `%APPDATA%/WorkDaddy` | `platform linux`, default data root `$XDG_CONFIG_HOME/WorkDaddy` | live daemon v0.3.1 |
| Root launcher in package | `.cmd` static checks (no `cmd.exe`) | `sh status.sh` passes | `sh status.sh` passes |
| Artifact checks | 6 `.cmd` pure CRLF / ASCII, balanced parens, `cd` base and Node lookup chain | 3 root `.sh` exec bits + `sh -n` | same |

Artifacts & release: each archive has 66 files / 48 JS files; shared sources are byte-identical across all three; every packaged JS passes `node --check`; SHA-256 matches the local zips; the 3 zips downloaded from the v0.3.1 Release match the local rebuild entry-by-entry (66/66), with zip-hash differences caused only by entry timestamps.

**Boundary (still needs real machines)**: `cmd.exe` / `powershell.exe` / `schtasks` and `systemctl --user` were not executed; platform injection does not change Node's `path` implementation (posix here), so Windows backslash paths rest on `path.win32` semantics and the official layout convention.

## Troubleshooting: "Cannot connect to local service"

```bash
curl -s http://127.0.0.1:47832/api/ping   # no response means daemon is down
sh scripts/wdctl.sh start                  # all platforms: daemon → panel injection
sh scripts/wdctl.sh watchdog start         # or start watchdog → daemon
# macOS launchd autostart troubleshooting:
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.workdaddy.lite.cn.plist
# Windows autostart uses a scheduled task; Linux uses a systemd user unit
```

The panel retries with backoff (2s→20s); once the daemon is back, no page refresh is needed.

## Activation & Pro features

Core features are free forever (account pool, switching, per-account manual check-in, health checks, session maintenance, model management, auto-update — everything manual). **Unattended automation** is a Pro capability with a one-time activation (permanent; no expiry, no renewal, never re-triggered by updates):

- Scheduled auto check-in, rewards sweep, growth-plus / night-owl, token / activity keepalive (the panel's manual "Run now" only runs the free check-in stage; sweep / growth-plus / night-owl / keepalive / auto-switch still require activation)
- Pool-wide batch check-in (`wd checkin`), encrypted pool export/import (migration), config pack
- WorkBuddy family multi-instance management, session incremental sync, credit usage sync

**How to activate**: follow the WeChat official account **科技毒瘤君** (TechTumor), send the keyword, then paste the code. The in-client panel shows an activation card on the Accounts tab (dismissible, never a popup); CLI: `wd activate <code>`.

Design principles (anti-annoyance): no modal popups, zero UI traces after activation, and no dead-end lockouts — the free tier always works and the worst case is falling back to it. Source builds without an embedded public key in `daemon/license.js` run fully unlocked with no activation UI at all.

## Referral

Sign up and log in to WorkBuddy via the referral link for up to **2000 credits** (official promotion; see the referral page for rules):
<https://www.workbuddy.cn/events/invite?inviteCode=fntjcqbnstn4>

## License

[AGPL-3.0-or-later](./LICENSE) · Not affiliated with WorkBuddy / CodeBuddy · No bulk registration.
Design and analysis notes: `docs/REFACTOR_ANALYSIS.md`.
