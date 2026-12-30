import * as fs from "node:fs";
import * as path from "node:path";
import { beforeEach, expect, it, vi, onTestFinished } from "vitest";
import { createModels, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { createAntigravityProvider } from "../../src/acp-provider/provider";
import { stubAgy } from "../agy-stub";
import { PiProviderAdapter } from "../../src/session/acp/adapter";
import { testDirectory } from "./helpers/temp-directory";
import {
  agySpawnCommand,
  inspectAcpRuntime,
  isSupportedAgyVersion,
} from "../../src/acp-provider/agy";
import { syncAgyLogin } from "../../src/acp-provider/auth";
import { configureAgyHome, agyLaunch } from "../../src/acp-provider/home";
import { hostAgyOauthTokenPath } from "../../src/storage/host-paths";
import { acpProfileLayout } from "../../src/storage/layout";

let root: string, home: string, host: string, copy: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  root = testDirectory("acp-readiness-");
  env = { HOME: root, USERPROFILE: root, PATH: path.join(root, "path-bin") };
  home = acpProfileLayout(path.join(root, "pi-home")).acpGeminiDir;
  host = hostAgyOauthTokenPath(env);
  copy = path.join(home, "antigravity-acp", "antigravity-oauth-token");
});
function login(email = "one@example.test", refresh = "first", access = "short") {
  fs.mkdirSync(path.dirname(host), { recursive: true });
  fs.writeFileSync(
    host,
    JSON.stringify({
      id_token_email: email,
      token: { refresh_token: refresh, access_token: access },
    }),
  );
}
function runtime(version: string) {
  const file = path.join(root, "path-bin", "agy");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    `#!/bin/sh\ncase "$*" in\n--version) echo '${version}' ;;\n*) exit 20 ;;\nesac\n`,
    { mode: 0o700 },
  );
}
it("formats Windows .cmd/.bat spawns safely and fails closed on metacharacters", () => {
  const cmd = "C:\\Program Files\\agy\\agy.cmd";
  expect(
    agySpawnCommand(cmd, ["usage", "--json"], { ComSpec: "C:\\Windows\\cmd.exe" }, "win32"),
  ).toEqual({
    command: "C:\\Windows\\cmd.exe",
    args: ["/d", "/s", "/c", `""${cmd}" usage --json"`],
    windowsVerbatimArguments: true,
  });
  expect(agySpawnCommand("C:\\bin\\agy.exe", ["--version"], {}, "win32")).toEqual({
    command: "C:\\bin\\agy.exe",
    args: ["--version"],
  });
  expect(agySpawnCommand("/usr/local/bin/agy", ["--version"], {}, "darwin")).toEqual({
    command: "/usr/local/bin/agy",
    args: ["--version"],
  });
  expect(agySpawnCommand('C:\\bad"path\\agy.cmd', ["--version"], {}, "win32")).toBeNull();
  expect(agySpawnCommand("C:\\100%\\agy.bat", ["--version"], {}, "win32")).toBeNull();
  expect(agySpawnCommand(cmd, ["--version&calc"], {}, "win32")).toBeNull();
});

it("requires an installed agy even for API keys", () => {
  expect(inspectAcpRuntime({ ...env, GEMINI_API_KEY: "key" }).error).toContain("1.6.4");
});
it("validates supported agy semver versions against the 1.6.4 floor", () => {
  for (const [version, supported] of [
    ["1.5.99", false],
    ["1.6.3", false],
    ["0.9.99", false],
    ["1.6.4-beta", false],
    ["unknown", false],
    ["1.6.4", true],
    ["1.7.0", true],
    ["2.0.0", true],
  ] as const) {
    expect(isSupportedAgyVersion(version)).toBe(supported);
  }
});
it.skipIf(process.platform === "win32")("rejects agy 1.6.3 via subprocess probe", () => {
  runtime("1.6.3");
  expect(inspectAcpRuntime(env).error).toContain("1.6.4");
});
it.skipIf(process.platform === "win32")("accepts the minimum agy release", () => {
  runtime("1.6.4");
  expect(inspectAcpRuntime({ ...env, GEMINI_API_KEY: "key" }).ready).toBe(true);
});
it("retains private refreshes, invalidates on email or refresh-token changes, and propagates logout", () => {
  login();
  const original = syncAgyLogin(home, env);
  expect(original).toMatch(/^agy-cli:[a-f0-9]{64}$/);
  if (process.platform !== "win32") expect(fs.statSync(copy).mode & 0o777).toBe(0o600);
  login(undefined, undefined, "new-access");
  expect(syncAgyLogin(home, env)).toBe(original);
  expect(fs.readFileSync(copy, "utf8")).not.toContain("new-access");
  login("two@example.test");
  const next = syncAgyLogin(home, env);
  expect(next).not.toBe(original);
  login("two@example.test", "rotated");
  expect(syncAgyLogin(home, env)).not.toBe(next);
  expect(fs.readFileSync(copy, "utf8")).toContain("rotated");
  fs.unlinkSync(host);
  expect(() => syncAgyLogin(home, env)).toThrow("agy login");
  expect(fs.existsSync(copy)).toBe(false);
});
it("clears the private OAuth copy when switching to an API key", () => {
  login();
  syncAgyLogin(home, env);
  const keyEnv = { ...env, GEMINI_API_KEY: "offline" };
  const id = syncAgyLogin(home, keyEnv);
  expect(id).toMatch(/^api-key:/);
  expect(fs.existsSync(copy)).toBe(false);
  fs.unlinkSync(host);
  expect(syncAgyLogin(home, keyEnv)).toBe(id);
});

