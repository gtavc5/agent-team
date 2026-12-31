import { existsSync } from "node:fs";
import { setGlobalProxyFromEnv } from "node:http";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { login } from "../../src/acp-provider/primitives/constants";
import { loadConfig } from "../../src/config/config";
import { doctor } from "../../src/server/doctor";
import { formatReport, serviceReport } from "../../src/server/diagnostics";
import { applyRuntimeEnvironment, findExecutable } from "../../src/config/runtime";
import { MISSING_AFSCTOOL } from "../../src/storage/apfs-compress";
import { executable } from "./helpers/deploy-sandbox";
import { read, seedFile } from "./helpers/fs-test";
import { testDirectory } from "./helpers/temp-directory";
import { agyStubEnv, installAgyStub, stubAgy } from "../agy-stub";
import { inspectAcpRuntime } from "../../src/acp-provider/agy";

function base(toml?: string) {
  const dir = testDirectory("yaat-doctor-");
  if (toml !== undefined) seedFile(join(dir, "config.toml"), toml);
  return dir;
}
afterEach(() => vi.unstubAllEnvs());
const redact = (report: ReturnType<typeof serviceReport>) =>
  expect(JSON.stringify(report) + formatReport(report)).not.toContain("supersecret");

it.runIf(process.platform === "win32").each(["exe", "cmd", "bat"])(
  "finds a Windows %s executable without a suffix",
  (extension) => {
    const dir = base();
    const binary = seedFile(join(dir, `agy.${extension}`), "fixture");
    expect(findExecutable("agy", { PATH: dir })).toBe(binary);
  },
);

it.each([
  'enabled = "false"',
  "max_cards = 1.2",
  "max_cards = 31",
  "budget_chars = 199",
  "min_score = -1",
  "fact_recency_half_life_days = 0",
  "mmr_lambda = 1.1",
])("rejects invalid memory setting %s", (line) => {
  expect(() => loadConfig(base(`[memory]\n${line}`))).toThrow(`memory.${line.split(" ")[0]}`);
});

it("accepts ACP proxy enabled and upstream_url settings and ignores unknown keys", () => {
  const dir = base(
    '[pi.acp]\nexclude_builtin_skills = ["antigravity_guide", "conversations", "antigravity_guide"]\n[pi.acp.proxy]\nenabled = false\nupstream_url = "http://[::1]:9876/"\nport = 0\nmax_retries = 1\nunexpected = 0',
  );
  expect(loadConfig(dir).pi.acp).toEqual({
    exclude_builtin_skills: ["antigravity_guide", "conversations"],
    proxy: {
      enabled: false,
      upstream_url: "http://[::1]:9876",
    },
  });
  expect(
    loadConfig(base("[pi.acp]\nexclude_builtin_skills = []")).pi.acp?.exclude_builtin_skills,
  ).toEqual([]);
});

it.each([
  ["proxy = []", "[pi.acp]", "[pi.acp.proxy] table"],
  ["proxy = 2026-01-01", "[pi.acp]", "[pi.acp.proxy] table"],
  ['exclude_builtin_skills = "antigravity_guide"', "[pi.acp]", "exclude_builtin_skills"],
  ["exclude_builtin_skills = [123]", "[pi.acp]", "exclude_builtin_skills"],
  [
    'exclude_builtin_skills = ["builtin/skills/antigravity_guide"]',
    "[pi.acp]",
    "exclude_builtin_skills",
  ],
  ['exclude_builtin_skills = [".."]', "[pi.acp]", "exclude_builtin_skills"],
  ['exclude_builtin_skills = [""]', "[pi.acp]", "exclude_builtin_skills"],
  ...[
    ['enabled = "false"', "enabled"],
    ['upstream_url = "https://user:supersecret@example.test"', "upstream_url"],
  ].map(([line, field]) => [line, "[pi.acp.proxy]", field]),
])("rejects ACP setting %s", (line, table, field) => {
  const dir = base(`${table}\n${line}`);
  expect(() => loadConfig(dir)).toThrow(field);
  expect(() => loadConfig(dir)).not.toThrow("supersecret");
});

