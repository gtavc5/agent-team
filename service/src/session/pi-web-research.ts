import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { readJson } from "../storage/atomic-write";
import { optional } from "../storage/regular";
import { row } from "./lf-json";

const authSchema = z
  .object({
    deepseek: z
      .object({
        type: z.literal("api_key"),
        key: z.string(),
        env: z.record(z.string(), z.string()).optional(),
      })
      .optional(),
  })
  .default({});

// Pi 1.10 config values interpolate $NAME and ${NAME}; $$ and $! escape literals.
// Only Pi may execute a credential command, and only its runtime decides validity.
function potentialKey(key: unknown, env?: Record<string, string>): boolean {
  if (typeof key !== "string" || !key.trim()) return false;
  if (key.startsWith("!")) return Boolean(key.slice(1).trim());
  const references = /\$(?:[$!]|\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/g;
  for (const [, braced, bare] of key.matchAll(references)) {
    const name = braced ?? bare;
    if (name && !(env?.[name] || process.env[name])?.trim()) return false;
  }
  return true;
}

// Unlike auth.json, Pi 1.10 models.json permits line comments and trailing
// commas. Skip whole string tokens so URLs and literal keys remain intact.
function modelSettings(source: string) {
  let text: string;
  try {
    text = readFileSync(join(source, "models.json"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return row(undefined);
    throw error;
  }
  const json = text
    .replace(/^\uFEFF/, "")
    .replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*/g, (token) => (token.startsWith('"') ? token : ""))
    .replace(/"(?:\\.|[^"\\])*"|,(?=\s*[}\]])/g, (token) => (token === "," ? "" : token));
  return row(JSON.parse(json));
}

export function hasDeepSeekCredential(source: string): boolean {
  // Stored credentials own the provider even if resolution fails. Likewise a
  // configured models.json key is resolved before the provider's default env.
  return (
    optional(() => {
      const { deepseek } = authSchema.parse(readJson(source, "auth.json"));
      if (deepseek) return potentialKey(deepseek.key, deepseek.env);
      const models = modelSettings(source);
      const provider = row(row(models.providers).deepseek);
      return provider.apiKey === undefined
        ? Boolean(process.env.DEEPSEEK_API_KEY?.trim())
        : potentialKey(provider.apiKey);
    }) ?? false
  );
}
