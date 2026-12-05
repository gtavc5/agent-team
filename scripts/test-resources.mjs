import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir, totalmem, userInfo } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

import { isCI } from "./test-reporter.mjs";

export function workerSlots() {
  const cap = Number(process.env.YAAT_TEST_MAX_WORKERS ?? Infinity);
  if (!(cap === Infinity || (Number.isSafeInteger(cap) && cap >= 1)))
    throw new Error("YAAT_TEST_MAX_WORKERS must be a positive integer");
  // Leave room for the OS, Vite and the two Vitest coordinators.
  return Math.max(
    1,
    Math.min(availableParallelism(), Math.floor((totalmem() / 2 ** 30 - 2) / 2), cap),
  );
}

// Each browser worker starts Chromium's renderer and utility processes in addition to Vitest.
export function browserWorkers() {
  return Math.max(1, Math.min(4, Math.floor(workerSlots() / 4)));
}

export async function runCiTestPhases(
  { chromiumReady, units, tooling, offlineMigration, browser, journeys },
  hosted = isCI(process.env),
) {
  // Preserve local sequencing. On hosted runners install can overlap units,
  // but Chromium's renderer and utility processes need their own phase.
  const preparation = hosted
    ? (await Promise.all([units(), chromiumReady, tooling()])).find(Boolean)
    : (await chromiumReady) || (await units()) || (await tooling());
  return preparation || (await offlineMigration()) || (await browser()) || (await journeys());
}

export async function withTestLock(tier, run) {
  if (
    isCI(process.env) ||
    process.env.YAAT_TEST_LOCK === "0" ||
    !["slow", "ci", "browser", "e2e"].includes(tier)
  )
    return run();
  const user = userInfo();
  const dir = join(
    tmpdir(),
    "yaat-tests-" + (user.uid >= 0 ? user.uid : encodeURIComponent(user.username)),
  );
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const directory = lstatSync(dir);
  if (
    !directory.isDirectory() ||
    (user.uid >= 0 && (directory.uid !== user.uid || directory.mode & 0o077))
  )
    throw new Error(`Test lock directory must be private to the current user: ${dir}`);
  // SQLite owns the OS lock. A killed process cannot strand it or unlink a successor's lock.
  const db = new DatabaseSync(join(dir, "lock.sqlite"));
  const ownerFile = join(dir, "owner");
  const owner = JSON.stringify({ pid: process.pid, tier, cwd: process.cwd() });
  let waiting = false;
  try {
    const acquire = async (database, statement) => {
      for (;;) {
        try {
          database.exec(statement);
          break;
        } catch (error) {
          if (error.errcode !== 5) throw error;
          if (!waiting) {
            let holder = "another runner";
            try {
              holder = readFileSync(ownerFile, "utf8");
            } catch (error) {
              if (error.code !== "ENOENT") throw error;
            }
            console.error(`[test lock] waiting for ${holder}`);
            waiting = true;
          }
          await delay(250);
        }
      }
    };
    await acquire(db, "BEGIN IMMEDIATE");
    const path = join(dir, "jobs.sqlite");
    const jobs = new DatabaseSync(path);
    const token = randomUUID();
    try {
      await acquire(jobs, "BEGIN EXCLUSIVE");
      jobs.exec("CREATE TABLE IF NOT EXISTS owner(token TEXT); DELETE FROM owner");
      jobs.prepare("INSERT INTO owner(token) VALUES (?)").run(token);
      jobs.exec("COMMIT");
    } finally {
      jobs.close();
    }
    process.env.YAAT_TEST_JOB_LEASE = JSON.stringify({ path, token });
    writeFileSync(ownerFile, owner, { mode: 0o600 });
    console.error(`[test lock] acquired by ${owner}`);
    return await run();
  } finally {
    delete process.env.YAAT_TEST_JOB_LEASE;
    db.close();
  }
}

export function jobPreload() {
  return process.env.YAAT_TEST_JOB_LEASE
    ? ["--import", new URL("./test-job-lease.mjs", import.meta.url).href]
    : [];
}
