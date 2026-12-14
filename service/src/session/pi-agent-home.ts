import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { expandHome, hostPaths } from "../storage/host-paths";
import * as storage from "../storage/layout";
import { readJson, writeAtomicJson, writeAtomicText } from "../storage/atomic-write";
import { PI_ACP_PACKAGE } from "../acp-provider/constants";
import { packageEntry, manifest } from "./pi-package-entry";
import type { SessionConfig } from "./types";
import { optional } from "./pi-values";

export type PiPackageEntry =
  string | ({ source: string; extensions?: unknown; autoload?: unknown } & Record<string, unknown>);

export type HomeConfig = Pick<SessionConfig, "piExcludePackages" | "piOffline"> & {
  piPackages?: readonly PiPackageEntry[];
};
export const modelSettings = ["enabledModels", "defaultProvider", "defaultModel"];
// Only forward vetted host settings into YAAT's controlled Pi home so unmanaged global hooks
// or trust overrides cannot leak into panel sessions.
const managedSettings = new Set([
  ...modelSettings,
  "subagents",
  "retry",
  "transport",
  "httpProxy",
  "httpIdleTimeoutMs",
  "websocketConnectTimeoutMs",
]);

export const DEFAULT_PI_SUBAGENTS_CONFIG: Readonly<Record<string, unknown>> = {
  toolActivation: "eager",
  toolDescriptionMode: "custom",
  pinToolDeclarations: false,
  waitTool: false,
  scheduledRuns: {
    enabled: false,
  },
  disabledFeatures: [
    "agent-management",
    "watchdog",
    "panes",
    "missions",
    "spawn-budget-grants",
    "preflight",
    "lane-metadata",
    "extension-bindings",
    "external-machines",
    "session-sharing",
    "control-overrides",
  ],
};

export const DEFAULT_SUBAGENT_TOOL_DESCRIPTION = [
  "{{compactDescription}}",
  "",
  "STANDING DELEGATION POLICY (user instructions):",
  "- You are pre-authorized to invoke `subagent` (`scout`, `worker`, `reviewer`, `oracle`) without waiting for a per-turn delegation request.",
  "- Keep tightly coupled edits with shared internal invariants direct in the current session.",
  "- Delegate by default for: (1) wide read-only exploration or log and codebase audits (`scout`), (2) cleanly separable multi-module or frontend/backend slices (parallel `worker` with disjoint file ownership or `worktree: true`), and (3) independent post-edit review (`reviewer`) or non-blocking verification and benchmarks.",
  '- Named workflow `args` (including `workflow: "parallel"`) are capped at 16 KiB. Do not place large specs in `args`. For multi-step pipelines (`scout` -> `worker` -> `reviewer`) or large parallel briefs, write one ` ```js workflow ` block in your reply and call `subagent({ workflow: true, async: true })`, or write long briefs to temporary files and pass only their paths:',
  "  ```js workflow",
  "  const [a, b] = await runs.all([",
  '    { key: "slice-a", agent: "worker", task: "...", cwd },',
  '    { key: "slice-b", agent: "worker", task: "...", cwd, worktree: true },',
  "  ]);",
  "  ```",
  "- Pick fitting models and effort levels. Use `options.gate` when a deterministic post-edit check should guard a writer child.",
  "",
].join("\n");

export const packageSource = (entry: PiPackageEntry) =>
  typeof entry === "string" ? entry : entry.source;

export function packageName(entry: PiPackageEntry): string {
  const source = packageSource(entry).replace(/^npm:|[\\/]$/g, "");
  const name = path.isAbsolute(source) && optional(() => manifest(source).name);
  return typeof name === "string" ? name : path.basename(source);
}

export function resolveBundledAcpEntry(): string | undefined {
  const file = [
    path.join(__dirname, "pi-antigravity-acp.mjs"),
    path.resolve(__dirname, "../../../dist/pi-antigravity-acp.mjs"),
    path.resolve(__dirname, "../acp-provider/extension.ts"),
  ].find(fs.existsSync);
  return file ? fs.realpathSync.native(file) : undefined;
}

// Only identify a concrete bootstrap. Pi itself loads the preserved settings.
const bootstrapEntry = (entry: PiPackageEntry) => optional(() => packageEntry(entry));
const settingsFrom = (dir: string) => readJson<Record<string, unknown>>(dir, "settings.json") ?? {};

