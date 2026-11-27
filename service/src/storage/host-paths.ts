import { homedir } from "node:os";
import { join } from "node:path";

/** Host-owned tool installations and account stores, never YAAT instance data.
 * Keep resolution side-effect free: a doctor/probe may have read-only access. */
export function hostPaths(
  env: NodeJS.ProcessEnv = process.env,
  home = (process.platform === "win32" ? env.USERPROFILE : env.HOME) || homedir(),
) {
  const gemini = join(home, ".gemini");
  return {
    piAgent: join(home, ".pi", "agent"),
    gemini,
    acpConversations: join(gemini, "antigravity-acp", "conversations"),
    codex: env.CODEX_HOME || join(home, ".codex"),
    vscodeServer: join(home, ".vscode-server"),
  };
}