it("propagates logout even when Pi preflight blocks startup", () => {
  login();
  syncAgyLogin(home, env);
  fs.unlinkSync(host);
  const adapter = new PiProviderAdapter();
  adapter.bind({ ...env, PI_CODING_AGENT_DIR: path.join(root, "pi-home") }, "provider");
  expect(fs.existsSync(copy)).toBe(false);
});
it("resolves native auth even when Pi selects a stored OAuth record, without rewriting it", async () => {
  const stub = stubAgy(root);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  vi.stubEnv("YAAT_AGY_BIN", stub.YAAT_AGY_BIN);
  vi.stubEnv("GEMINI_API_KEY", stub.GEMINI_API_KEY);
  const credentials = new InMemoryCredentialStore();
  const { provider } = createAntigravityProvider();
  const record = {
    type: "oauth" as const,
    access: "unused",
    refresh: "unused",
    expires: Number.MAX_SAFE_INTEGER,
  };
  await credentials.modify(provider.id, () => Promise.resolve(record));
  const models = createModels({ credentials });
  models.setProvider(provider);
  expect(await models.getAuth(provider.id)).toEqual({ auth: {}, source: "OAuth" });
  expect(await credentials.read(provider.id)).toEqual(record);
  await expect(provider.auth.oauth!.refresh(record, new AbortController().signal)).rejects.toThrow(
    "agy login",
  );
});
it("uses static private configuration and passes binding credentials only to the child", () => {
  const dist = path.join(root, "release with spaces");
  configureAgyHome(home, dist, process.execPath);
  const session = { command: "agy", home, credentialId: "id" };
  const bridge = {
    YAAT_MCP_BRIDGE_TOKEN: "test-secret",
    YAAT_MCP_BRIDGE_URL: "http://127.0.0.1:12345/mcp",
  };
  const launch = agyLaunch(session, "yolo", bridge);
  expect(launch.env).toMatchObject({ ...bridge, GEMINI_HOME: home });
  expect(launch.nativeCli.args).toContain("--dangerously-skip-permissions");
  expect(agyLaunch(session, "default").env.YAAT_MCP_BRIDGE_TOKEN).toBeUndefined();
  vi.stubEnv("YAAT_READ_ONLY", "1");
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  expect(agyLaunch(session, "default", bridge).env.YAAT_READ_ONLY).toBe("1");
  const config = path.join(home, "config");
  const mcp = fs.readFileSync(path.join(config, "mcp_config.json"), "utf8");
  const hooks = fs.readFileSync(path.join(config, "hooks.json"), "utf8");
  const skills = fs.readFileSync(path.join(config, "skills.json"), "utf8");
  expect(JSON.parse(mcp)).toMatchObject({
    mcpServers: {
      "pi-bridge": {
        command: process.execPath,
        args: [path.join(dist, "agy-mcp-stdio.mjs")],
        timeoutSeconds: 1800,
        tools: {
          pi_panel_tool: { eager: true },
          pi_web_search: { eager: true },
          pi_fetch_content: { eager: true },
        },
      },
    },
  });
  expect(hooks).toContain("PreToolUse");
  expect(hooks).toContain("agy-hook.mjs");
  expect(JSON.parse(skills)).toEqual({
    exclude: [
      "/builtin/skills/antigravity_guide",
      "/builtin/skills/conversations",
      "/builtin/skills/run-workflow",
      "/builtin/skills/swarm_monitor",
      "/builtin/skills/swarm_pane",
    ],
  });
  configureAgyHome(home, dist, process.execPath, ["antigravity_guide", "agy-customizations"]);
  expect(JSON.parse(fs.readFileSync(path.join(config, "skills.json"), "utf8"))).toEqual({
    exclude: ["/builtin/skills/antigravity_guide", "/builtin/skills/agy-customizations"],
  });
  configureAgyHome(home, dist, process.execPath, []);
  expect(fs.existsSync(path.join(config, "skills.json"))).toBe(false);
  expect(mcp + hooks + skills + JSON.stringify(launch.nativeCli)).not.toMatch(
    /test-secret|127\.0\.0\.1:12345/,
  );
});
