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

const references = /\$(?:[$!]|\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/g;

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

export const DEEPSEEK_ORIGIN = "https://api.deepseek.com";

// Stored credentials take precedence even when unusable. Pi alone can execute
// commands. Its availability probe sees a marker, never a usable voice key.
const command = Symbol("Pi credential command");
function deepSeekCredential(source: string, env: NodeJS.ProcessEnv, purpose: "pi" | "voice") {
  return optional(() => {
    const { deepseek } = authSchema.parse(readJson(source, "auth.json"));
    const provider =
      purpose === "voice" || !deepseek
        ? row(row(modelSettings(source).providers).deepseek)
        : undefined;
    // A Pi gateway's credentials must not travel to the fixed ASR endpoint.
    if (
      purpose === "voice" &&
      provider?.baseUrl !== undefined &&
      (typeof provider.baseUrl !== "string" || new URL(provider.baseUrl).origin !== DEEPSEEK_ORIGIN)
    )
      return;
    const key = deepseek ? deepseek.key : provider?.apiKey;
    if (key === undefined) return env.DEEPSEEK_API_KEY?.trim();
    if (typeof key !== "string") return;
    if (key.trimStart().startsWith("!")) return key.trim().length > 1 ? command : undefined;

    // Pi 1.10 interpolates $NAME and ${NAME}. $$ and $! escape literals.
    return key
      .replace(references, (token: string, braced?: string, bare?: string) => {
        const name = braced ?? bare;
        if (!name) return token.slice(1);
        const value = deepseek?.env?.[name] || env[name];
        if (!value?.trim()) throw new Error("Missing DeepSeek key reference");
        return value;
      })
      .trim();
  });
}

export function hasDeepSeekCredential(source: string): boolean {
  return Boolean(deepSeekCredential(source, process.env, "pi"));
}

export function deepSeekVoiceKey(source: string, env: NodeJS.ProcessEnv): string | undefined {
  const key = deepSeekCredential(source, env, "voice");
  return typeof key === "string" && !key.startsWith("!") ? key : undefined;
}