it.each([undefined, "password = !supersecret", '[server.proxy]\nhttps_proxy = "supersecret"'])(
  "doctor blocks missing or invalid config (%s)",
  (toml) => {
    const dir = base(toml);
    const { ok, report } = doctor(dir);
    const code = toml ? "CONFIG_INVALID" : "CONFIG_MISSING";
    expect(ok).toBe(false);
    expect(report.issues[0]).toMatchObject({
      code,
      stage: "config",
      source: join(dir, "config.toml"),
    });
    expect(formatReport(report)).toContain(report.issues[0].nextStep);
    redact(report);
  },
);

it("reports 1-based TOML syntax error line without leaking source lines", () => {
  const dir = base('[user]\nname = "Ada"\npassword = !supersecret\n');
  const { ok, report } = doctor(dir);
  expect(ok).toBe(false);
  expect(report.issues[0]).toMatchObject({
    code: "CONFIG_INVALID",
    stage: "config",
    value: "invalid TOML at line 3",
  });
  redact(report);
});

it("diagnoses blocked uploads without replacing the file", () => {
  const sourceText = "[malformed:supersecret";
  const dir = base("");
  const source = seedFile(join(dir, "state/uploads"), sourceText);
  const { ok, report } = doctor(dir);
  expect(ok).toBe(false);
  expect(report.issues).toContainEqual(
    expect.objectContaining({ code: "UPLOADS_UNAVAILABLE", source }),
  );
  expect(read(source)).toBe(sourceText);
  redact(report);
});

it("warns about stale ACP binary config without exposing it or overriding agy", () => {
  const dir = base(
    '[server.proxy]\nhttps_proxy="http://user:supersecret@proxy"\n[pi.acp]\nbinary="private-supersecret-command"\npermissions="auto_edit"',
  );
  const agy = stubAgy(dir);
  for (const [key, value] of Object.entries({ ...agy, HOME: dir, USERPROFILE: dir }))
    vi.stubEnv(key, value);
  const { ok, report } = doctor(dir);
  expect(ok).toBe(true);
  expect(report.issues).toContainEqual(
    expect.objectContaining({
      severity: "warning",
      code: "acp_binary_ignored",
      source: "config.toml: pi.acp.binary",
    }),
  );
  expect(report.facts).toMatchObject({
    acpPermissions: { value: "auto_edit" },
    HTTPS_PROXY: { source: "config.toml: server.proxy.https_proxy" },
    acpRuntime: { value: agy.YAAT_AGY_BIN },
    acpReadiness: { value: "ready" },
  });
  redact(report);
});

it("mocks only the Windows version probe, preserving key and OAuth readiness", () => {
  const dir = base("[pi]");
  const env = { ...agyStubEnv(dir, true), HOME: dir, USERPROFILE: dir };
  installAgyStub(env.YAAT_AGY_BIN);
  expect(inspectAcpRuntime(env).ready).toBe(true);
  const withoutKey = { ...env, GEMINI_API_KEY: undefined };
  expect(inspectAcpRuntime(withoutKey)).toMatchObject({ ready: false, error: login });
  seedFile(
    join(dir, ".gemini/antigravity-cli/antigravity-oauth-token"),
    JSON.stringify({ id_token_email: "offline@example.test", token: { refresh_token: "fixture" } }),
  );
  expect(inspectAcpRuntime(withoutKey).ready).toBe(true);
});

it("checks the agy version and local login without refreshing credentials or writing a Pi home", () => {
  const dir = base("[pi]");
  const agy = stubAgy(dir);
  for (const [key, value] of Object.entries({
    ...agy,
    HOME: dir,
    USERPROFILE: dir,
    GEMINI_API_KEY: undefined,
  }))
    vi.stubEnv(key, value);
  const auth = {
    id_token_email: "supersecret@example.test",
    token: { refresh_token: "supersecret-token" },
  };
  const value = JSON.stringify(auth);
  expect(doctor(dir).report.issues).toContainEqual(
    expect.objectContaining({
      code: "acp_not_ready",
      nextStep: login,
    }),
  );
  const file = seedFile(join(dir, ".gemini/antigravity-cli/antigravity-oauth-token"), value);
  const { ok, report } = doctor(dir);
  expect(ok).toBe(true);
  expect(report.issues).not.toContainEqual(expect.objectContaining({ code: "acp_not_ready" }));
  expect(report.facts.acpReadiness.value).toBe("ready");
  expect(report.facts.acpRemoteAuth.value).toBe("unverified offline");
  expect(read(file)).toBe(value);
  expect(existsSync(join(dir, "state/pi-home"))).toBe(false);
  redact(report);
});

