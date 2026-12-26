import { BROWSER_BRIDGE_ENV_KEYS } from "../../../shared/browser-bridge";

// Strip any inherited bridge vars before applying the running server's live
// bridge state so unconfigured or bind-failed instances never inherit stale ports.
export function applyBrowserBridgeEnv(
  env: NodeJS.ProcessEnv,
  values?: Readonly<Record<string, string>>,
): NodeJS.ProcessEnv {
  delete env.YAAT_BROWSER_TOKEN;
  for (const key of BROWSER_BRIDGE_ENV_KEYS) delete env[key];
  if (values) {
    for (const [key, value] of Object.entries(values)) {
      if (value) env[key] = value;
    }
  }
  return env;
}
