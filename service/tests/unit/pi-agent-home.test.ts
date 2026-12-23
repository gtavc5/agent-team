import * as fs from "node:fs";
import * as path from "node:path";
import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { hasDeepSeekCredential } from "../../src/session/pi-web-research";
import {
  buildDefaultSubagentToolDescription,
  DEFAULT_PI_SUBAGENTS_CONFIG,
  DEFAULT_SUBAGENT_TOOL_DESCRIPTION,
  prepareControlledPiAgentHome,
  resolveBundledAcpEntry,
  writeHomeSettings,
} from "../../src/session/pi-agent-home";
import { yaatLayout } from "../../src/storage/layout";
import { testDirectory } from "./helpers/temp-directory";

const defaultAdvertisedAgents = {
  scout: { advertise: true },
  worker: { advertise: true },
  reviewer: { advertise: true },
  oracle: { advertise: true },
};

const disabledCliAgents = {
  "claude-code": { disabled: true },
  "claude-code-writer": { disabled: true },
  "codex-exec": { disabled: true },
  "codex-exec-writer": { disabled: true },
  "cursor-agent": { disabled: true },
  "cursor-agent-writer": { disabled: true },
};

beforeEach(() => {
  vi.stubEnv("DEEPSEEK_API_KEY", undefined);
  vi.stubEnv("TEST_PI_KEY", undefined);
});
afterEach(() => vi.unstubAllEnvs());

it("probes Pi credentials without executing commands or bypassing a stored credential", () => {
  const source = testDirectory("pi-credential-");
  const probe = (deepseek: unknown, apiKey?: string) => {
    fs.writeFileSync(path.join(source, "auth.json"), JSON.stringify({ deepseek }));
    fs.writeFileSync(
      path.join(source, "models.json"),
      JSON.stringify({ providers: { deepseek: { apiKey } } }),
    );
    return hasDeepSeekCredential(source);
  };
  const key = (key: string, env?: Record<string, string>) => ({ type: "api_key", key, env });
  expect(probe(undefined)).toBe(false);
  expect(probe(key("literal"))).toBe(true);
  expect(probe(key("$TEST_PI_KEY", { TEST_PI_KEY: "stored" }))).toBe(true);
  expect(probe(key("prefix-${TEST_PI_KEY}"))).toBe(false);
  expect(probe(undefined, "literal")).toBe(true);
  fs.writeFileSync(
    path.join(source, "models.json"),
    `\uFEFF{ // configured provider
    "providers": {"deepseek": {"baseUrl":"https://api.deepseek.com", "apiKey":"fixture",},},
  }`,
  );
  expect(hasDeepSeekCredential(source)).toBe(true);
  expect(probe(undefined, "$TEST_PI_KEY")).toBe(false);
  const marker = path.join(source, "executed");
  const command = `!echo secret > "${marker}"`;
  expect(probe(undefined, command)).toBe(true);
  expect(probe(key(command))).toBe(true);
  expect(fs.existsSync(marker)).toBe(false);
  vi.stubEnv("TEST_PI_KEY", "from-env");
  expect(probe(key("$TEST_PI_KEY"))).toBe(true);
  expect(probe(undefined, "${TEST_PI_KEY}")).toBe(true);
  vi.stubEnv("DEEPSEEK_API_KEY", "fallback");
  expect(probe(undefined)).toBe(true);
  for (const invalid of [
    null,
    {},
    key(""),
    key("$TEST_PI_UNSET"),
    { type: "oauth", key: "invalid" },
  ])
    expect(probe(invalid, "literal")).toBe(false);
  fs.writeFileSync(path.join(source, "auth.json"), "{");
  expect(hasDeepSeekCredential(source)).toBe(false);
});

