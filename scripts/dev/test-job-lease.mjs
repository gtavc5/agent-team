// Preloaded in the runner's direct child. Keep a read transaction while its job runs,
// even if the coordinating runner dies. A new runner must drain these readers first.
import { DatabaseSync } from "node:sqlite";
const config = process.env.YAAT_TEST_JOB_LEASE;
if (config) {
  const { path, token } = JSON.parse(config);
  const db = new DatabaseSync(path, { readOnly: true });
  db.exec("BEGIN");
  if (db.prepare("SELECT token FROM owner").get()?.token !== token)
    throw new Error("The previous test runner exited before this job started");
  process.once("exit", () => db.close());
}