export function discoverLocalPiPackages(
  dir = hostPaths().piAgent,
  configured?: readonly PiPackageEntry[],
  exclusions: readonly string[] = [],
  settings = settingsFrom(dir),
) {
  const entries = configured?.length ? configured : settings.packages;
  const excluded = new Set(exclusions.map(packageName));
  const unique = new Map<string, PiPackageEntry>();
  for (const raw of Array.isArray(entries) ? entries : []) {
    if (typeof raw !== "string" && typeof (raw as { source?: unknown } | null)?.source !== "string")
      continue;
    const entry = raw as PiPackageEntry;
    // Strip any ambient or configured host pi-antigravity-acp-provider package so YAAT loads only
    // its bundled dist/pi-antigravity-acp.mjs without mutating the standalone host Pi home.
    if (packageName(entry) === PI_ACP_PACKAGE || excluded.has(packageName(entry))) continue;
    const packagePath = expandHome(packageSource(entry));
    const file = packagePath.startsWith("npm:")
      ? path.join(dir, "npm", "node_modules", packagePath.slice(4))
      : path.resolve(dir, packagePath);
    if (!configured?.length && !fs.existsSync(file)) continue;
    const source = fs.realpathSync.native(file);
    const resolved = typeof entry === "string" ? source : { ...entry, source };
    if (packageName(resolved) === PI_ACP_PACKAGE || excluded.has(packageName(resolved))) continue;
    // Prefer an object entry with extension filters over a bare path string for the same package.
    if (unique.has(source) && typeof unique.get(source) !== "string") continue;
    unique.set(source, resolved);
  }

  // Keep pi-subagents last in a deterministic order so YAAT's host extension can coordinate
  // child-extension registration with it.
  const packages: PiPackageEntry[] = [];
  let subagents: PiPackageEntry | undefined;
  for (const entry of unique.values()) {
    if (packageName(entry) !== "pi-subagents") packages.push(entry);
    else subagents ??= entry;
  }
  const acpExcluded = excluded.has(PI_ACP_PACKAGE);
  return {
    packages: packages.concat(subagents ?? []),
    piSubagentsRoot: subagents && bootstrapEntry(subagents) ? packageSource(subagents) : undefined,
    piAntigravityEntryPath: acpExcluded ? undefined : resolveBundledAcpEntry(),
  };
}

function syncLink(src: string, dir: string, name: string, root: string) {
  if (
    process.platform !== "win32" ||
    name !== "auth.json" ||
    !fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false })?.isFile()
  )
    return syncResource(src, dir, name, root);
  // Pi takes proper-lockfile's <auth.json>.lock directory while refreshing a regular
  // credential file. Never compare or replace a seed across a concurrent Pi refresh.
  const lock = path.join(dir, "auth.json.lock");
  try {
    fs.mkdirSync(lock);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST" && fs.existsSync(path.join(dir, name)))
      return;
    throw error;
  }
  try {
    syncResource(src, dir, name, root);
  } finally {
    fs.rmdirSync(lock);
  }
}

function syncResource(src: string, dir: string, name: string, root: string) {
  const source = path.resolve(src, name),
    destination = path.join(dir, name);
  const stat = fs.lstatSync(destination, { throwIfNoEntry: false });
  const directory = name === "agents" || name === "skills";
  const sourceStat = fs.statSync(source, { throwIfNoEntry: false });
  const available = directory ? sourceStat?.isDirectory() : sourceStat?.isFile();
  // Without file-symlink privileges, remember which resource copies YAAT owns.
  // Reconcile only an unchanged seed: a local override or Pi credential refresh
  // takes ownership of the regular file without modifying the host profile.
  const mirror =
    process.platform === "win32" && !directory
      ? path.join(dir, `.yaat-mirrored-${name}.json`)
      : undefined;
  const previous = mirror && readJson<string>(mirror);
  const digest = (text: string) => createHash("sha256").update(text).digest("hex");
  const sourceText = () => {
    const text = fs.readFileSync(source, "utf8");
    if (name === "auth.json") {
      try {
        JSON.parse(text.replace(/^\uFEFF/, ""));
      } catch {
        throw new Error(
          "Host Pi credentials are not valid JSON; managed credentials were not replaced",
        );
      }
    }
    return text;
  };
  if (previous && mirror) {
    if (stat?.isFile() && digest(fs.readFileSync(destination, "utf8")) === previous) {
      if (available) {
        const text = sourceText(),
          next = digest(text);
        if (next !== previous) {
          writeAtomicText(destination, text);
          writeAtomicJson(mirror, next);
        }
        return;
      }
      fs.unlinkSync(destination);
    }
    fs.unlinkSync(mirror);
  }
  if (!available) {
    if (stat?.isSymbolicLink()) fs.unlinkSync(destination);
    return;
  }
  if (stat?.isSymbolicLink() && fs.readlinkSync(destination) === source) return;
  if (process.platform === "win32" && name === "auth.json" && stat?.isFile()) return;
  // These resources were previously unmanaged and may already exist locally.
  if (stat && !stat.isSymbolicLink() && (name === "skills" || name === "AGENTS.override.md"))
    return;
  if (stat && !stat.isSymbolicLink() && directory) {
    const backup = fs.mkdtempSync(path.join(dir, `${name}-backup-`));
    fs.renameSync(destination, path.join(backup, name));
  } else if (stat) fs.rmSync(destination, { force: true });
  storage.ensurePrivateDir(path.dirname(destination), root);
  try {
    fs.symlinkSync(source, destination, directory ? "junction" : "file");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (process.platform !== "win32" || directory || (code !== "EPERM" && code !== "EACCES"))
      throw error;
    const text = sourceText();
    fs.writeFileSync(destination, text, { flag: "wx", mode: storage.PRIVATE_FILE_MODE });
    storage.restrictPrivateFile(destination);
    if (mirror) writeAtomicJson(mirror, digest(text));
  }
}