it("advertises managed agents below user definitions, without changing host settings or model selection", () => {
  const root = testDirectory("pi-research-");
  const source = path.join(root, "agent");
  fs.mkdirSync(source);
  const host = {
    enabledModels: ["openai-codex/*"],
    subagents: {
      agentScanDirs: ["custom", "custom"],
      agentOverrides: {
        researcher: { description: "mine" },
        scout: { thinking: "high" },
        "codex-exec": { disabled: false },
        "cursor-agent": { model: "custom" },
      },
    },
  };
  const settings = path.join(source, "settings.json");
  fs.writeFileSync(settings, JSON.stringify(host));
  const presetDefaults = {
    scout: { model: "openai-codex/gpt-6.3-astra", thinking: "low" },
    worker: { model: "openai-codex/gpt-6.2-sol", thinking: "medium" },
    reviewer: { model: "deepseek/deepseek-flash", thinking: "high" },
    researcher: { model: "antigravity-acp/gemini-helium", thinking: "xhigh" },
  };
  const allPresets = Object.values(presetDefaults).map(({ model }) => model);
  const prepare = (piWebResearch?: boolean | "auto", piPresetModels?: string[]) => {
    const home = prepareControlledPiAgentHome({ piWebResearch, piPresetModels }, root, source);
    return JSON.parse(fs.readFileSync(home.settingsPath, "utf8")) as typeof host;
  };
  const baseOverrides = {
    ...defaultAdvertisedAgents,
    ...disabledCliAgents,
    ...host.subagents.agentOverrides,
    scout: { advertise: true, ...host.subagents.agentOverrides.scout },
    "cursor-agent": { disabled: true, model: "custom" },
  };
  const subagents = { ...host.subagents, agentOverrides: baseOverrides };
  expect(prepare().subagents).toEqual(subagents);
  expect(prepare(true, ["other-provider/gemini-helium"]).subagents.agentOverrides).toEqual(
    baseOverrides,
  );
  const dir = fs.realpathSync(path.resolve(__dirname, "../../../dist/managed-agents"));
  const enabled = {
    ...host,
    subagents: {
      ...subagents,
      agentScanDirs: [dir, "custom"],
      agentOverrides: {
        ...baseOverrides,
        scout: { advertise: true, ...presetDefaults.scout, thinking: "high" },
        worker: { advertise: true, ...presetDefaults.worker },
        reviewer: { advertise: true, ...presetDefaults.reviewer },
        researcher: { ...presetDefaults.researcher, description: "mine" },
      },
    },
    packages: [],
    defaultProjectTrust: "always",
    skills: [expect.stringContaining("agent-browser")],
  };
  expect(prepare(true, allPresets)).toEqual(enabled);
  vi.stubEnv("DEEPSEEK_API_KEY", "available");
  expect(prepare("auto", allPresets)).toEqual(enabled);
  expect(prepare(false, allPresets).subagents).toEqual({
    ...subagents,
    agentOverrides: {
      ...baseOverrides,
      scout: { advertise: true, ...presetDefaults.scout, thinking: "high" },
      worker: { advertise: true, ...presetDefaults.worker },
      reviewer: { advertise: true, ...presetDefaults.reviewer },
    },
  });
  // Respect advertise: [], explicit advertise: false, nested host agents, frontmatter names, and agentScanDirs.
  fs.mkdirSync(path.join(source, "agents", "team"), { recursive: true });
  fs.mkdirSync(path.join(source, "custom"), { recursive: true });
  fs.writeFileSync(path.join(source, "agents", "team", "worker.md"), "---\nname: worker\n---\n");
  fs.writeFileSync(path.join(source, "custom", "x.md"), '---\nname: "oracle"\n---\n');
  const nextHost = {
    ...host,
    subagents: {
      ...host.subagents,
      agentOverrides: { ...host.subagents.agentOverrides, reviewer: { advertise: false } },
    },
  };
  fs.writeFileSync(settings, JSON.stringify(nextHost));
  const filtered = JSON.parse(
    fs.readFileSync(prepareControlledPiAgentHome({}, root, source).settingsPath, "utf8"),
  ) as { subagents: { agentOverrides: Record<string, Record<string, unknown>> } };
  expect(filtered.subagents.agentOverrides).not.toHaveProperty("worker");
  expect(filtered.subagents.agentOverrides).not.toHaveProperty("oracle");
  expect(filtered.subagents.agentOverrides.reviewer).toEqual({ advertise: false });
  expect(filtered.subagents.agentOverrides.scout).toEqual({ advertise: true, thinking: "high" });
  const none = JSON.parse(
    fs.readFileSync(
      prepareControlledPiAgentHome({ piSubagents: { advertise: [] } }, root, source).settingsPath,
      "utf8",
    ),
  ) as { subagents: { agentOverrides: Record<string, Record<string, unknown>> } };
  expect(none.subagents.agentOverrides.scout).toEqual({ thinking: "high" });
  expect(JSON.parse(fs.readFileSync(settings, "utf8"))).toEqual(nextHost);
});

