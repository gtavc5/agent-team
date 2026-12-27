import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { expandHome, hostPaths } from "../storage/host-paths";
import * as storage from "../storage/layout";
import { readJson, writeAtomicJson, writeAtomicText } from "../storage/atomic-write";
import { browserSkill } from "./browser-skill";
import { acpCompactionSettings, bundledProvider } from "./acp/capabilities";
import { packageEntry, manifest } from "./pi-package-entry";
import type { SessionConfig } from "./types";
import { optional } from "../storage/regular";
import { row } from "./lf-json";
import { hasDeepSeekCredential } from "./pi-web-research";

export type PiPackageEntry =
  | string
  | ({
      source: string;
      extensions?: unknown;
      skills?: unknown;
      autoload?: unknown;
    } & Record<string, unknown>);

export type HomeConfig = Pick<
  SessionConfig,
  "piExcludePackages" | "piOffline" | "piWebResearch" | "piPresetModels" | "piSubagents"
> & {
  piPackages?: readonly PiPackageEntry[];
};
export const modelSettings = ["enabledModels", "defaultProvider", "defaultModel"];
// Only forward vetted host settings into YAAT's controlled Pi home so unmanaged global hooks
// or trust overrides cannot leak into panel sessions.
const managedSettings = new Set([
  ...modelSettings,
  "retry",
  "transport",
  "httpProxy",
  "httpIdleTimeoutMs",
  "websocketConnectTimeoutMs",
]);

// pi-subagents 0.91.0 rejects these removed keys fail-closed, even when set to false.
const REMOVED_PI_SUBAGENTS_CONFIG_KEYS = [
  "toolActivation",
  "toolDescriptionMode",
  "waitTool",
] as const;

