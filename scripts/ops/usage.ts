export const usage = `Usage: scripts/yaat-service.sh <command> [options]

Commands:
  init-config               Create base dir and generate config.toml
  migrate-layout --check|--apply [--base-dir <dir>] [--repo-dir <dir>]
                            Check or migrate an offline instance and checkout
  install-deps              Run local npm install in this checkout (use instance pins if present)
  install                   Init config if needed, build, write & load OS service
  start                     Start the service
  stop                      Stop the service
  restart                   Restart the service
  status                    Show service status
  doctor [--json]           Inspect startup and local auth without writing or connecting
  logs                      View service logs (-n <lines>, --no-follow)
  health                    Check http://127.0.0.1:<port>/manifest.webmanifest
  deploy                    Unstaged only: build, restart, and wait for health
  deploy --offline          External maintenance shell: stage, stop, switch, start, verify or roll back
  deploy-deferred --when-idle --timeout <sec>  Stage and schedule a safe deploy (systemd or launchd)
  deploy-status <id>        Show staged deployment state (deferred or offline)
  deploy-cancel <id>        Cancel before cutover
  deploy-gc                 Prune finished staging jobs and unused generations older than one day
  deploy-deferred [delay]   Legacy disruptive deploy for an unstaged instance
  uninstall                 Remove service registration (preserves base dir data)

Options:
  --base-dir <dir>          Data/config directory (default: $AGENT_TEAM_BASE_DIR or ~/.yaat)
  --port <port>             Server port (default: $AGENT_TEAM_PORT or 9800)
  --host <host>             Bind address (default: 0.0.0.0, or 127.0.0.1 with --no-auth)
  --label <name>            Service label (default: com.yaat.server / agent-team-server)
  --plist-dir <dir>         macOS LaunchAgents dir (default: ~/Library/LaunchAgents)
  --unit-dir <dir>          Linux systemd user unit dir (default: ~/.config/systemd/user)
  --model <id>              Default model for [pi] and [projects] in init-config
  --effort <lvl>            Default effort for [pi] and [projects] in init-config
  --username <name>         Auth username for init-config (default: agent)
  --password <pw>           Auth password for init-config (default: random)
  --no-auth                 Omit [auth] in init-config and bind 127.0.0.1 if --host unset
  --offline                 Only with deploy; always build a fresh generation (supports --dry-run, --verify)
  --no-build                Skip npm run build in install/deploy (incompatible with --offline)
  --no-start                Write service file in install without loading/starting it
  --verify                  Run npm run check && npm test in deploy before building
  --force                   Overwrite existing config.toml in init-config
  --dry-run                 Print actions without modifying files or services
  --wait <sec>              Wait up to <sec> seconds in health/deploy
  -n <lines>                Number of log lines (default: 50)
  --no-follow               Print recent logs and exit instead of following
  -h, --help                Show this help
`;