it.each(["researcher", "evidence-auditor"])(
  "ships %s with a resolvable, child-only web extension",
  (name) => {
    const dir = path.resolve(__dirname, "../../../dist/managed-agents");
    const text = fs.readFileSync(path.join(dir, `${name}.md`), "utf8");
    const fields: Record<string, string> = Object.fromEntries(
      text
        .split(/^---\s*$/m)[1]
        .trim()
        .split(/\r?\n/)
        .map((line) => line.split(/:\s*/, 2) as [string, string]),
    );
    expect(fields).toEqual({
      name,
      description: fields.description,
      advertise: "true",
      tools: "read, web_search, fetch_content",
      acceptanceRole: "read-only",
      extensions: "",
      subagentOnlyExtensions: "../pi-deepseek-web.mjs",
    });
    expect(fields.description).toBeTruthy();
    expect(fs.statSync(path.resolve(dir, fields.subagentOnlyExtensions)).isFile()).toBe(true);
  },
);

it("loads host skills and override instructions in managed Pi and removes obsolete links", async () => {
  const root = testDirectory("pi-agent-home-");
  const source = path.join(root, "agent");
  const cwd = path.join(root, "repo");
  const instance = path.join(root, "instance");
  const dir = yaatLayout(instance).piHomeDir;
  const skillDir = path.join(source, "skills", "sample");
  const override = "AGENTS.override.md";
  const obsolete = "AGENTS.local.md";
  // Windows junctions are available independently of the privilege for file symlinks.
  const fileLinks = process.platform !== "win32";
  fs.mkdirSync(skillDir, { recursive: true });
  fs.mkdirSync(cwd);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(skillDir, "SKILL.md"),
    "---\nname: sample\ndescription: Sample host skill\n---\nHost skill content.\n",
  );
  fs.writeFileSync(path.join(source, obsolete), "Obsolete host file");
  fs.writeFileSync(path.join(cwd, "AGENTS.md"), "Repository instructions");
  if (fileLinks) {
    fs.writeFileSync(path.join(source, override), "Host override");
    fs.writeFileSync(path.join(source, "AGENTS.md"), "Host default");
    fs.symlinkSync(path.join(source, obsolete), path.join(dir, obsolete), "file");
  }

  const prepare = () => prepareControlledPiAgentHome({}, instance, source);
  expect(prepare().piAgentDir).toBe(dir);
  expect(fs.lstatSync(path.join(dir, obsolete), { throwIfNoEntry: false })).toBeUndefined();
  const resources = new DefaultResourceLoader({ cwd, agentDir: dir });
  await resources.reload();
  expect(resources.getSkills().skills.map((skill) => skill.name)).toContain("sample");
  expect(resources.getAgentsFiles().agentsFiles.map((file) => file.content)).toEqual([
    ...(fileLinks ? ["Host override"] : []),
    "Repository instructions",
  ]);
  for (const name of fileLinks ? ["skills", override] : ["skills"])
    expect(fs.lstatSync(path.join(dir, name)).isSymbolicLink()).toBe(true);

  fs.rmSync(path.join(source, "skills"), { recursive: true });
  if (fileLinks) fs.unlinkSync(path.join(source, override));
  prepare();
  for (const name of ["skills", override])
    expect(fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false })).toBeUndefined();
  await resources.reload();
  expect(resources.getSkills().skills.map((skill) => skill.name)).not.toContain("sample");
  expect(resources.getAgentsFiles().agentsFiles.map((file) => file.content)).toEqual([
    ...(fileLinks ? ["Host default"] : []),
    "Repository instructions",
  ]);
  expect(fs.readFileSync(path.join(source, obsolete), "utf8")).toBe("Obsolete host file");
});

