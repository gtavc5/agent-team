import { execFile } from "node:child_process";
import * as fs from "node:fs";
import { findPackageJSON } from "node:module";
import * as path from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { questionOnlyToolset } from "../../src/project/tools";
import { PanelBridge } from "../../src/session/panel-bridge";
import { manifest } from "../../src/session/pi-package-entry";
import { PiRpcClient } from "../../src/session/pi-rpc";
import { testDirectory } from "../unit/helpers/temp-directory";

const run = promisify(execFile);
const repo = path.resolve(__dirname, "../../..");

it(
  "loads the staged Pi extension, registers child extensions and keeps standalone tools built in",
  { timeout: 25_000 },
  async () => {
    const packageJSON = findPackageJSON("@earendil-works/pi-coding-agent", __filename);
    if (!packageJSON) throw new Error("The pinned Pi package is missing");
    const piPackage = path.dirname(packageJSON);
    const bin = manifest(piPackage).bin?.pi;
    if (!bin) throw new Error("The pinned Pi package has no CLI entry");
    const dir = path.join(testDirectory("yaat-staged-pi-"), "pi-home");
    fs.mkdirSync(dir);
    const bridge = new PanelBridge();
    try {
      const built = path.join(dir, "build");
      await run(process.execPath, ["esbuild.mjs"], {
        cwd: path.join(repo, "service"),
        env: { ...process.env, YAAT_BUILD_OUT_DIR: built },
      });
      for (const file of [
        "server.js",
        "pi-extension.mjs",
        "pi-bash-timeout.mjs",
        "pi-transient-retry.mjs",
        "pi-compact-low.mjs",
      ]) {
        const output = path.join(built, file);
        const map = JSON.parse(fs.readFileSync(`${output}.map`, "utf8")) as { sources: string[] };
        expect(map.sources.join("\n")).not.toMatch(/\/pi-(?:ai|coding-agent)\//);
        const code = fs.readFileSync(output, "utf8");
        const importsPi = /(?:require\(|import\(|from\s*)["']@earendil-works\/pi-coding-agent/.test(
          code,
        );
        expect(importsPi).toBe(file === "pi-extension.mjs" || file === "pi-compact-low.mjs");
        if (file === "server.js") {
          expect(code).not.toMatch(
            /(?:require\(|import\(|from\s*)["']@earendil-works\/pi-(?:ai|coding-agent)/,
          );
        }
        if (file.endsWith(".mjs")) fs.renameSync(output, path.join(dir, file));
      }
      const bundle = path.join(dir, "pi-extension.mjs");
      const acpEntry = path.join(built, "pi-antigravity-acp.mjs");
      const requiredChild = path.join(dir, "required-child");
      fs.mkdirSync(path.join(dir, "bundle"));
      fs.writeFileSync(
        path.join(dir, "bundle/required-child-extensions.js"),
        `
      exports.registerRequiredChildExtensions = ({sessionId, extensions}) => {
        require("node:fs").writeFileSync(${JSON.stringify(requiredChild)}, JSON.stringify({sessionId, extensions}));
        return {dispose() {}};
      };`,
      );
      const { port } = await bridge.listen();
      const token = bridge.registerSession({ getToolset: questionOnlyToolset });
      const spawnPi = (
        extensions: string[],
        sessionDir: string,
        extraEnv: Record<string, string> = {},
      ) =>
        PiRpcClient.spawn({
          binary: process.execPath,
          cwd: dir,
          requestTimeoutMs: 5000,
          args: [
            path.join(piPackage, bin),
            "--mode",
            "rpc",
            "--offline",
            "--no-extensions",
            "--no-context-files",
            "--no-mcp",
            "--session-dir",
            path.join(dir, sessionDir),
            ...extensions.flatMap((ext) => ["-e", ext]),
          ],
          env: {
            PATH: process.env.PATH,
            SystemRoot: process.env.SystemRoot,
            HOME: dir,
            USERPROFILE: dir,
            XDG_CONFIG_HOME: dir,
            PI_CODING_AGENT_DIR: dir,
            PI_OFFLINE: "1",
            ...extraEnv,
          },
        });
      const rpc = spawnPi([bundle], "sessions", {
        YAAT_PANEL_PORT: String(port),
        YAAT_PANEL_TOKEN: token,
        YAAT_PI_SUBAGENTS_ROOT: dir,
        YAAT_PI_ANTIGRAVITY_ENTRY: acpEntry,
      });
      try {
        const ready = await bridge.waitForReady(token, 6000);
        expect(ready.ownerToolNames).toEqual(["ask_questions"]);
        const { sessionId } = await rpc.call("get_state");
        expect(sessionId).toBeTruthy();
        expect(ready.requiredExtensionsRegistered).toBe(true);
        expect(JSON.parse(fs.readFileSync(requiredChild, "utf8"))).toEqual({
          sessionId,
          extensions: [
            {
              id: "yaat-bash-timeout",
              path: fs.realpathSync(path.join(dir, "pi-bash-timeout.mjs")),
            },
            {
              id: "yaat-transient-retry",
              path: fs.realpathSync(path.join(dir, "pi-transient-retry.mjs")),
            },
            {
              id: "yaat-compact-low",
              path: fs.realpathSync(path.join(dir, "pi-compact-low.mjs")),
            },
            { id: "antigravity-acp", path: fs.realpathSync(acpEntry) },
          ],
        });
        expect((await rpc.call("get_commands")).commands.map(({ name }) => name)).toContain(
          "quota",
        );
      } finally {
        await rpc.shutdown();
      }

      const standaloneToolsOut = path.join(dir, "standalone-tools.json");
      const inventory = path.join(dir, "inventory.mjs");
      fs.writeFileSync(
        inventory,
        `
        import { writeFileSync } from "node:fs";
        export default function(pi) {
          pi.on("session_start", () => {
            writeFileSync(${JSON.stringify(standaloneToolsOut)}, JSON.stringify({
              active: pi.getActiveTools(),
              sources: pi.getAllTools().map(tool => tool.sourceInfo?.source),
            }));
          });
        }
      `,
      );
      const standalone = spawnPi(
        [path.join(dir, "pi-transient-retry.mjs"), inventory],
        "standalone-sessions",
      );
      const standaloneErrors: unknown[] = [];
      standalone.on("event", (event: { type: string }) => {
        if (event.type === "extension_error") standaloneErrors.push(event);
      });
      try {
        await standalone.call("get_state");
        const tools = JSON.parse(fs.readFileSync(standaloneToolsOut, "utf8")) as {
          active: string[];
          sources: string[];
        };
        expect(tools.sources.every((source) => source === "builtin")).toBe(true);
        expect(new Set(tools.active)).toEqual(new Set(["read", "bash", "edit", "write"]));
        expect(standaloneErrors).toEqual([]);
      } finally {
        await standalone.shutdown();
      }
    } finally {
      await bridge.close();
    }
  },
);
