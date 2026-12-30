# YAAT (Agent Team)

A self-hosted web and mobile panel for running a team of coding agents: one long-lived **lead** per project and autonomous **workers** you can join in any browser or phone home-screen app. Runs Pi (including optional Antigravity ACP) and Codex (`codex app-server`).

## Install (line by line)

Requirements: **Node.js 26+**, **Git**, **curl**, and **Pi** (or a Codex login via `npx codex login`). On macOS, `afsctool` is optional and recommended for compressed Pi logs.

```sh
git clone https://github.com/nzh10/agent-team.git && cd agent-team
./scripts/setup-prereqs.sh --install      # installs/checks Node 26+, Pi (and afsctool on macOS)
./scripts/yaat-service.sh install         # builds, creates ~/.yaat/config.toml, prints login, starts on :9800
./scripts/yaat-service.sh health --wait 15
```

- **Missing a prerequisite?** Run `./scripts/setup-prereqs.sh --install` again after running any OS package command it prints, then log in to your model provider (`pi` or `npx codex login`).
- **Linux headless/SSH:** run `loginctl enable-linger "$USER"` so the service stays up after logout.
- **Exposing beyond localhost:** keep authentication enabled and put YAAT behind TLS—agents have filesystem access as the service user.
- **Voice input** requires HTTPS unless you open YAAT on the same device using `http://localhost:9800` or `http://127.0.0.1:9800`.

## Everyday commands

Run from the installed checkout. Pass `--base-dir`, `--port`, or `--label` for a second instance. Run `./scripts/yaat-service.sh --help` for all commands and flags.

```sh
# Update safely (waits until active turns finish)
git pull --ff-only && ./scripts/yaat-service.sh deploy-deferred --when-idle --timeout 600
./scripts/yaat-service.sh deploy-status

# Immediate update or rollback (external terminal only)
./scripts/yaat-service.sh deploy --force
./scripts/yaat-service.sh rollback

# Check service, diagnose problems, or read logs
./scripts/yaat-service.sh status
./scripts/yaat-service.sh doctor
./scripts/yaat-service.sh logs -n 80 --no-follow
```

## Configuration & environment

All YAAT settings live in `~/.yaat/config.toml` (or `./.yaat/config.toml` when started directly). See **[config.example.toml](config.example.toml)** for every option and default. Service `--host`, `--port`, `--base-dir`, and `--label` live in the OS service unit; Pi provider definitions live in `~/.pi/agent/models.json`.

| Variable              | Default                               | Meaning                                    |
| --------------------- | ------------------------------------- | ------------------------------------------ |
| `AGENT_TEAM_PORT`     | `9800`                                | HTTP + WebSocket port (direct Node launch) |
| `AGENT_TEAM_HOST`     | `127.0.0.1` (`0.0.0.0` with `[auth]`) | Listen address (direct Node launch)        |
| `AGENT_TEAM_BASE_DIR` | `./.yaat`                             | Instance directory (`~/.yaat` in service)  |
| `AGENT_TEAM_WEB_DIR`  | bundled                               | Built UI directory                         |

## Documentation map

### For humans (install, fix problems, configure)

- **[Operator Cheatsheet](docs/CHEATSHEET.md)** — copy-paste install, everyday commands, and **symptom → fix** table. Start here when something breaks.
- **[Deployment & Platform Guide](docs/DEPLOY.md)** — macOS `launchd` / Apple Silicon E-core throttling fix, Linux `systemd`, multi-instance setup, Codex/ACP/web-research setup, and cutover recovery.
- **[Native Notifications](docs/NOTIFICATIONS.md)** — enable push alerts on desktop, Android, and iOS.
- **[config.example.toml](config.example.toml)** — complete commented configuration reference.

### For agents & contributors

- **[AGENTS.md](AGENTS.md)** — repository invariants, commenting rules, test tiers, and task routing.
- **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)** — subsystem ownership, import layers, runtime layout, and protocol/state-machine contracts.
- **[docs/UI_ZEN.md](docs/UI_ZEN.md)** — UI vocabulary, CSS cascade, and visual invariants.
- **Subsystem contracts:** [Work Handoffs](docs/WORK_HANDOFFS.md) · [Subagent Trace](docs/SUBAGENT_TRACE.md) · [Agent Schedule Tool](docs/AGENT_SCHEDULE.md) · [Usage & Session Context](service/src/usage/README.md) · [Pilot Corpus](service/tests/corpus/README.md).

## Fork features

Use @Alice @Bob, @all, or @全体 to send one room message to several agents.
Choose cross-review rounds in the composer. Each agent keeps its own session;
finalized room replies are available to later turns in that room.
Slash commands still target one agent.

Use Settings in the right rail to configure model channels and presets.
Set [user].language to zh-CN for localized server messages and panel commands.

## Foreground development

```sh
./scripts/yaat-service.sh init-config --base-dir "$PWD/.yaat"
npm install && npm run build
AGENT_TEAM_HOST=127.0.0.1 node dist/server.js   # http://localhost:9800
```

For tests, checks, and dev gotchas, see [AGENTS.md](AGENTS.md#development-and-test-tiers).

## Credits & License

Originally forked from [16bit-ykiko/agent-team](https://github.com/16bit-ykiko/agent-team) by [ykiko](https://github.com/ykiko). See [NOTICE](NOTICE) and [LICENSE](LICENSE) (Apache-2.0).