it.runIf(process.platform === "win32")(
  "keeps refreshed credentials and synchronizes managed file resources without developer mode",
  () => {
    const root = testDirectory("pi-home-seed-"),
      source = path.join(root, "agent"),
      instance = path.join(root, "instance");
    const dir = yaatLayout(instance).piHomeDir;
    fs.mkdirSync(source);
    for (const name of ["auth.json", "models.json", "AGENTS.override.md"])
      fs.writeFileSync(path.join(source, name), name === "auth.json" ? "{}" : "initial");
    const sync = () => prepareControlledPiAgentHome({}, instance, source);
    sync();
    const auth = path.join(dir, "auth.json");
    const hostAuth = path.join(source, "auth.json");
    const login = JSON.stringify({ "antigravity-acp": { type: "api_key", key: "fixture" } });
    fs.writeFileSync(hostAuth, login);
    if (!fs.lstatSync(auth).isSymbolicLink()) {
      const lock = auth + ".lock";
      fs.mkdirSync(lock);
      try {
        sync();
        expect(fs.readFileSync(auth, "utf8")).toBe("{}");
      } finally {
        fs.rmdirSync(lock);
      }
    }
    sync();
    expect(fs.readFileSync(auth, "utf8")).toBe(login);
    // On privileged hosts, replace the link to simulate Pi's private refreshed copy.
    if (fs.lstatSync(auth).isSymbolicLink()) fs.unlinkSync(auth);
    fs.writeFileSync(auth, "{}");
    fs.writeFileSync(path.join(source, "models.json"), "updated");
    sync();
    expect(fs.readFileSync(auth, "utf8")).toBe("{}");
    expect(fs.readFileSync(hostAuth, "utf8")).toBe(login);
    expect(fs.readFileSync(path.join(dir, "models.json"), "utf8")).toBe("updated");
    const override = path.join(dir, "AGENTS.override.md");
    if (fs.lstatSync(override).isSymbolicLink()) fs.unlinkSync(override);
    fs.writeFileSync(override, "local override");
    for (const name of ["models.json", "AGENTS.override.md"])
      fs.unlinkSync(path.join(source, name));
    sync();
    expect(fs.existsSync(path.join(dir, "models.json"))).toBe(false);
    expect(fs.readFileSync(override, "utf8")).toBe("local override");
  },
);

it("resolves exactly one browser skill and gives the host priority over instance and bundled copies", async () => {
  const root = testDirectory("pi-browser-");
  vi.stubEnv("HOME", root);
  const source = path.join(root, "agent");
  const cwd = path.join(root, "repo");
  fs.mkdirSync(cwd);
  const load = async () => {
    const { piAgentDir } = prepareControlledPiAgentHome({}, root, source);
    const loader = new DefaultResourceLoader({ cwd, agentDir: piAgentDir });
    await loader.reload();
    const matches = loader.getSkills().skills.filter((s) => s.name === "agent-browser");
    expect(matches).toHaveLength(1);
    return matches[0].description;
  };
  expect(await load()).toBeTruthy();
  for (const [file, description] of [
    [path.join(root, ".agents/skills/agent-browser/SKILL.md"), "User"],
    [path.join(yaatLayout(root).piHomeDir, "skills/agent-browser/SKILL.md"), "Local"],
    [path.join(source, "skills/agent-browser.md"), "Flat"],
    [path.join(source, "skills/agent-browser/SKILL.md"), "Host"],
  ]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `---\nname: agent-browser\ndescription: ${description}\n---\n`);
    expect(await load()).toBe(description);
  }
});

it("preserves existing managed skills and override when the host has both", () => {
  const root = testDirectory("pi-agent-home-");
  const source = path.join(root, "agent");
  const instance = path.join(root, "instance");
  const dir = yaatLayout(instance).piHomeDir;
  for (const [home, value] of [
    [source, "Host"],
    [dir, "Managed"],
  ]) {
    fs.mkdirSync(path.join(home, "skills"), { recursive: true });
    fs.writeFileSync(path.join(home, "skills", "SKILL.md"), value);
    fs.writeFileSync(path.join(home, "AGENTS.override.md"), value);
  }
  const obsolete = path.join(dir, "AGENTS.local.md");
  fs.writeFileSync(obsolete, "Existing regular file");
  prepareControlledPiAgentHome({}, instance, source);
  expect(fs.readFileSync(path.join(dir, "skills", "SKILL.md"), "utf8")).toBe("Managed");
  expect(fs.readFileSync(path.join(dir, "AGENTS.override.md"), "utf8")).toBe("Managed");
  expect(fs.readFileSync(obsolete, "utf8")).toBe("Existing regular file");
});

