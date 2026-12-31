import { aroundAll, onTestFinished, vi } from "vitest";
import { testDirectory } from "./temp-directory";
import { yaatLayout } from "../../../src/storage/layout";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AntigravityAcpConnection } from "../../../src/acp-provider/acp/connection";
import type { AntigravityConnectionFactory } from "../../../src/acp-provider/runtime";
import { FALLBACK_MODELS } from "../../../src/acp-provider/primitives/models";
import snap from "../../snap/agy-fork.json";

// One replay may launch several real supervisor + CLI pairs in sequence.
export const REPLAY_TIMEOUT_MS = 30_000;
const version = "1.6.4";

// Reuse one executable and its version cache for the whole Windows suite.
// POSIX tests modify their own probe and inspect its invocation log.
let windowsProbe: string;
if (process.platform === "win32") {
  aroundAll(async (runSuite) => {
    const dir = mkdtempSync(join(tmpdir(), "agy-version-"));
    try {
      windowsProbe = join(dir, "agy.exe");
      const compiler = join(
        process.env.SystemRoot!,
        "Microsoft.NET/Framework64/v4.0.30319/csc.exe",
      );
      const source = join(dir, "version.cs");
      writeFileSync(
        source,
        `class VersionProbe { static int Main(string[] args) {
        if (args.Length != 1 || args[0] != "--version") return 64;
        System.Console.WriteLine("${version}"); return 0;
      }}`,
      );
      execFileSync(compiler, ["/nologo", "/out:" + windowsProbe, source], {
        windowsHide: true,
        timeout: 20_000,
      });
      await runSuite();
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  }, REPLAY_TIMEOUT_MS);
}

function replayVersion(root: string) {
  if (process.platform === "win32") return windowsProbe;
  const binary = join(root, "agy");
  writeFileSync(
    binary,
    `#!/bin/sh\necho "$*" >> "$0.log"\n[ "$1" = --version ] || exit 64\necho ${version}\n`,
    { mode: 0o700 },
  );
  return binary;
}

export const model = {
  ...FALLBACK_MODELS[0],
  id: snap.fork.result.models.currentModelId,
  reasoning: false,
};

type TapeRecord = Request | { result: unknown };

interface Request {
  method: string;
  params: { sessionId: string; prompt?: { text?: string; resource?: { text: string } }[] };
}

type ReplayAction = "error" | "auth" | "exit" | "stall" | "withoutFork" | "turn" | "missingSession";

export class AgyReplay {
  readonly root = testDirectory("agy-replay-");
  readonly layout = yaatLayout(this.root);
  readonly binary = replayVersion(this.root);
  private readonly file = join(this.root, "replay.jsonl");
  private finished = false;
  readonly flags: (string | undefined)[] = [];
  readonly connections: AntigravityAcpConnection[] = [];

  replies: Record<string, ReplayAction[]> = {};
  constructor() {
    // Runs before testDirectory cleanup even when Vitest times out mid-turn.
    onTestFinished(async () => {
      this.finished = true;
      try {
        await Promise.all(
          this.connections.map(async (connection) => {
            if (connection.process.alive) await connection.close();
            await connection.process.exited;
          }),
        );
      } finally {
        vi.unstubAllEnvs();
      }
    });
    vi.stubEnv("PI_CODING_AGENT_DIR", this.layout.piHomeDir);
    vi.stubEnv("YAAT_AGY_BIN", this.binary);
    vi.stubEnv("GEMINI_API_KEY", "offline-test-key");
    vi.stubEnv("YAAT_READ_ONLY", undefined);
    writeFileSync(this.file, "");
  }

  connect: AntigravityConnectionFactory = (options) => {
    if (this.finished) throw new Error("ACP replay already finished");
    this.flags.push(options.env.YAAT_READ_ONLY);
    const connection = new AntigravityAcpConnection({
      ...options,
      // All tape paths are absolute. A Windows cwd pins its directory.
      cwd: __dirname,
      nativeCli: {
        command: process.execPath,
        args: [
          join(__dirname, "agy-stdio.mjs"),
          this.file,
          JSON.stringify(this.replies),
          String(this.flags.length),
        ],
      },
    });
    this.replies = {};
    this.connections.push(connection);
    return connection;
  };

  readFiles(paths: string[]) {
    this.callTools(paths.map((path) => ({ name: "pi_read", arguments: { path } })));
  }

  callTools(calls: { name: string; arguments: Record<string, unknown> }[]) {
    writeFileSync(this.file + ".calls", JSON.stringify(calls));
  }

  private get records(): TapeRecord[] {
    return readFileSync(this.file, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as TapeRecord);
  }
  get requests() {
    return this.records.filter((record) => "method" in record);
  }

  get results() {
    return this.records.flatMap((record) => ("result" in record ? [record.result] : []));
  }

  get sessions() {
    return this.requests.filter((r) => r.method === "session/new");
  }

  get prompts() {
    return this.requests.flatMap(({ params }) =>
      params?.prompt
        ? [params.prompt.map((block) => block.text ?? block.resource?.text ?? "").join("")]
        : [],
    );
  }
}

export function forkDatabase(layout: AgyReplay["layout"]) {
  mkdirSync(layout.acpConversationsDir, { recursive: true });
  mkdirSync(layout.acpProfileDir, { recursive: true });
  const db = new DatabaseSync(join(layout.acpConversationsDir, `${snap.fork.result.sessionId}.db`));
  db.exec("CREATE TABLE steps(idx INTEGER); CREATE TABLE gen_metadata(idx INTEGER)");
  for (const step of snap.storage.steps) db.prepare("INSERT INTO steps VALUES (?)").run(step);
  for (const idx of snap.storage.gen_metadata)
    db.prepare("INSERT INTO gen_metadata VALUES (?)").run(idx);
  return db;
}
