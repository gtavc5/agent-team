import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { verifyPortClosed } from "../../../scripts/dev/browser-harness";
import { PanelBridge } from "../../src/session/panel-bridge";
import { PiRpcClient } from "../../src/session/pi-rpc";
import {
  discoverLocalPiPackages,
  prepareControlledPiAgentHome as prepareManagedPiHome,
} from "../../src/session/pi-agent-home";
import { localPiBinary } from "../local-pi";

const subagents = localPiBinary && discoverLocalPiPackages().piSubagentsRoot;

it.skipIf(!process.env.CI && !process.env.PI_BINARY && !subagents)(
  "keeps excluded package resources out of the managed Pi home",
  async () => {
    if (!localPiBinary)
      throw new Error("Pi E2E requires the pi binary (@earendil-works/pi-coding-agent) on PATH");
    if (!subagents) throw new Error("Pi E2E requires a local pi-subagents installation");
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "yaat-pi-home-")));
    onTestFinished(() => {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
      expect(fs.existsSync(root)).toBe(false);
    });
    const processes: PiRpcClient[] = [];
    const bridge = new PanelBridge();
    const { port } = await bridge.listen();
    onTestFinished(async () => {
      try {
        await Promise.all(processes.map((rpc) => rpc.shutdown()));
      } finally {
        await bridge.close();
        expect(await verifyPortClosed(port)).toBe(true);
      }
    });
    const host = path.join(root, "host");
    const excluded = path.join(root, "fixture-excluded");
    const write = (file: string, value: string | object) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value), {
        mode: 0o600,
      });
    };
    write(path.join(excluded, "package.json"), { name: "fixture-excluded", version: "1.0.0" });
    write(
      path.join(excluded, "extensions/leaked.ts"),
      `export default pi => pi.registerCommand("leaked-extension", { handler() {} });`,
    );
    write(
      path.join(excluded, "skills/leaked-skill/SKILL.md"),
      "---\nname: leaked-skill\ndescription: Test skill\n---\nSkill body\n",
    );
    write(path.join(excluded, "prompts/leaked-prompt.md"), "Prompt body\n");
    write(path.join(host, "settings.json"), {
      packages: [subagents, excluded],
    });
    write(path.join(host, "auth.json"), {});
    write(path.join(host, "models-store.json"), {});
    write(path.join(host, "models.json"), {});
    const spawn = (agentDir: string, args: string[] = [], env: NodeJS.ProcessEnv = {}) => {
      const rpc = PiRpcClient.spawn({
        binary: localPiBinary,
        cwd: root,
        args: ["--mode", "rpc", "--no-session", "--no-context-files", "--no-mcp", ...args],
        requestTimeoutMs: 10_000,
        env: {
          PATH: process.env.PATH,
          HOME: root,
          XDG_CONFIG_HOME: root,
          TMPDIR: root,
          PI_SUBAGENTS_TEMP_ROOT: root,
          PI_CODING_AGENT_DIR: agentDir,
          PI_OFFLINE: "1",
          ...env,
        },
      });
      processes.push(rpc);
      return rpc;
    };
    const commandNames = async (rpc: PiRpcClient) =>
      (await rpc.call("get_commands")).commands.map(({ name }) => name);
    const excludedCommands = ["leaked-extension", "skill:leaked-skill", "leaked-prompt"];
    // Positive control: Pi loads all three resources when given the host settings.
    const control = spawn(host);
    expect(await commandNames(control)).toEqual(expect.arrayContaining(excludedCommands));
    await control.shutdown();
    processes.pop();

    const home = prepareManagedPiHome(
      { piExcludePackages: ["fixture-excluded"] },
      path.join(root, "instance"),
      host,
    );
    for (const name of ["auth.json", "models.json"])
      expect(fs.readlinkSync(path.join(home.piAgentDir, name))).toBe(path.join(host, name));
    expect(fs.lstatSync(home.settingsPath).isFile()).toBe(true);
    const store = path.join(home.piAgentDir, "models-store.json");
    expect(fs.lstatSync(store).isFile()).toBe(true);
    const token = bridge.registerSession({ getToolset: () => null });
    const bundle = path.resolve(__dirname, "../../../dist/pi-extension.mjs");
    const rpc = spawn(home.piAgentDir, ["-e", bundle], {
      ...home.env,
      YAAT_PI_SUBAGENTS_ROOT: subagents,
      YAAT_PANEL_PORT: String(port),
      YAAT_PANEL_TOKEN: token,
    });
    const ready = await bridge.waitForReady(token, 8000);
    expect(ready.requiredExtensionsRegistered).toBe(true);
    expect(ready.subagentsSessionId).toBeTruthy();
    const commands = await commandNames(rpc);
    for (const name of excludedCommands) expect(commands).not.toContain(name);
    expect(fs.readFileSync(store, "utf8")).toBe("{}");
  },
  45_000,
);
