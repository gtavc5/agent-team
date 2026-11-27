import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import * as fs from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parse } from "@iarna/toml";
import { beforeEach, describe, expect, it } from "vitest";
import { assertCurrentLayout } from "../../src/storage/layout";
import { HistoryDb } from "../../src/workspace/history-db";
import { userMessage } from "./helpers/history";
import {
  databases,
  inventory,
  legacyFiles as files,
  migrateArgs,
  migrator,
  read,
  modeOf as mode,
  seedFile as write,
} from "./helpers/migrate-instance";
import { testDirectory } from "./helpers/temp-directory";
const unchanged = "No layout changes needed.\n";
const piSession = "pi-sessions/native.jsonl";
const missing = (...paths: string[]) =>
  expect(paths.filter((path) => fs.lstatSync(path, { throwIfNoEntry: false }))).toEqual([]);
function expectMigratedPiLog(dest: string, contents: string) {
  expect(read(dest)).toBe(contents);
  expect(mode(dirname(dest))).toBe(0o700);
}
function node(args: string[], status = 0) {
  const result = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 5000 });
  expect(result.status, result.error?.message ?? result.stderr).toBe(status);
  return result;
}

const migrationSuite = describe.skipIf(process.platform === "win32");
migrationSuite("migrate-layout.mjs", { timeout: 20_000 }, () => {
  let root: string, repo: string, base: string;
  beforeEach(() => {
    root = fs.realpathSync(testDirectory("yl-"));
    repo = join(root, "checkout");
    base = join(root, "i");
    fs.mkdirSync(repo, { mode: 0o755 });
  });
  const at = (name: string) => join(base, name);
  function migrate(action = "--apply", error?: string, dest = base) {
    const snapshot = () => inventory(root, "preflight");
    const before = action === "--check" || error ? snapshot() : undefined;
    const result = node(migrateArgs(dest, repo, action), error ? 1 : 0);
    if (error) expect(result.stderr).toContain(error);
    if (before) expect(snapshot()).toEqual(before);
    return result.stdout;
  }
  const check = () => migrate("--check");
  const refuse = (error: string, dest = base) => migrate("--apply", error, dest);

  it("checks without writing and checkpoints five WAL databases only after conflict preflight", () => {
    const seed = `const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]);
      db.exec('PRAGMA journal_mode=WAL; CREATE TABLE rows (value TEXT)');
      db.prepare('INSERT INTO rows VALUES (?)').run(process.argv[2]);
      process.exit(0);`;
    for (const [old, dest] of databases) {
      fs.mkdirSync(dirname(at(old)), { recursive: true });
      node(["-e", seed, at(old), dest]);
      expect(fs.statSync(at(`${old}-wal`)).size).toBeGreaterThan(0);
    }
    write(at(".agent-team/cache/settings.json"), "{}");
    for (const [file, error] of [
      ["cache/commands.json", "Conflicting paths"],
      ["state/usage.sqlite-wal", "Orphan or conflicting SQLite sidecars"],
    ]) {
      const conflict = write(at(file), "conflict");
      refuse(error);
      fs.unlinkSync(conflict);
    }
    const plan = check();
    for (const [old] of databases) expect(plan).toContain(`checkpoint ${at(old)}`);
    migrate();
    assertCurrentLayout(base, { installedRepoDir: repo });
    for (const [old, dest] of databases) {
      missing(at(old), at(`${old}-wal`), at(`${old}-shm`));
      expect(mode(at(dest))).toBe(0o600);
      using db = new DatabaseSync(at(dest), { readOnly: true });
      expect(db.prepare("SELECT * FROM rows").all()).toEqual([{ value: dest }]);
    }
  });

  it("preserves Push identity, external Pi links, executability and logs", () => {
    const inodes = files.map(([old, , data]) => fs.statSync(write(at(old), data)).ino);
    const host = write(join(root, "host.json"), '{"host":"external"}');
    const unknown = write(at("logs/operator.log"), "unknown log");
    write(at("pi-agent-home/tool"), "#!/bin/sh\nprintf ready\n", 0o755);
    fs.symlinkSync(host, at("pi-agent-home/auth.json"));
    fs.chmodSync(base, 0o755);
    const plan = check();
    expect(plan).toContain(`move ${at(files[0][0])} -> ${at(files[0][1])}`);
    expect(plan).toContain(`remove empty legacy directory ${at(".agent-team/cache")}`);
    migrate();
    missing(at(".agent-team"));
    for (const [i, [old, dest, data]] of files.entries()) {
      if (old !== dest) missing(at(old));
      expect(fs.readFileSync(at(dest))).toEqual(Buffer.from(data));
      expect(fs.statSync(at(dest))).toMatchObject({ ino: inodes[i], uid: process.getuid?.() });
      expect(mode(at(dest))).toBe(0o600);
    }
    for (const dir of [base, at("state"), at("state/push")]) expect(mode(dir)).toBe(0o700);
    expect([mode(unknown), read(unknown)]).toEqual([0o644, "unknown log"]);
    expect(fs.readlinkSync(at("state/pi-home/auth.json"))).toBe(host);
    expect([read(host), mode(host)]).toEqual(['{"host":"external"}', 0o644]);
    const tool = at("state/pi-home/tool");
    expect(mode(tool)).toBe(0o700);
    expect(spawnSync(tool, { encoding: "utf8" })).toMatchObject({ status: 0, stdout: "ready" });
  });

  it("merges prices and pins without exposing secrets, then preserves explicit TOML", () => {
    const config =
      '# Owner notes\n[auth]\nsession_secret = "keep-secret"\n[runtime] # partial pins\nnode = "/opt/node"\n';
    const runtime = { node: "/opt/node", npm: "/opt/npm", pi: "/opt/pi" };
    const pins = `${Object.values(runtime).join("\n")}\n`;
    const rates = { input: 1, cacheRead: 0, cacheWrite: 0, output: 2 };
    const schedule = { channel: "local", effective: "2026-01-15", ...rates };
    const receipt = {
      source: "acp",
      sessionId: "native",
      id: "invoice",
      asOf: "2026-02-01",
      usd: 1e-7,
    };
    const local = JSON.stringify({ schedules: [schedule], receipts: [receipt] });
    const cfg = write(at("config.toml"), config);
    const pinFile = write(at(".yaat-runtime-paths"), pins.replace("/opt/node", "/bad/node"));
    refuse("Conflicting config.toml runtime.node");
    write(pinFile, pins);
    const priceFile = write(at("usage-pricing.json"), local);
    const plan = check();
    expect(plan).toContain("add runtime.npm, runtime.pi");
    expect(plan).toMatch(/seed usage\.pricing \(\d+ schedules, 1 receipts\)/);
    expect(plan).not.toMatch(/keep-secret|\/opt\/pi/);
    migrate();
    const published = read(cfg);
    for (const line of config.trimEnd().split("\n")) expect(published.split("\n")).toContain(line);
    const example = parse(read(join(dirname(migrator), "../config.example.toml"))) as {
      usage: { pricing: { schedules: unknown[] } };
    };
    const pricing = {
      schedules: [...example.usage.pricing.schedules, schedule],
      receipts: [receipt],
    };
    expect(parse(published)).toMatchObject({ runtime, usage: { pricing } });
    expect(mode(cfg)).toBe(0o600);
    missing(pinFile, priceFile);
    write(pinFile, pins);
    write(priceFile, local);
    migrate();
    expect(read(cfg)).toBe(published);
    missing(pinFile, priceFile);
    expect(migrate()).toBe(unchanged);
    const explicit = `${config}\n[usage.pricing]\nschedules = []\n`;
    write(cfg, explicit);
    write(priceFile, local);
    refuse("Conflicting config.toml usage.pricing");
    write(priceFile, '{"schedules":[]}');
    migrate();
    expect(read(cfg)).toBe(explicit);
    missing(priceFile);
  });

  it("rejects missing Pi targets and rewrites both anchors on interrupted rerun", () => {
    const metadata = (sessionFile: string) => {
      const persistedSessionAnchor = { sessionFile, leafId: "end", entryCount: 4 };
      const managed = { session: { sessionFile, persistedSessionAnchor } };
      return { id: "ws", agents: [managed, { session: { sessionFile: "/external/pi.jsonl" } }] };
    };
    const old = at(piSession);
    write(at(".agent-team/cache/workspaces/ws.json"), JSON.stringify(metadata(old)));
    refuse("Cannot verify migrated Pi session");
    const dest = write(at(`logs/${piSession}`), '{"type":"session"}\n');
    expect(check()).toContain(`write ${at("cache/workspaces/ws.json")}`);
    migrate();
    expect(JSON.parse(read(at("cache/workspaces/ws.json")))).toEqual(metadata(dest));
    expectMigratedPiLog(dest, '{"type":"session"}\n');
    expect(check()).toBe(unchanged);
  });

  it("updates Pi dispatch proof in history.db without changing the message identity or sequence", () => {
    const native = '{"type":"session","id":"native-id"}\n';
    const old = write(at(piSession), native);
    const dest = at(`logs/${piSession}`);
    fs.mkdirSync(at(".agent-team/cache"), { recursive: true });
    const history = new HistoryDb(at(".agent-team/cache/history.db"));
    const attempt = {
      inputId: "m1",
      generation: 1,
      beforeLeafId: "end",
      beforeEntryCount: 4,
      startedAt: 11,
      piSession: { file: old, id: "native-id" },
    };
    const message = {
      ...userMessage("m1", "pending message", 10),
      status: "dispatching" as const,
      dispatchAttempt: attempt,
    };
    try {
      history.save("ws", [message], "all");
    } finally {
      history.close();
    }
    check();
    migrate();
    using db = new DatabaseSync(at("cache/history.db"), { readOnly: true });
    const row = db.prepare("SELECT * FROM messages").get();
    const body = JSON.stringify({
      ...message,
      dispatchAttempt: { ...attempt, piSession: { ...attempt.piSession, file: dest } },
    });
    expect(row).toEqual({
      session: "ws",
      id: "m1",
      seq: 0,
      ts: 10,
      kind: "user",
      status: "dispatching",
      hash: createHash("sha1").update(body).digest("base64"),
      body,
    });
    missing(old);
    expectMigratedPiLog(dest, native);
  });

  it.each(["installed", "foreground"])(
    "archives releases but refuses unfinished %s transactions",
    (kind) => {
      const control = join(repo, ".yaat");
      if (kind === "foreground") base = control;
      const old = (name: string) => join(repo, ".agent-team/releases", name);
      const release = (name: string) => join(control, "releases", name);
      write(old("gen-old/tool"), "old executable", 0o755);
      write(old("jobs/job/controller.log"), "deploy diagnostics");
      write(old("jobs/job/unknown.log"), "preserve me");
      for (const name of ["current", "previous"]) fs.symlinkSync("gen-old", old(name));
      const lock = join(repo, ".agent-team/deploy.lock");
      const inode = fs.statSync(write(lock, "lock identity")).ino;
      const currentTransaction = release("transaction.json");
      for (const file of [old("transaction.json"), currentTransaction]) {
        write(file, "{}\n");
        refuse("Unfinished deployment transaction");
        fs.unlinkSync(file);
      }
      fs.rmdirSync(dirname(currentTransaction));
      fs.rmdirSync(control);
      const tracked = write(join(repo, "README.md"), "tracked content");
      const unknown = write(join(repo, "logs/operator.log"), "unrelated log");
      if (kind === "foreground") {
        refuse("Choose a dedicated instance directory", repo);
        const leftover = write(join(repo, ".agent-team/unknown"), "preserve me");
        refuse("Move unknown legacy entry");
        fs.renameSync(leftover, join(repo, "operator-archive"));
        write(join(repo, "config.toml"), "# Owner config\n");
        write(join(repo, "logs/server.out.log"), "foreground log");
      }
      check();
      missing(control);
      migrate();
      assertCurrentLayout(base, {
        cwd: repo,
        foregroundDefault: kind === "foreground",
        installedRepoDir: repo,
      });
      if (kind === "foreground") {
        expect(read(join(repo, "operator-archive"))).toBe("preserve me");
        expect(read(at("config.toml"))).toContain('model = "gemini-4-neon"');
        expect(read(at("logs/server.out.log"))).toBe("foreground log");
      }
      expect(read(tracked)).toBe("tracked content");
      expect(read(unknown)).toBe("unrelated log");
      expect(mode(repo)).toBe(0o755);
      expect(mode(control)).toBe(0o700);
      expect(fs.statSync(join(control, "deploy.lock")).ino).toBe(inode);
      for (const name of ["current", "previous"]) {
        missing(release(name));
        expect(fs.readlinkSync(release(`pre-layout-${name}`))).toBe("gen-old");
      }
      missing(old(""), release("jobs/job/controller.log"));
      expect(read(release("jobs/job/unknown.log"))).toBe("preserve me");
      expect(read(at("logs/deploy/job.log"))).toBe("deploy diagnostics");
      expect(mode(at("logs/deploy/job.log"))).toBe(0o600);
      expect(mode(release("gen-old/tool"))).toBe(0o755);
      expect(check()).toBe(unchanged);
    },
  );

  it("preserves live sockets and prunes stale sockets only on apply", async () => {
    const path = at("deploy-control/control.sock");
    fs.mkdirSync(dirname(path), { recursive: true });
    fs.mkdirSync(at(".agent-team/cache"), { recursive: true });
    const listener = createServer((client) => client.end()).listen(path);
    await once(listener, "listening");
    try {
      expect(check()).toContain(`remove old socket once offline ${path}`);
      refuse("Live deployment socket");
    } finally {
      await new Promise<void>((done) => listener.close(() => done()));
    }
    const bind =
      "require('node:net').createServer().listen(process.argv[1], () => process.exit(0))";
    node(["-e", bind, path]);
    expect(fs.lstatSync(path).isSocket()).toBe(true);
    expect(check()).toContain(`remove empty legacy directory ${dirname(path)}`);
    migrate();
    missing(dirname(path), at(".agent-team"), at("run/deploy.sock"));
  });

  it.each(["server.js", "ccpa-proxy.js"])(
    "refuses a live %s before a socket exists",
    async (name) => {
      const entry = write(
        join(repo, "dist", name),
        'console.log("ready"); setInterval(() => {}, 1000);',
      );
      const proxy = name === "ccpa-proxy.js";
      const child = spawn(process.execPath, [entry, ...(proxy ? ["--base-dir", base] : [])], {
        cwd: repo,
        env: { ...process.env, AGENT_TEAM_BASE_DIR: proxy ? repo : base },
        stdio: ["ignore", "pipe", "inherit"],
      });
      try {
        await once(child.stdout, "data");
        write(at("push-vapid.json"), "keep until stopped");
        expect(check()).toContain("state/push/vapid.json");
        refuse("may be using this layout");
        expect(migrate("--check", undefined, join(root, "unrelated"))).toBe(unchanged);
      } finally {
        const exited = once(child, "exit");
        child.kill();
        await exited;
      }
    },
  );
});
