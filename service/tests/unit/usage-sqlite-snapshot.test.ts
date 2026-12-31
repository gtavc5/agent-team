import fs, {
  existsSync,
  fstatSync,
  linkSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import type { UsageObservation } from "../../../shared/usage";
import { readLifecycle } from "../../src/session/lifecycle";
import { resolveInstanceDir, yaatLayout } from "../../src/storage/layout";
import {
  DISALLOW_SQLITE_SCRATCH,
  InvalidRegularFile,
  assertNoSymlinkPath,
  withReadOnlySqliteUnderRoot,
  withSqliteScratchDir,
} from "../../src/storage/regular";
import {
  insertObservation,
  readOnlyUsageSnapshot,
  withLedger,
  withReadOnlyUsageSnapshot,
} from "../../src/usage/ledger";
import { testDirectory } from "./helpers/temp-directory";

const SID = "sqlite-snap-session-1";
const ACP_SID = "22222222-2222-4222-8222-222222222222";
const EMPTY_PRICES = { schedules: [], receipts: [] };

const acpObs = (
  id: string,
  timestamp: number,
  input: number,
  cacheRead: number,
  output: number,
  extra: Partial<UsageObservation> = {},
): UsageObservation => ({
  source: "acp",
  sessionId: ACP_SID,
  unit: "inference",
  id,
  timestamp,
  input,
  cacheRead,
  cacheWrite: 0,
  output,
  model: "acp-m1",
  price: { kind: "unpriced", usd: null },
  ...extra,
});

function tryFileSymlink(target: string, linkPath: string): boolean {
  try {
    symlinkSync(target, linkPath);
    return true;
  } catch (error) {
    if (process.platform === "win32" && (error as NodeJS.ErrnoException)?.code === "EPERM") {
      return false;
    }
    throw error;
  }
}

function seedWal(base: string, rows: [string, string?][] = [["o1"]]) {
  withLedger(base, (db) => {
    db.exec("PRAGMA wal_autocheckpoint=0");
    for (const [id, pad] of rows)
      insertObservation(db, acpObs(id, 1, 1, 0, 1, pad ? { model: pad } : {}), EMPTY_PRICES);
  });
  const usageFile = yaatLayout(base).usageFile;
  const writer = new DatabaseSync(usageFile);
  writer.exec("PRAGMA wal_autocheckpoint=0");
  insertObservation(writer, acpObs("o-wal", 2, 1, 0, 1), EMPTY_PRICES);
  return { writer, usageFile, wal: `${usageFile}-wal` };
}

const countObs = (db: DatabaseSync): number => {
  const row: unknown = db.prepare("SELECT COUNT(*) AS n FROM observations").get();
  return typeof row === "object" && row !== null && "n" in row ? Number(row.n) : 0;
};

type UnknownFn = (...args: unknown[]) => unknown;
const callOrig = (orig: UnknownFn, args: readonly unknown[]): unknown => orig(...args);
const num = (v: unknown): number => (typeof v === "number" ? v : -1);
const inoOf = (fd: number): number | null => {
  try {
    return fstatSync(fd).ino;
  } catch {
    return null;
  }
};
const inoIs = (fd: number, ino: number) => inoOf(fd) === ino;
const errnoErr = (code: string, message: string): never => {
  const e = new Error(message) as NodeJS.ErrnoException;
  e.code = code;
  throw e;
};

function withFsFault<T>(
  method: "readSync" | "openSync" | "lstatSync" | "mkdtempSync",
  impl: (orig: UnknownFn, ...args: unknown[]) => unknown,
  fn: () => T,
): T {
  const target = fs as unknown as Record<string, UnknownFn>;
  const orig = target[method].bind(fs);
  const spyOn = vi.spyOn as unknown as (
    o: typeof fs,
    m: string,
  ) => { mockImplementation(f: UnknownFn): { mockRestore(): void } };
  const spy = spyOn(fs, method).mockImplementation((...a: unknown[]) => impl(orig, ...a));
  try {
    return fn();
  } finally {
    spy.mockRestore();
  }
}

describe("Storage boundaries, lifecycle recovery & read-only SQLite WAL snapshots", () => {
  it("raw dot segments rejected before normalization; in-root ..scratch allowed", () => {
    const base = testDirectory("storage-dot-");
    const scratch = join(base, "..scratch");
    mkdirSync(scratch);
    writeFileSync(join(scratch, "data.txt"), "ok");
    expect(assertNoSymlinkPath(join(scratch, "data.txt"), base)).toBe(
      fs.realpathSync.native(join(scratch, "data.txt")),
    );
    for (const badRoot of [`${base}/./`, `${base}/sub/..`]) {
      expect(() => resolveInstanceDir(badRoot)).toThrow(InvalidRegularFile);
      expect(() => yaatLayout(badRoot)).toThrow(InvalidRegularFile);
    }
  });

  it("lifecycle recovery: hardlinked and symlinked entries are skipped while valid records survive", () => {
    const base = testDirectory("lifecycle-rec-");
    const dir = yaatLayout(base).lifecycleRecoveryDir("ws-life");
    mkdirSync(dir, { recursive: true });
    const rec = (at: number, marker: string) => ({
      turnId: "t1",
      stepId: "s1",
      kind: "model",
      source: "pi",
      sessionId: SID,
      at,
      marker,
    });
    [rec(1000, "stepStart"), rec(1100, "firstDelta"), rec(1500, "stepEnd")].forEach((r, i) =>
      writeFileSync(join(dir, `r${i}.json`), JSON.stringify(r)),
    );
    const src = join(testDirectory("lifecycle-rec-out-"), "bad.json");
    writeFileSync(src, "{}");
    linkSync(src, join(dir, "00-hardlink.json"));
    tryFileSymlink(src, join(dir, "01-symlink.json"));
    tryFileSymlink(src, join(dir, "zz-symlink.json"));
    const records = readLifecycle(base, "ws-life");
    expect(records).toHaveLength(3);
    expect(records.map((r) => [r.marker, r.at])).toEqual([
      ["stepStart", 1000],
      ["firstDelta", 1100],
      ["stepEnd", 1500],
    ]);
  });

  it("read-only SQLite: idle immutable no sidecars; active WAL copied to external scratch; symlinked -wal rejected", () => {
    const base = testDirectory("sqlite-idle-");
    withLedger(base, (db) => insertObservation(db, acpObs("o1", 1, 1, 0, 1), EMPTY_PRICES));
    const usageFile = yaatLayout(base).usageFile;
    let during = true;
    const n = withReadOnlyUsageSnapshot(base, (db) => {
      during = existsSync(`${usageFile}-wal`) || existsSync(`${usageFile}-shm`);
      return countObs(db);
    });
    expect(n).toBe(1);
    expect(during).toBe(false);
    expect(existsSync(`${usageFile}-wal`)).toBe(false);

    const walBase = testDirectory("sqlite-wal-");
    const { writer, wal } = seedWal(walBase);
    try {
      insertObservation(writer, acpObs("o2", 3, 1, 0, 1), EMPTY_PRICES);
      expect(existsSync(wal)).toBe(true);
      const before = readdirSync(dirname(yaatLayout(walBase).usageFile)).sort();
      expect(withReadOnlyUsageSnapshot(walBase, (db) => countObs(db))).toBe(3);
      expect(readdirSync(dirname(yaatLayout(walBase).usageFile)).sort()).toEqual(before);
    } finally {
      writer.close();
    }

    rmSync(wal, { force: true });
    writeFileSync(join(walBase, "evil-wal"), "x");
    if (tryFileSymlink(join(walBase, "evil-wal"), wal)) {
      expect(withReadOnlyUsageSnapshot(walBase, () => 1)).toBeNull();
    }
  });

  it("maxSnapshotCopyBytes enforced before active WAL copy with zero leftover scratch", () => {
    const base = testDirectory("sqlite-limit-");
    const scratchRoot = testDirectory("sqlite-limit-scratch-");
    const { writer, usageFile, wal } = seedWal(base, [["o1", "a".repeat(2048)]]);
    try {
      insertObservation(
        writer,
        acpObs("o2", 3, 1, 0, 1, { model: "b".repeat(4096) }),
        EMPTY_PRICES,
      );
      expect(existsSync(wal)).toBe(true);
      const combined = statSync(usageFile).size + statSync(wal).size;
      const preDir = join(scratchRoot, "job-pre");
      expect(() =>
        withSqliteScratchDir(preDir, () =>
          withReadOnlySqliteUnderRoot(yaatLayout(base).root, usageFile, () => 1, {
            maxSnapshotCopyBytes: Math.max(1, combined - 1),
          }),
        ),
      ).toThrow(/copy size limit/i);
      expect(existsSync(preDir) ? readdirSync(preDir) : []).toEqual([]);
    } finally {
      writer.close();
    }
  });

  it("SQLite checkpoint between main and WAL copy retries to committed rows, never a torn snapshot", () => {
    const base = testDirectory("sqlite-ckpt-");
    const { writer, usageFile } = seedWal(base);
    try {
      insertObservation(writer, acpObs("o2", 3, 1, 0, 1), EMPTY_PRICES);
      const mainIno = statSync(usageFile).ino;
      let checkpointed = false;
      const impl = (orig: UnknownFn, ...a: unknown[]) => {
        const n = callOrig(orig, a);
        if (!checkpointed && inoIs(num(a[0]), mainIno) && typeof n === "number" && n > 0) {
          checkpointed = true;
          writer.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        }
        return n;
      };
      const count = withFsFault("readSync", impl, () =>
        withReadOnlySqliteUnderRoot(yaatLayout(base).root, usageFile, (db) => countObs(db)),
      );
      expect(checkpointed).toBe(true);
      expect(count).toBe(3);
    } finally {
      writer.close();
    }
  });

  it("DISALLOW_SQLITE_SCRATCH rejects active-WAL snapshot; distinguishes missing source from scratch ENOENT", () => {
    const missingBase = testDirectory("sqlite-missing-");
    expect(readOnlyUsageSnapshot(missingBase, () => 1)).toEqual({ status: "missing" });

    const base = testDirectory("sqlite-scratch-policy-");
    const { writer } = seedWal(base);
    try {
      let entered = false;
      expect(
        withSqliteScratchDir(DISALLOW_SQLITE_SCRATCH, () =>
          withReadOnlyUsageSnapshot(base, () => {
            entered = true;
            return 1;
          }),
        ),
      ).toBeNull();
      expect(entered).toBe(false);

      const impl = (orig: UnknownFn, ...args: unknown[]) =>
        String(args[0]).includes("yaat-sqlite-ro-")
          ? errnoErr("ENOENT", "Injected scratch ENOENT")
          : callOrig(orig, args);
      expect(withFsFault("mkdtempSync", impl, () => readOnlyUsageSnapshot(base, () => 1))).toEqual({
        status: "failed",
      });
    } finally {
      writer.close();
    }
  });
});
