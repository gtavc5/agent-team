import { spawn, spawnSync } from "node:child_process";
import { runNode } from "./helpers/deploy-sandbox";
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
  legacyFiles,
  migrateArgs,
  migrator,
  modeOf,
  read,
  seedFile as write,
} from "./helpers/migrate-instance";
import { testDirectory } from "./helpers/temp-directory";
const unchanged = "No layout changes needed.\n";
const piSession = "pi-sessions/native.jsonl";
const missing = (...paths: string[]) =>
  expect(paths.filter((file) => fs.lstatSync(file, { throwIfNoEntry: false }))).toEqual([]);
function node(args: string[], status = 0) {
  const result = runNode(args);
  expect(result.status, result.error?.message ?? result.stderr).toBe(status);
  return result.stdout;
}

it("preserves direct migration CLI help and argument errors", () => {
  const typed = migrator.replace(/\.mjs$/, ".ts");
  expect(node([typed, "--help"])).toBe(node([migrator, "--help"]));
  for (const entry of [typed, migrator]) {
    const invalid = runNode([entry, "--check", "--apply"]);
    expect(invalid.status).toBe(1);
    expect(invalid.stderr).toContain("--check|--apply");
  }
});

it.skipIf(process.platform !== "win32")(
  "refuses apply while the Windows migration pipe is held",
  async () => {
    const root = fs.realpathSync.native(testDirectory("yl-"));
    const repo = join(root, "checkout");
    fs.mkdirSync(repo);
    const key = createHash("sha256").update(repo.toLowerCase()).digest("hex");
    const pipe = `\\\\.\\pipe\\yaat-layout-${key}`;
    const owner = createServer().listen({ path: pipe, exclusive: true });
    await once(owner, "listening");
    try {
      const base = join(root, "i");
      write(join(base, "push-vapid.json"), "legacy identity");
      const before = inventory(root, "preflight");
      const result = runNode(migrateArgs(base, repo));
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Layout migration already in progress");
      expect(inventory(root, "preflight")).toEqual(before);
    } finally {
      await new Promise<void>((done) => owner.close(() => done()));
    }
  },
);