it("merges host pi-subagents config overrides into a managed regular file and falls back to bundled tool description when host copy is removed", () => {
  if (process.platform === "win32") return;
  const root = testDirectory("pi-agent-home-subagent-");
  const source = path.join(root, "agent");
  const instance = path.join(root, "instance");
  const dir = yaatLayout(instance).piHomeDir;
  const subCfg = path.join("extensions", "subagent", "config.json");
  const desc = "subagent-tool-description.md";
  fs.mkdirSync(path.join(source, "extensions", "subagent"), { recursive: true });
  fs.writeFileSync(path.join(source, subCfg), '{"waitTool":true}\n');
  fs.writeFileSync(path.join(source, desc), "{{compactDescription}}\n");
  // Unmanaged sibling extensions must not be linked into the managed Pi home.
  fs.writeFileSync(path.join(source, "extensions", "unrelated.ts"), "export {};\n");

  prepareControlledPiAgentHome({}, instance, source);
  expect(fs.lstatSync(path.join(dir, subCfg)).isSymbolicLink()).toBe(false);
  expect(fs.lstatSync(path.join(dir, subCfg)).isFile()).toBe(true);
  expect(JSON.parse(fs.readFileSync(path.join(dir, subCfg), "utf8"))).toEqual({
    ...DEFAULT_PI_SUBAGENTS_CONFIG,
    waitTool: true,
  });
  expect(fs.readFileSync(path.join(source, subCfg), "utf8")).toBe('{"waitTool":true}\n');
  expect(fs.lstatSync(path.join(dir, desc)).isSymbolicLink()).toBe(true);
  expect(fs.readFileSync(path.join(dir, desc), "utf8")).toBe("{{compactDescription}}\n");
  expect(
    fs.lstatSync(path.join(dir, "extensions", "unrelated.ts"), { throwIfNoEntry: false }),
  ).toBeUndefined();

  fs.unlinkSync(path.join(source, subCfg));
  fs.unlinkSync(path.join(source, desc));
  prepareControlledPiAgentHome({}, instance, source);
  const defaults = JSON.parse(fs.readFileSync(path.join(dir, subCfg), "utf8")) as Record<
    string,
    unknown
  >;
  expect(defaults).toEqual(DEFAULT_PI_SUBAGENTS_CONFIG);
  expect(defaults.disabledFeatures).toContain("workflow-scripts");
  expect(fs.lstatSync(path.join(dir, desc)).isSymbolicLink()).toBe(false);
  expect(fs.lstatSync(path.join(dir, desc)).isFile()).toBe(true);
  expect(fs.readFileSync(path.join(dir, desc), "utf8")).toBe(DEFAULT_SUBAGENT_TOOL_DESCRIPTION);
});

it("refuses a linked extensions/subagent parent directory before unlinking a host config symlink", () => {
  if (process.platform === "win32") return;
  const root = testDirectory("pi-agent-home-linked-parent-");
  const source = path.join(root, "agent");
  const instance = path.join(root, "instance");
  const dir = yaatLayout(instance).piHomeDir;
  const hostSubDir = path.join(source, "extensions", "subagent");
  fs.mkdirSync(hostSubDir, { recursive: true });
  const realHostTarget = path.join(root, "real-subagent-config.json");
  fs.writeFileSync(realHostTarget, '{"waitTool":true}\n');
  const hostLink = path.join(hostSubDir, "config.json");
  fs.symlinkSync(realHostTarget, hostLink, "file");

  fs.mkdirSync(path.join(dir, "extensions"), { recursive: true });
  fs.symlinkSync(hostSubDir, path.join(dir, "extensions", "subagent"), "junction");

  expect(() => prepareControlledPiAgentHome({}, instance, source)).toThrow(
    "Expected a private directory",
  );
  expect(fs.lstatSync(hostLink).isSymbolicLink()).toBe(true);
  expect(fs.readFileSync(realHostTarget, "utf8")).toBe('{"waitTool":true}\n');
});

