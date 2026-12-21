export const usage = `Usage: ./scripts/yaat-service.sh <command> [options]

Install & manage:
  install [--no-build] [--no-start] [--no-auth]  Build, configure, register, start
  install-deps | init-config | uninstall         Sync deps / write config / remove unit
  start | stop | restart | status                Control or inspect the OS service
  health [--wait <s>] | doctor | logs [-n N]     Verify HTTP / offline check / tail logs

Update & recover:
  deploy-deferred --when-idle --timeout <s>      Safe idle cutover (panel default)
  deploy --force [--verify] [--offline]          Immediate cutover or interrupted recovery
  rollback [--force]                             Swap current <-> previous release
  deploy-status | deploy-cancel [id]             Inspect waiting/result or cancel queued

Common variations (pass --json on any command except logs for machine output):
  Multi-instance: --base-dir <dir> --port <port> --host <host> --label <name>
  Safety & logs:  --dry-run   --offline   --no-follow   -n <lines>   -h|--help
  Linux/macOS:    --unit-dir <dir>   --plist-dir <dir>
`;
