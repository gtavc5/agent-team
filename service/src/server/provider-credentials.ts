import { execSync } from "node:child_process";
import { hiddenConsoleOptions } from "../storage/hidden-console";

// Pi interpolates $NAME / ${NAME} in credential fields, with $$ and $! escaping
// literal "$" and "!" (see Pi's models.json apiKey contract).
const references = /\$(?:[$!]|\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/g;

/**
 * Resolve a credential value from models.json the way Pi does at request time:
 * a leading `!command` runs a shell command and uses its stdout, `$NAME` and
 * `${NAME}` interpolate the environment, and `$$` / `$!` escape literals.
 */
export function resolveProviderApiKey(raw: string, env: NodeJS.ProcessEnv = process.env): string {
  const value = raw.trim();
  if (!value) return "";
  if (value.startsWith("!")) {
    const command = value.slice(1).trim();
    if (!command) return "";
    let output: string;
    try {
      output = execSync(command, {
        encoding: "utf8",
        timeout: 10_000,
        ...hiddenConsoleOptions,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      throw new Error("Failed to resolve API key command");
    }
    const resolved = output.trim();
    if (!resolved) throw new Error("API key command produced no output");
    return resolved;
  }
  return value
    .replace(references, (token: string, braced?: string, bare?: string) => {
      const name = braced ?? bare;
      if (!name) return token.slice(1);
      const resolved = env[name];
      if (!resolved?.trim())
        throw new Error(`API key references unset environment variable ${name}`);
      return resolved;
    })
    .trim();
}