describe.skipIf(process.platform === "win32")("migrate-layout.mjs", { timeout: 20_000 }, () => {
  let root: string, repo: string, base: string;
  beforeEach(() => {
    root = fs.realpathSync(testDirectory("yl-"));
    repo = join(root, "checkout");
    base = join(root, "i");
    fs.mkdirSync(repo);
  });
  const at = (name: string) => join(base, name);
  function migrate(action = "--apply", error?: string, dest = base, livePid?: number) {
    const snapshot = () => inventory(root, "preflight");
    const before = action === "--check" || error ? snapshot() : undefined;
    const result = runNode(migrateArgs(dest, repo, action, livePid));
    expect(result.status, result.stderr).toBe(error ? 1 : 0);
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
    expect(check()).toContain(`checkpoint ${at(databases[0][0])}`);
    migrate();
    for (const [old, dest] of databases) {
      missing(at(old), at(`${old}-wal`), at(`${old}-shm`));
      expect(modeOf(at(dest))).toBe(0o600);
      using db = new DatabaseSync(at(dest), { readOnly: true });
      expect(db.prepare("SELECT * FROM rows").all()).toEqual([{ value: dest }]);
    }
  });

  it("preserves Push identity, external Pi links, executability and logs", () => {
    const inodes = legacyFiles.map(([old, , data]) => fs.statSync(write(at(old), data)).ino);
    const host = write(join(root, "host.json"), '{"host":"external"}');
    const unknown = write(at("logs/operator.log"), "unknown log");
    write(at("pi-agent-home/tool"), "#!/bin/sh\nprintf ready\n", 0o755);
    fs.symlinkSync(host, at("pi-agent-home/auth.json"));
    fs.chmodSync(base, 0o755);
    check();
    migrate();
    missing(at(".agent-team"));
    for (const [i, [old, dest, data]] of legacyFiles.entries()) {
      if (old !== dest) missing(at(old));
      expect(fs.readFileSync(at(dest))).toEqual(Buffer.from(data));
      expect(fs.statSync(at(dest))).toMatchObject({ ino: inodes[i], uid: process.getuid?.() });
      expect(modeOf(at(dest))).toBe(0o600);
    }
    for (const dir of [base, at("state"), at("state/push")]) expect(modeOf(dir)).toBe(0o700);
    expect([modeOf(unknown), read(unknown)]).toEqual([0o644, "unknown log"]);
    expect(fs.readlinkSync(at("state/pi-home/auth.json"))).toBe(host);
    expect([read(host), modeOf(host)]).toEqual(['{"host":"external"}', 0o644]);
    const tool = at("state/pi-home/tool");
    expect(modeOf(tool)).toBe(0o700);
    expect(spawnSync(tool, { encoding: "utf8" })).toMatchObject({ status: 0, stdout: "ready" });
  });

  it("merges pins and local pricing without exposing secrets or overwriting explicit TOML", () => {
    const config =
      '# Owner notes\n[auth]\nsession_secret = "keep-secret"\n[runtime] # pins\nnode = "/opt/node"\n';
    const runtime = { node: "/opt/node", npm: "/opt/npm", pi: "/opt/pi" };
    const pins = `${Object.values(runtime).join("\n")}\n`;
    const rates = { input: 1, cacheRead: 0, cacheWrite: 0, output: 2 };
    const schedule = { channel: "local", effective: "2026-01-15", ...rates };
    const local = JSON.stringify({ schedules: [schedule] });
    const cfg = write(at("config.toml"), config);
    const pinFile = write(at(".yaat-runtime-paths"), pins.replace("/opt/node", "/bad/node"));
    refuse("Conflicting config.toml runtime.node");
    const seed = () => {
      write(pinFile, pins);
      write(at("usage-pricing.json"), local);
    };
    seed();
    expect(check()).not.toMatch(/keep-secret|\/opt\/pi/);
    migrate();
    const merged = read(cfg);
    expect(merged.split("\n")).toEqual(expect.arrayContaining(config.trimEnd().split("\n")));
    const pricing = (parse(merged).usage as { pricing: { schedules: unknown[] } }).pricing;
    expect(pricing.schedules).toContainEqual(schedule);
    expect(parse(merged).runtime).toEqual(runtime);
    expect(modeOf(cfg)).toBe(0o600);
    seed();
    migrate();
    expect(read(cfg)).toBe(merged);
    expect(check()).toBe(unchanged);
    const explicit = `${config}\n[usage.pricing]\nschedules = []\n`;
    write(cfg, explicit);
    const price = write(at("usage-pricing.json"), local);
    refuse("Conflicting config.toml usage.pricing");
    write(price, '{"schedules":[]}');
    migrate();
    expect(read(cfg)).toBe(explicit);
    missing(pinFile, price);
  });

  it("updates Pi anchors and dispatch proof on a partially migrated layout", () => {
    const old = at(piSession);
    const native = '{"type":"session","id":"native-id"}\n';
    const dest = at(`logs/${piSession}`);
    const metadata = (sessionFile: string) => ({
      id: "ws",
      agents: [
        {
          session: {
            sessionFile,
            persistedSessionAnchor: { sessionFile, leafId: "end", entryCount: 4 },
          },
        },
        { session: { sessionFile: "/external/pi.jsonl" } },
      ],
    });
    write(at(".agent-team/cache/workspaces/ws.json"), JSON.stringify(metadata(old)));
    refuse("Cannot verify migrated Pi session");
    write(dest, native);
    const attempt = {
      inputId: "m1",
      generation: 1,
      beforeLeafId: "end",
      beforeEntryCount: 4,
      startedAt: 11,
      piSession: { file: old, id: "native-id" },
    };
    const message = {
      ...userMessage("m1", "pending", 10),
      status: "dispatching" as const,
      dispatchAttempt: attempt,
    };
    const history = new HistoryDb(at(".agent-team/cache/history.db"));
    try {
      history.save("ws", [message], "all");
    } finally {
      history.close();
    }
    check();
    migrate();
    expect(JSON.parse(read(at("cache/workspaces/ws.json")))).toEqual(metadata(dest));
    expect([read(dest), modeOf(dirname(dest))]).toEqual([native, 0o700]);
    const dispatchAttempt = { ...attempt, piSession: { ...attempt.piSession, file: dest } };
    const body = JSON.stringify({ ...message, dispatchAttempt });
    using db = new DatabaseSync(at("cache/history.db"), { readOnly: true });
    expect(db.prepare("SELECT * FROM messages").get()).toEqual({
      session: "ws",
      id: "m1",
      seq: 0,
      ts: 10,
      kind: "user",
      status: "dispatching",
      hash: createHash("sha1").update(body).digest("base64"),
      body,
    });
    expect(check()).toBe(unchanged);
  });

  it("rewrites Pi references under the supplied instance spelling but leaves external aliases alone", () => {
    const alias = join(root, "parent-alias");
    fs.symlinkSync(root, alias);
    const instance = join(alias, "i");
    const foreign = join(root, "external.jsonl");
    fs.symlinkSync(write(at(piSession), "session\n"), foreign);
    const agents = (sessionFile: string) =>
      [sessionFile, foreign].map((s) => ({ session: { sessionFile: s } }));
    write(
      at(".agent-team/cache/workspaces/ws.json"),
      JSON.stringify({ agents: agents(join(instance, piSession)) }),
    );
    migrate("--apply", undefined, instance);
    expect(JSON.parse(read(at("cache/workspaces/ws.json")))).toEqual({
      agents: agents(at(`logs/${piSession}`)),
    });
  });

  it.each(["base", "repo"])(
    "rewrites foreground Pi paths when only the %s argument uses an alias",
    (arg) => {
      const alias = join(root, "checkout-alias");
      fs.symlinkSync(repo, alias);
      const canonicalBase = join(repo, ".yaat");
      const source = arg === "base" ? repo : canonicalBase;
      const saved = join(arg === "base" ? alias : join(alias, ".yaat"), piSession);
      write(join(source, piSession), "native");
      const metadata = (sessionFile: string) => ({ agents: [{ session: { sessionFile } }] });
      write(join(source, ".agent-team/cache/workspaces/ws.json"), JSON.stringify(metadata(saved)));
      if (arg === "repo") repo = alias;
      migrate("--apply", undefined, arg === "base" ? join(alias, ".yaat") : canonicalBase);
      expect(JSON.parse(read(join(canonicalBase, "cache/workspaces/ws.json")))).toEqual(
        metadata(join(canonicalBase, "logs", piSession)),
      );
    },
  );

  it.each(["installed", "foreground"])("archives %s releases after conflict checks", (kind) => {
    const control = join(repo, ".yaat");
    const old = (name: string) => join(repo, ".agent-team/releases", name);
    const release = (name: string) => join(control, "releases", name);
    const foreground = kind === "foreground";
    if (foreground) base = control;
    write(old("gen-old/tool"), "executable", 0o755);
    write(old("jobs/job/controller.log"), "deploy diagnostics");
    write(old("jobs/job/unknown.log"), "preserve me");
    for (const name of ["current", "previous"]) fs.symlinkSync("gen-old", old(name));
    const inode = fs.statSync(write(join(repo, ".agent-team/deploy.lock"), "lock identity")).ino;
    for (const file of [old("transaction.json"), release("transaction.json")]) {
      write(file, "{}\n");
      refuse("Unfinished deployment transaction");
      fs.unlinkSync(file);
    }
    fs.rmdirSync(release(""));
    fs.rmdirSync(control);
    const keep = write(join(repo, "logs/operator.log"), "unrelated log");
    if (foreground) {
      refuse("Choose a dedicated instance directory", repo);
      const leftover = write(join(repo, ".agent-team/unknown"), "preserve me");
      refuse("Move unknown legacy entry");
      fs.renameSync(leftover, join(repo, "operator-archive"));
      write(join(repo, "config.toml"), "# Owner config\n");
      write(join(repo, "logs/server.out.log"), "foreground log");
    }
    check();
    migrate();
    assertCurrentLayout(base, {
      cwd: repo,
      foregroundDefault: foreground,
      installedRepoDir: repo,
    });
    if (foreground) {
      expect(read(at("config.toml"))).toContain("# Owner config");
      expect(read(at("logs/server.out.log"))).toBe("foreground log");
    }
    expect(read(keep)).toBe("unrelated log");
    expect(modeOf(control)).toBe(0o700);
    expect(modeOf(release("gen-old/tool"))).toBe(0o755);
    expect(fs.statSync(join(control, "deploy.lock")).ino).toBe(inode);
    for (const name of ["current", "previous"])
      expect(fs.readlinkSync(release(`pre-layout-${name}`))).toBe("gen-old");
    missing(old(""), release("current"), release("previous"), release("jobs/job/controller.log"));
    expect(read(release("jobs/job/unknown.log"))).toBe("preserve me");
    expect(read(at("logs/deploy/job.log"))).toBe("deploy diagnostics");
    expect(modeOf(at("logs/deploy/job.log"))).toBe(0o600);
    expect(check()).toBe(unchanged);
  });

  it.each([".", ".agent-team/deploy.lock", ".yaat/deploy.lock"])(
    "refuses apply on a held Unix lock: %s",
    (path) => {
      if (path !== ".") write(join(repo, path), "lock inode");
      write(at("push-vapid.json"), "legacy identity");
      const lock =
        process.platform === "darwin"
          ? `/usr/bin/perl -MFcntl=:flock -e 'open(my $fd, "<&=9") or die $!; flock($fd, LOCK_EX | LOCK_NB) or exit 1'`
          : "flock -n 9";
      const before = inventory(root, "preflight");
      const result = spawnSync(
        "/bin/bash",
        [
          "-c",
          `exec 9<"$1"; shift; ${lock} || exit 9; "$@"; exit $?`,
          "bash",
          join(repo, path),
          process.execPath,
          ...migrateArgs(base, repo),
        ],
        { encoding: "utf8", timeout: 12_000 },
      );
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain("Layout migration or deployment already in progress");
      expect(inventory(root, "preflight")).toEqual(before);
      expect(check()).toContain("state/push/vapid.json");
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
    check();
    migrate();
    missing(dirname(path), at(".agent-team"), at("run/deploy.sock"));
  });

  it.each(["server.js", "ccpa-proxy.js"])("rejects live %s", async (name) => {
    const entry = write(
      join(repo, `dist/${name}`),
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
      migrate("--apply", `YAAT process ${child.pid} may be using this layout`, base, child.pid);
      expect(migrate("--check", undefined, join(root, "unrelated"))).toBe(unchanged);
    } finally {
      const exited = once(child, "exit");
      child.kill();
      await exited;
    }
  });
  it.each(["__worker", "__launchd-worker", "--base-dir ignored deploy --offline"])(
    "rejects a live typed deployment process: %s",
    async (args) => {
      const entry = write(
        join(repo, "scripts/ops/yaat-service.ts"),
        'console.log("ready"); setInterval(() => {}, 1000);',
      );
      const child = spawn(process.execPath, [entry, ...args.split(" ")], {
        cwd: repo,
        env: { ...process.env, AGENT_TEAM_BASE_DIR: join(root, "different") },
        stdio: ["ignore", "pipe", "inherit"],
      });
      try {
        await once(child.stdout, "data");
        write(at("push-vapid.json"), "keep until stopped");
        migrate("--apply", `YAAT process ${child.pid} may be using this layout`, base, child.pid);
      } finally {
        const exited = once(child, "exit");
        child.kill();
        await exited;
      }
    },
  );
});