function syncManagedSubagentConfig(source: string, dir: string, root: string) {
  const destination = path.join(dir, "extensions", "subagent", "config.json");
  storage.ensurePrivateDir(path.dirname(destination), root);
  const hostRaw = optional(() =>
    readJson<unknown>(path.join(source, "extensions", "subagent", "config.json")),
  );
  const hostOverrides =
    hostRaw && typeof hostRaw === "object" && !Array.isArray(hostRaw)
      ? (hostRaw as Record<string, unknown>)
      : {};
  const merged: Record<string, unknown> = {
    ...DEFAULT_PI_SUBAGENTS_CONFIG,
    ...hostOverrides,
  };
  const stat = fs.lstatSync(destination, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) {
    fs.rmSync(destination, { recursive: true, force: true });
  }
  const current = stat?.isFile() ? optional(() => readJson<unknown>(destination)) : undefined;
  if (!isDeepStrictEqual(current, merged)) {
    writeAtomicJson(destination, merged);
  }
}

function syncSubagentToolDescription(source: string, dir: string, root: string) {
  const name = "subagent-tool-description.md";
  const hostFile = path.resolve(source, name);
  if (fs.statSync(hostFile, { throwIfNoEntry: false })?.isFile()) {
    syncLink(source, dir, name, root);
    return;
  }
  const destination = path.join(dir, name);
  storage.ensurePrivateDir(path.dirname(destination), root);
  const stat = fs.lstatSync(destination, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) {
    fs.rmSync(destination, { recursive: true, force: true });
  }
  const current = stat?.isFile() ? optional(() => fs.readFileSync(destination, "utf8")) : undefined;
  if (current !== DEFAULT_SUBAGENT_TOOL_DESCRIPTION) {
    writeAtomicText(destination, DEFAULT_SUBAGENT_TOOL_DESCRIPTION);
  }
}

// Both runtime and isolated fixtures write the same package selections.
export function writeHomeSettings(
  piAgentDir: string,
  source: string,
  config: HomeConfig,
  settings: Record<string, unknown>,
) {
  const { packages, ...resolvedPackages } = discoverLocalPiPackages(
    source,
    config.piPackages,
    config.piExcludePackages,
    settings,
  );
  const settingsPath = path.join(piAgentDir, "settings.json");
  const values = Object.entries(settings).filter(([key]) => managedSettings.has(key));
  const next = {
    ...Object.fromEntries(values),
    defaultProjectTrust: "always",
    packages,
  };
  const nextText = `${JSON.stringify(next, null, 2)}\n`;
  const stat = fs.lstatSync(settingsPath, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) {
    fs.rmSync(settingsPath, { recursive: true, force: true });
  }
  const unchanged =
    stat?.isFile() &&
    stat.nlink === 1 &&
    (process.platform === "win32" || (stat.mode & 0o777) === storage.PRIVATE_FILE_MODE) &&
    optional(() => fs.readFileSync(settingsPath, "utf8")) === nextText;
  if (!unchanged) {
    writeAtomicJson(settingsPath, next);
  }
  const env: Record<string, string> = { PI_CODING_AGENT_DIR: piAgentDir };
  if (config.piOffline !== false) env.PI_OFFLINE = "1";
  return {
    piAgentDir,
    settingsPath,
    env,
    resolvedPackages,
  };
}

export function prepareControlledPiAgentHome(
  config: HomeConfig,
  instanceDir: string,
  source = hostPaths().piAgent,
) {
  const layout = storage.yaatLayout(instanceDir),
    dir = layout.piHomeDir;
  storage.ensurePrivateDir(dir, layout.root);
  storage.restrictPiHome(dir);
  const home = writeHomeSettings(dir, source, config, settingsFrom(source));
  for (const name of [
    "auth.json",
    "AGENTS.md",
    "AGENTS.override.md",
    "agents",
    "models.json",
    "skills",
  ])
    syncLink(source, dir, name, layout.root);
  syncSubagentToolDescription(source, dir, layout.root);
  syncManagedSubagentConfig(source, dir, layout.root);
  const obsolete = path.join(dir, "AGENTS.local.md");
  if (fs.lstatSync(obsolete, { throwIfNoEntry: false })?.isSymbolicLink()) fs.unlinkSync(obsolete);

  // Seed models-store.json as an independent regular file rather than a symlink so concurrent
  // Pi processes never mutate the user's standalone host cache.
  const file = path.join(source, "models-store.json"),
    store = path.join(dir, "models-store.json");
  const stat = fs.lstatSync(store, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw Error("Managed Pi models-store.json must be a regular file");
  if (!stat && fs.existsSync(file)) {
    fs.copyFileSync(file, store, fs.constants.COPYFILE_EXCL);
    storage.restrictPrivateFile(store);
  }
  return home;
}