export const DEFAULT_PI_SUBAGENTS_CONFIG: Readonly<Record<string, unknown>> = {
  pinToolDeclarations: false,
  scheduledRuns: {
    enabled: false,
  },
  disabledFeatures: [
    "workflow-scripts",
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

// Both release and dev builds place the child-only extension beside this directory.
// Never scan raw source Markdown: its relative .mjs target would not exist there.
function managedAgentsDir() {
  for (const root of [__dirname, path.resolve(__dirname, "../../../dist")]) {
    const dir = path.join(root, "managed-agents");
    if (fs.existsSync(path.join(root, "pi-deepseek-web.mjs")) && fs.existsSync(dir))
      return fs.realpathSync.native(dir);
  }
  return undefined;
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
    if (packageName(entry) === bundledProvider.packageName || excluded.has(packageName(entry)))
      continue;
    const packagePath = expandHome(packageSource(entry));
    const file = packagePath.startsWith("npm:")
      ? path.join(dir, "npm", "node_modules", packagePath.slice(4))
      : path.resolve(dir, packagePath);
    if (!configured?.length && !fs.existsSync(file)) continue;
    const source = fs.realpathSync.native(file);
    const resolved = typeof entry === "string" ? source : { ...entry, source };
    if (
      packageName(resolved) === bundledProvider.packageName ||
      excluded.has(packageName(resolved))
    )
      continue;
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
  const acpExcluded = excluded.has(bundledProvider.packageName);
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

export function readSubagentConfig(dir: string): Record<string, unknown> {
  return row(
    optional(() => readJson<unknown>(path.join(dir, "extensions", "subagent", "config.json"))),
  );
}

function effectiveSubagentConfig(source: string): Record<string, unknown> {
  const merged: Record<string, unknown> = {
    ...DEFAULT_PI_SUBAGENTS_CONFIG,
    ...readSubagentConfig(source),
  };
  for (const key of REMOVED_PI_SUBAGENTS_CONFIG_KEYS) delete merged[key];
  return merged;
}

export const isWorkflowScriptsDisabled = (cfg: Record<string, unknown>) =>
  Array.isArray(cfg.disabledFeatures) && cfg.disabledFeatures.includes("workflow-scripts");

// pi-subagents 0.91.0 rejects the removed `advertise` field fail-closed in settings overrides.
function stripRemovedOverrideFields(raw: unknown): Record<string, unknown> {
  const cleaned: Record<string, unknown> = {};
  for (const [name, entry] of Object.entries(row(raw))) {
    if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      const rest = Object.fromEntries(
        Object.entries(entry as Record<string, unknown>).filter(([key]) => key !== "advertise"),
      );
      if (!Object.hasOwn(entry, "advertise") || Object.keys(rest).length > 0) cleaned[name] = rest;
    } else {
      cleaned[name] = entry;
    }
  }
  return cleaned;
}

function syncManagedSubagentConfig(dir: string, root: string, merged: Record<string, unknown>) {
  const destination = path.join(dir, "extensions", "subagent", "config.json");
  storage.ensurePrivateDir(path.dirname(destination), root);
  const stat = fs.lstatSync(destination, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) {
    fs.rmSync(destination, { recursive: true, force: true });
  }
  const current = stat?.isFile() ? optional(() => readJson<unknown>(destination)) : undefined;
  if (!isDeepStrictEqual(current, merged)) {
    writeAtomicJson(destination, merged);
  }
}

const DEFAULT_SUBAGENT_OVERRIDES = {
  scout: { model: "openai-codex/gpt-6.3-astra", thinking: "low" },
  worker: { model: "openai-codex/gpt-6.2-sol", thinking: "medium" },
  reviewer: { model: "openai-codex/gpt-6.3-astra", thinking: "low" },
  researcher: { model: "antigravity-acp/gemini-helium", thinking: "xhigh" },
} as const;

const DEFAULT_SUBAGENT_OVERRIDES_BY_PROVIDER: Record<
  string,
  Record<string, { model: string; thinking: string }>
> = {
  "openai-codex": {
    reviewer: { model: "antigravity-acp/gemini-helium", thinking: "high" },
  },
  "antigravity-acp": {
    reviewer: { model: "openai-codex/gpt-6.3-astra", thinking: "low" },
  },
  "google-ai-ultra": {
    reviewer: { model: "openai-codex/gpt-6.3-astra", thinking: "low" },
  },
};

const externalCliAgents = [
  "claude-code",
  "claude-code-writer",
  "codex-exec",
  "codex-exec-writer",
  "cursor-agent",
  "cursor-agent-writer",
];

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
  const subagents = { ...row(settings.subagents) };
  const agentOverrides = stripRemovedOverrideFields(subagents.agentOverrides);
  const byProvider: Record<string, Record<string, unknown>> = {};
  if (
    subagents.agentOverridesByProvider &&
    typeof subagents.agentOverridesByProvider === "object" &&
    !Array.isArray(subagents.agentOverridesByProvider)
  ) {
    for (const [provider, entries] of Object.entries(
      subagents.agentOverridesByProvider as Record<string, unknown>,
    )) {
      if (entries && typeof entries === "object" && !Array.isArray(entries)) {
        byProvider[provider] = stripRemovedOverrideFields(entries);
      }
    }
  }
  const mode = config.piWebResearch ?? "auto";
  const webResearchDir =
    mode === true || (mode === "auto" && hasDeepSeekCredential(source))
      ? managedAgentsDir()
      : undefined;
  const presetModels = new Set(config.piPresetModels);
  for (const [name, defaults] of Object.entries(DEFAULT_SUBAGENT_OVERRIDES)) {
    if (presetModels.has(defaults.model) && (name !== "researcher" || webResearchDir)) {
      agentOverrides[name] = { ...defaults, ...row(agentOverrides[name]) };
    }
  }
  for (const [provider, roles] of Object.entries(DEFAULT_SUBAGENT_OVERRIDES_BY_PROVIDER)) {
    for (const [name, defaults] of Object.entries(roles)) {
      if (presetModels.has(defaults.model)) {
        const providerEntries = byProvider[provider] ?? {};
        providerEntries[name] = { ...defaults, ...row(providerEntries[name]) };
        byProvider[provider] = providerEntries;
      }
    }
  }
  if (Object.keys(byProvider).length > 0) {
    subagents.agentOverridesByProvider = byProvider;
  } else {
    delete subagents.agentOverridesByProvider;
  }
  for (const name of externalCliAgents) {
    agentOverrides[name] = { disabled: true, ...row(agentOverrides[name]) };
  }
  subagents.agentOverrides = agentOverrides;
  if (webResearchDir) {
    const dirs: unknown[] = Array.isArray(subagents.agentScanDirs) ? subagents.agentScanDirs : [];
    // pi-subagents gives later scan directories and normal user/project agents priority.
    subagents.agentScanDirs = [...new Set([webResearchDir, ...dirs])];
  }
  const catalog =
    optional(() => readJson<Record<string, unknown>>(piAgentDir, "models-store.json")) ??
    optional(() => readJson<Record<string, unknown>>(source, "models-store.json"));
  const models = row(catalog?.[bundledProvider.id]).models;
  const next: Record<string, unknown> = {
    ...(resolvedPackages.piAntigravityEntryPath && {
      compaction: acpCompactionSettings(Array.isArray(models) ? models : []),
    }),
    ...Object.fromEntries(values),
    subagents,
    skills: [browserSkill(piAgentDir)],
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
  const subagentConfig = effectiveSubagentConfig(source);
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
  syncManagedSubagentConfig(dir, layout.root, subagentConfig);
  const staleDescription = path.join(dir, "subagent-tool-description.md");
  const staleStat = fs.lstatSync(staleDescription, { throwIfNoEntry: false });
  if (staleStat && (staleStat.isFile() || staleStat.isSymbolicLink())) {
    fs.unlinkSync(staleDescription);
  }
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
  return {
    ...home,
    workflowScriptsDisabled: isWorkflowScriptsDisabled(subagentConfig),
  };
}