it("loads bundled ACP without provisioning a provider profile or mapping host login", () => {
  const root = testDirectory("pi-agent-home-acp-");
  const source = path.join(root, "agent");
  const instance = path.join(root, "instance");
  const provider = "antigravity-acp-provider";
  const hostLogin = path.join(source, provider, "gemini");
  fs.mkdirSync(hostLogin, { recursive: true });
  const hostProfile = path.join(source, provider, "config.json");
  fs.writeFileSync(hostProfile, '{"permissions":"default"}');

  const prepare = () => prepareControlledPiAgentHome({}, instance, source);
  const home = prepare();
  expect(home.resolvedPackages.piAntigravityEntryPath).toBe(resolveBundledAcpEntry());
  expect(fs.existsSync(path.join(home.piAgentDir, provider))).toBe(false);

  const existing = path.join(home.piAgentDir, provider, "config.json");
  fs.mkdirSync(path.dirname(existing));
  fs.writeFileSync(existing, "{");
  expect(prepare().resolvedPackages.piAntigravityEntryPath).toBe(resolveBundledAcpEntry());
  expect(fs.readFileSync(existing, "utf8")).toBe("{");
  expect(fs.readFileSync(hostProfile, "utf8")).toBe('{"permissions":"default"}');
});

it("deduplicates unchanged settings.json writes and rewrites on content, mode, or symlink changes", () => {
  const root = testDirectory("pi-agent-home-settings-");
  const source = path.join(root, "agent");
  const instance = path.join(root, "instance");
  fs.mkdirSync(source, { recursive: true });
  fs.writeFileSync(path.join(source, "settings.json"), JSON.stringify({ enabledModels: ["m1"] }));

  const first = prepareControlledPiAgentHome({}, instance, source);
  const settingsPath = first.settingsPath;
  expect(JSON.parse(fs.readFileSync(settingsPath, "utf8"))).toEqual({
    enabledModels: ["m1"],
    subagents: { agentOverrides: { ...defaultAdvertisedAgents, ...disabledCliAgents } },
    defaultProjectTrust: "always",
    skills: [expect.stringContaining("agent-browser")],
    packages: [],
  });
  if (process.platform !== "win32") expect(fs.lstatSync(settingsPath).mode & 0o777).toBe(0o600);

  const sentinelTime = new Date(1_000_000);
  fs.utimesSync(settingsPath, sentinelTime, sentinelTime);
  const before = fs.lstatSync(settingsPath);

  // Unchanged calls (including undefined optional fields) must not rewrite settings.json.
  writeHomeSettings(
    first.piAgentDir,
    source,
    {},
    { enabledModels: ["m1"], defaultModel: undefined },
  );
  prepareControlledPiAgentHome({}, instance, source);
  const afterUnchanged = fs.lstatSync(settingsPath);
  expect(afterUnchanged.ino).toBe(before.ino);
  expect(afterUnchanged.mtimeMs).toBe(sentinelTime.getTime());

  // Changed settings rewrite atomically.
  writeHomeSettings(first.piAgentDir, source, {}, { enabledModels: ["m2"] });
  const afterChanged = fs.lstatSync(settingsPath);
  expect(afterChanged.mtimeMs).not.toBe(sentinelTime.getTime());
  if (process.platform !== "win32") expect(afterChanged.mode & 0o777).toBe(0o600);
  expect(JSON.parse(fs.readFileSync(settingsPath, "utf8"))).toEqual({
    enabledModels: ["m2"],
    subagents: { agentOverrides: { ...defaultAdvertisedAgents, ...disabledCliAgents } },
    defaultProjectTrust: "always",
    skills: [expect.stringContaining("agent-browser")],
    packages: [],
  });

  if (process.platform !== "win32") {
    // Loose permissions (0o644) must trigger an atomic 0o600 rewrite even when content matches.
    fs.chmodSync(settingsPath, 0o644);
    fs.utimesSync(settingsPath, sentinelTime, sentinelTime);
    writeHomeSettings(first.piAgentDir, source, {}, { enabledModels: ["m2"] });
    const afterMode = fs.lstatSync(settingsPath);
    expect(afterMode.mtimeMs).not.toBe(sentinelTime.getTime());
    expect(afterMode.mode & 0o777).toBe(0o600);

    // Symlink at settingsPath with identical target contents must be replaced with a 0o600 regular file.
    const external = path.join(root, "external-settings.json");
    fs.writeFileSync(external, fs.readFileSync(settingsPath, "utf8"), { mode: 0o600 });
    fs.unlinkSync(settingsPath);
    fs.symlinkSync(external, settingsPath, "file");
    writeHomeSettings(first.piAgentDir, source, {}, { enabledModels: ["m2"] });
    const afterLink = fs.lstatSync(settingsPath);
    expect(afterLink.isSymbolicLink()).toBe(false);
    expect(afterLink.isFile()).toBe(true);
    expect(afterLink.mode & 0o777).toBe(0o600);
  }
});

