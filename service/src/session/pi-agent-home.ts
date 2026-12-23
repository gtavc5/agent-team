import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { expandHome, hostPaths } from "../storage/host-paths";
import * as storage from "../storage/layout";
import { readJson, writeAtomicJson, writeAtomicText } from "../storage/atomic-write";
import { browserSkill } from "./browser-skill";
import { bundledProvider } from "./acp/capabilities";
import { packageEntry, manifest } from "./pi-package-entry";
import {
  DEFAULT_PI_SUBAGENTS_ADVERTISE,
  DEFAULT_PI_SUBAGENTS_DELEGATION,
  type PiSubagentsDelegation,
} from "../config/config";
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

export const DEFAULT_PI_SUBAGENTS_CONFIG: Readonly<Record<string, unknown>> = {
  toolActivation: "eager",
  toolDescriptionMode: "custom",
  pinToolDeclarations: false,
  waitTool: false,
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

export const PI_SUBAGENTS_SKILL_EXCLUDE = "-skills/pi-subagents/SKILL.md";

const WORKFLOW_DISABLED_NOTICE =
  "`workflow-scripts` is disabled here. Use top-level `tasks` or `chain`, never `workflow`, even if a built-in skill suggests it.";
const SPEC_CAP_TIP =
  "Inputs are capped at 16 KiB; save large specs outside the repo and pass only the path in `task`.";

export function buildDefaultSubagentToolDescription(
  delegation: PiSubagentsDelegation = DEFAULT_PI_SUBAGENTS_DELEGATION,
  workflowScriptsDisabled = true,
): string {
  if (delegation === "manual") {
    return workflowScriptsDisabled
      ? `{{compactDescription}}\n\n- ${WORKFLOW_DISABLED_NOTICE}\n`
      : "{{compactDescription}}\n";
  }
  return [
    "{{compactDescription}}",
    "",
    "STANDING DELEGATION POLICY (YAAT default):",
    "- Any available or advertised `subagent` is pre-authorized without a per-turn request. Keep single-file lookups, tightly coupled single-module edits, and small tightly coupled multi-hop traces (<~20 small files) direct. Delegate for genuinely separable multi-module read-only exploration and audits (`scout`), fresh-context completeness or cross-check audits in long sessions (>150k tokens) to preserve context headroom, separable parallel slices (`worker`), high-risk second opinions (`oracle`), independent post-edit review (`reviewer`), and other enabled specialties.",
    "- When synthesizing child findings, distinguish what you directly read from what a subagent reported; spot-check high-risk or contested file:line claims rather than re-reading every file the child already covered (still verify any claimed defect before acting on it).",
    "- Concurrent readers may share `cwd`. Isolate concurrent writers with top-level `worktree: true`; Git must have no uncommitted changes or untracked files.",
    `- ${workflowScriptsDisabled ? `${WORKFLOW_DISABLED_NOTICE} ${SPEC_CAP_TIP}` : SPEC_CAP_TIP}`,
    "- Pick fitting models and effort levels. Use `options.gate` when a deterministic post-edit check should guard a writer child.",
    "",
  ].join("\n");
}

export const DEFAULT_SUBAGENT_TOOL_DESCRIPTION = buildDefaultSubagentToolDescription();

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

function effectiveSubagentConfig(source: string): Record<string, unknown> {
  const host = optional(() =>
    readJson<unknown>(path.join(source, "extensions", "subagent", "config.json")),
  );
  return { ...DEFAULT_PI_SUBAGENTS_CONFIG, ...row(host) };
}

const isWorkflowScriptsDisabled = (cfg: Record<string, unknown>) =>
  Array.isArray(cfg.disabledFeatures) && cfg.disabledFeatures.includes("workflow-scripts");

function applySubagentsSkillFilter(packages: readonly PiPackageEntry[], disableSkill: boolean) {
  if (!disableSkill) return [...packages];
  return packages.map((entry) => {
    if (packageName(entry) !== "pi-subagents") return entry;
    if (typeof entry === "string") return { source: entry, skills: [PI_SUBAGENTS_SKILL_EXCLUDE] };
    return entry.skills !== undefined || entry.autoload === false
      ? entry
      : { ...entry, skills: [PI_SUBAGENTS_SKILL_EXCLUDE] };
  });
}

function collectHostCustomAgentNames(source: string, scanDirs: unknown): Set<string> {
  const names = new Set<string>();
  const roots = [
    path.resolve(source, "agents"),
    ...(Array.isArray(scanDirs) ? scanDirs : [])
      .filter((d): d is string => typeof d === "string" && !!d.trim())
      .flatMap((d) => {
        const p = expandHome(d.trim());
        return /[*?]/.test(p) ? (optional(() => fs.globSync(p, { cwd: source })) ?? []) : [p];
      })
      .map((d) => path.resolve(source, d)),
  ];
  const exclude = ["**/node_modules/**", "**/sync-backups/**"];
  for (const root of roots) {
    for (const rel of optional(() => fs.globSync("**/*.md", { cwd: root, exclude })) ?? []) {
      names.add(path.basename(rel, ".md"));
      const head = optional(() =>
        fs
          .readFileSync(path.join(root, rel), "utf8")
          .slice(0, 4096)
          .replace(/^\uFEFF/, ""),
      );
      const fm = head?.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1];
      const name = fm?.match(/^\s*name\s*:\s*["']?([^"'\r\n]+?)["']?\s*$/m)?.[1]?.trim();
      if (name) names.add(name);
    }
  }
  return names;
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

function syncSubagentToolDescription(
  source: string,
  dir: string,
  root: string,
  config: HomeConfig,
  subagentConfig: Record<string, unknown>,
) {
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
  const expected = buildDefaultSubagentToolDescription(
    config.piSubagents?.delegation ?? DEFAULT_PI_SUBAGENTS_DELEGATION,
    isWorkflowScriptsDisabled(subagentConfig),
  );
  const current = stat?.isFile() ? optional(() => fs.readFileSync(destination, "utf8")) : undefined;
  if (current !== expected) {
    writeAtomicText(destination, expected);
  }
}

const DEFAULT_SUBAGENT_OVERRIDES = {
  scout: { model: "openai-codex/gpt-6.3-astra", thinking: "low" },
  worker: { model: "openai-codex/gpt-6.2-sol", thinking: "medium" },
  reviewer: { model: "deepseek/deepseek-flash", thinking: "high" },
  researcher: { model: "antigravity-acp/gemini-helium", thinking: "xhigh" },
} as const;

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
  subagentConfig = effectiveSubagentConfig(source),
) {
  const { packages: discoveredPackages, ...resolvedPackages } = discoverLocalPiPackages(
    source,
    config.piPackages,
    config.piExcludePackages,
    settings,
  );
  const packages = applySubagentsSkillFilter(
    discoveredPackages,
    isWorkflowScriptsDisabled(subagentConfig),
  );
  const settingsPath = path.join(piAgentDir, "settings.json");
  const values = Object.entries(settings).filter(([key]) => managedSettings.has(key));
  const subagents = { ...row(settings.subagents) };
  const hostAgentOverrides = row(subagents.agentOverrides);
  const agentOverrides = { ...hostAgentOverrides };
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
  const advertiseRoles = config.piSubagents?.advertise ?? DEFAULT_PI_SUBAGENTS_ADVERTISE;
  const hostCustomAgents = advertiseRoles.length
    ? collectHostCustomAgentNames(source, subagents.agentScanDirs)
    : new Set<string>();
  for (const rawRole of advertiseRoles) {
    const role = rawRole.trim();
    if (!role || hostCustomAgents.has(role)) continue;
    const hostOverride = row(hostAgentOverrides[role]);
    if (Object.hasOwn(hostOverride, "advertise") && hostOverride.advertise !== undefined) continue;
    agentOverrides[role] = { advertise: true, ...row(agentOverrides[role]) };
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
  const next: Record<string, unknown> = {
    ...Object.fromEntries(values),
    subagents,
    skills: [browserSkill(piAgentDir, source)],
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
  const home = writeHomeSettings(dir, source, config, settingsFrom(source), subagentConfig);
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
  syncSubagentToolDescription(source, dir, layout.root, config, subagentConfig);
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
