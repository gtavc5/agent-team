import * as path from "path";
import * as fs from "fs";
const PLATFORM_PACKAGES: Record<string, [string, string]> = {
  "linux-x64": ["@openai/codex-linux-x64", "x86_64-unknown-linux-musl"],
  "linux-arm64": ["@openai/codex-linux-arm64", "aarch64-unknown-linux-musl"],
  "darwin-x64": ["@openai/codex-darwin-x64", "x86_64-apple-darwin"],
  "darwin-arm64": ["@openai/codex-darwin-arm64", "aarch64-apple-darwin"],
  "win32-x64": ["@openai/codex-win32-x64", "x86_64-pc-windows-msvc"],
  "win32-arm64": ["@openai/codex-win32-arm64", "aarch64-pc-windows-msvc"],
};

// The native binary the @openai/codex package ships for this platform, run
// directly: its bin/codex.js only re-spawns it, at 50 MB of node a process.
export function codexBinary(): string {
  const target = PLATFORM_PACKAGES[`${process.platform}-${process.arch}`];
  if (!target) throw new Error(`Codex has no binary for ${process.platform}-${process.arch}`);
  const [pkg, triple] = target;
  const root = path.dirname(require.resolve(`${pkg}/package.json`));
  const bin = path.join(
    root,
    "vendor",
    triple,
    "bin",
    process.platform === "win32" ? "codex.exe" : "codex",
  );
  if (!fs.existsSync(bin)) throw new Error(`Codex binary missing: ${bin} (npm install)`);
  return bin;
}