it("syncs dynamic subagent tool descriptions and pi-subagents skill filter with workflow-scripts state", async () => {
  const root = testDirectory("pi-agent-home-subagents-");
  const [emptyHome, source, instance, cwd] = ["home", "agent", "instance", "repo"].map((d) =>
    path.join(root, d),
  );
  for (const d of [emptyHome, cwd]) fs.mkdirSync(d, { recursive: true });
  vi.stubEnv("HOME", emptyHome);
  vi.stubEnv("USERPROFILE", emptyHome);
  const pkg = path.join(source, "npm", "node_modules", "pi-subagents");
  const write = (file: string, content: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };
  write(
    path.join(pkg, "package.json"),
    JSON.stringify({
      name: "pi-subagents",
      pi: { extensions: ["./bundle/index.js"], skills: ["./skills"] },
    }),
  );
  write(path.join(pkg, "bundle", "index.js"), "export default function() {};\n");
  write(
    path.join(pkg, "skills", "pi-subagents", "SKILL.md"),
    "---\nname: pi-subagents\ndescription: s\n---\n",
  );
  write(
    path.join(pkg, "skills", "council-mode", "SKILL.md"),
    "---\nname: council-mode\ndescription: c\n---\n",
  );
  const settingsFile = path.join(source, "settings.json");
  const subCfg = path.join(source, "extensions", "subagent", "config.json");
  const descFile = path.join(yaatLayout(instance).piHomeDir, "subagent-tool-description.md");
  write(settingsFile, JSON.stringify({ packages: ["npm:pi-subagents"] }));
  const skills = async (agentDir: string) => {
    const loader = new DefaultResourceLoader({ cwd, agentDir });
    await loader.reload();
    return loader
      .getSkills()
      .skills.map((s) => s.name)
      .filter((name) => name !== "agent-browser")
      .sort();
  };

  expect(DEFAULT_SUBAGENT_TOOL_DESCRIPTION).toContain("STANDING DELEGATION POLICY (YAAT default):");
  expect(DEFAULT_SUBAGENT_TOOL_DESCRIPTION).not.toMatch(/\(user instructions\)|~\/src\/scratch/);
  const home = prepareControlledPiAgentHome({}, instance, source);
  expect(fs.readFileSync(descFile, "utf8")).toBe(DEFAULT_SUBAGENT_TOOL_DESCRIPTION);
  expect(await skills(home.piAgentDir)).toEqual(["council-mode"]);

  prepareControlledPiAgentHome({ piSubagents: { delegation: "manual" } }, instance, source);
  expect(fs.readFileSync(descFile, "utf8")).toBe(
    buildDefaultSubagentToolDescription("manual", true),
  );

  write(
    settingsFile,
    JSON.stringify({
      packages: [{ source: "npm:pi-subagents", skills: ["skills/pi-subagents/SKILL.md"] }],
    }),
  );
  prepareControlledPiAgentHome({}, instance, source);
  expect(await skills(home.piAgentDir)).toEqual(["pi-subagents"]);

  write(settingsFile, JSON.stringify({ packages: ["npm:pi-subagents"] }));
  write(subCfg, JSON.stringify({ disabledFeatures: [] }));
  prepareControlledPiAgentHome({ piSubagents: { delegation: "proactive" } }, instance, source);
  expect(fs.readFileSync(descFile, "utf8")).toBe(
    buildDefaultSubagentToolDescription("proactive", false),
  );
  expect(await skills(home.piAgentDir)).toEqual(["council-mode", "pi-subagents"]);

  prepareControlledPiAgentHome({ piSubagents: { delegation: "manual" } }, instance, source);
  expect(fs.readFileSync(descFile, "utf8")).toBe("{{compactDescription}}\n");
});
