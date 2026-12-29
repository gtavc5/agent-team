import * as fs from "node:fs";
import * as path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { AntigravityAcpConnection } from "../../src/acp-provider/acp/connection";
import { resolveConfigPath } from "../../src/acp-provider/primitives/config";
import { testDirectory } from "./helpers/temp-directory";

const hook = path.resolve(__dirname, "../../src/acp-provider/acp/hook.ts");

// Stand in for agy's hook launch without running any ACP tool or sending agent frames.
const invokeHook = `
  const { execFileSync } = require("node:child_process");
  const { writeFileSync } = require("node:fs");
  const [hook, result, name] = process.argv.slice(1);
  process.stdin.once("data", () => {
    writeFileSync(result, execFileSync(process.execPath, [hook], {
      input: JSON.stringify({ toolCall: { name } }),
      timeout: 5000,
    }));
    process.stdin.destroy();
  });
`;

it.each([
  { nativeWorkflows: true, name: "run_workflow", decision: "allow" },
  { nativeWorkflows: false, name: "run_workflow", decision: "deny" },
  {
    nativeWorkflows: true,
    disabledTools: ["run_workflow"],
    name: "run_workflow",
    decision: "deny",
  },
  { nativeWorkflows: true, readOnly: true, name: "run_workflow", decision: "deny" },
  {
    nativeWorkflows: true,
    disabledTools: ["read_file"],
    readOnly: true,
    name: "read_file",
    decision: "deny",
  },
])(
  "agy hook: $name is $decision with config $nativeWorkflows/$disabledTools and read-only $readOnly",
  async ({ nativeWorkflows, disabledTools, name, decision, readOnly }) => {
    const root = testDirectory("acp-hook-");
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    vi.stubEnv("PI_CODING_AGENT_DIR", path.join(root, "pi-home"));
    const configFile = resolveConfigPath();
    fs.mkdirSync(path.dirname(configFile), { recursive: true });
    fs.writeFileSync(configFile, JSON.stringify({ nativeWorkflows, disabledTools }));

    const result = path.join(root, "decision.json");
    const connection = new AntigravityAcpConnection({
      cwd: root,
      nativeCli: { command: process.execPath, args: ["--eval", invokeHook, hook, result, name] },
      env: { ...process.env, NODE: process.execPath, YAAT_READ_ONLY: readOnly ? "1" : undefined },
    });
    onTestFinished(() => connection.close());
    expect(await connection.process.exited).toMatchObject({ code: 0 });
    expect(JSON.parse(fs.readFileSync(result, "utf8"))).toMatchObject({ decision });
  },
);
