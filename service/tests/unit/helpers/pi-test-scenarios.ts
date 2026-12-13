import * as fs from "node:fs";
import { testDirectory } from "./temp-directory";
import * as path from "node:path";
import { afterEach, vi } from "vitest";
import { HostRegistry, type Host } from "../../../src/session/host";
import type { PiRpcSpawnOptions } from "../../../src/session/pi-rpc";
import type { SessionConfig } from "../../../src/session/types";
import { piFrame } from "../../snap/pi-wire";

export type PiTestRequest = { id: string; type: string; [key: string]: unknown };

export function piSessionTestFiles(prefix: string) {
  const cleanup: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });
  return { cleanup, tempDir: () => fs.realpathSync(testDirectory(prefix)) };
}

export function piTestConfig(dir: string, workspaceId: string, agentId: string): SessionConfig {
  const home = path.join(dir, "home");
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, "settings.json"), JSON.stringify({ packages: [] }));
  return {
    cwd: dir,
    backend: "pi",
    uploadsDir: dir,
    piAgentDir: home,
    piSessionDir: path.join(dir, "sessions"),
    workspaceId,
    agentId,
  };
}

export function piSpawnArg({ args }: PiRpcSpawnOptions, flag: string, fallback: string) {
  return args?.includes(flag) ? args[args.indexOf(flag) + 1] : fallback;
}

export function stubLocalRegistry(
  label: string,
  sessions: Pick<Host, "createSession" | "restoreSession">,
) {
  const info = { id: "local", label, type: "local", connected: true } as const;
  const registry = new HostRegistry();
  registry.register({
    ...info,
    getInfo: () => ({ ...info }),
    destroySession: () => Promise.resolve(),
    ...sessions,
  });
  return registry;
}

export function capturedUserEnd(text: unknown) {
  const frame = piFrame("message_end", { role: "user" });
  return { ...frame, message: { ...frame.message, content: [{ type: "text", text }] } };
}