it("omits ACP readiness diagnostics for an excluded npm package", () => {
  const dir = base('[pi]\nexclude_packages = ["npm:pi-antigravity-acp-provider"]');
  const report = serviceReport(dir, loadConfig(dir), undefined, {
    HOME: dir,
    USERPROFILE: dir,
    PATH: dir,
  });
  expect(report.facts.acpReadiness).toBeUndefined();
  expect(report.issues.filter(({ code }) => code.startsWith("acp_"))).toEqual([]);
});

it("routes explicit proxy settings while leaving inherited mode and loopback alone", () => {
  const proxy = "http://proxy.invalid";
  for (const key of ["no_proxy", "NODE_USE_ENV_PROXY"]) vi.stubEnv(key, undefined);
  vi.stubEnv("HTTP_PROXY", proxy);
  vi.stubEnv("NO_PROXY", "example.org");
  const restore = setGlobalProxyFromEnv({});
  try {
    applyRuntimeEnvironment();
    const exclusions: unknown = expect.arrayContaining(["127.0.0.1", "example.org"]);
    expect(process.env.no_proxy?.split(",")).toEqual(exclusions);
    expect(process.env.NODE_USE_ENV_PROXY).toBeUndefined();
    applyRuntimeEnvironment({ http_proxy: proxy, no_proxy: "example.org" });
    expect(process.env).toMatchObject({
      HTTP_PROXY: proxy,
      http_proxy: proxy,
      NODE_USE_ENV_PROXY: "1",
    });
    expect(process.env.no_proxy?.split(",")).toEqual(exclusions);
  } finally {
    restore();
  }
});

it("emits a non-blocking MISSING_AFSCTOOL warning only on darwin when afsctool is absent", () => {
  const dir = base("[pi]\n");
  const missingEnv = { HOME: dir, USERPROFILE: dir, PATH: "", YAAT_NO_DEFAULT_PATH: "1" };
  const missing = doctor(dir, { env: missingEnv, platform: "darwin" });
  expect(missing.ok).toBe(true);
  expect(missing.report.issues).toContainEqual(
    expect.objectContaining({
      severity: "warning",
      stage: "storage",
      code: MISSING_AFSCTOOL.code,
      nextStep: MISSING_AFSCTOOL.nextStep,
    }),
  );
  if (process.platform !== "win32") {
    const binDir = join(dir, "bin");
    const bin = executable(binDir, "afsctool", "exit 0");
    const present = doctor(dir, { env: { ...missingEnv, PATH: binDir }, platform: "darwin" });
    expect(present.report.facts.apfsCompression).toEqual({ value: bin, source: "afsctool" });
    expect(present.report.issues).not.toContainEqual(
      expect.objectContaining({ code: MISSING_AFSCTOOL.code }),
    );
  }
  const linux = doctor(dir, { env: missingEnv, platform: "linux" });
  expect(linux.report.facts.apfsCompression).toBeUndefined();
  expect(linux.report.issues).not.toContainEqual(
    expect.objectContaining({ code: MISSING_AFSCTOOL.code }),
  );
});

it("reports browser bridge config in doctor without leaking token and warns on bind failure", () => {
  const dir = base(
    '[pi]\nenabled = false\n[browser]\nhttp_endpoint = "http://127.0.0.1:19222"\ntoken = "supersecret"\n',
  );
  const { ok, report } = doctor(dir);
  expect(ok).toBe(true);
  expect(report.facts.browserBridge).toEqual({
    value: "configured (port 9223, tcp)",
    source: "config.toml: browser",
  });
  redact(report);

  const live = serviceReport(dir, loadConfig(dir), undefined, process.env, null, process.platform, {
    configured: true,
    configuredPort: 9223,
    transport: "tcp",
    bindError: { code: "EADDRINUSE", message: "Failed to bind port 9223 on 127.0.0.1" },
  });
  expect(live.facts.browserBridge.value).toBe("bind failed on port 9223 (EADDRINUSE)");
  expect(live.issues).toContainEqual(
    expect.objectContaining({
      severity: "warning",
      stage: "browser",
      code: "browser_bridge_bind_failed",
    }),
  );
  redact(live);
});
