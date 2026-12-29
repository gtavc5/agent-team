import { expect, it, onTestFinished } from "vitest";
import { DeployControl } from "../../src/server/deploy-control";
import { RunGate } from "../../src/storage/run-gate";
import { deferred } from "./helpers/async";
import { testDirectory } from "./helpers/temp-directory";

it("keeps admission sealed until retirement unwinds and rejects cutover after shutdown", async () => {
  const baseDir = testDirectory("yaat-dc-");
  const gate = new RunGate();
  const retirement = deferred();
  const control = new DeployControl(
    { baseDir, port: 19738, label: "test", releaseId: "gen-one", installedRepoDir: baseDir },
    () => ({ workspaces: 0 }),
    () => retirement.promise,
    () => {},
    undefined,
    undefined,
    undefined,
    undefined,
    gate,
  );
  onTestFinished(() => control.close());
  const seal = { ...control.status(), cmd: "seal", deployId: "job" };
  const attempt = control.request(seal);
  expect(gate.allowed).toBe(false);
  control.observe(true);
  expect(gate.isSealed).toBe(true);
  retirement.resolve();
  expect(await attempt).toMatchObject({ sealed: false, commitReady: false });
  expect(gate.allowed).toBe(true);

  gate.close();
  expect(await control.request(seal)).toMatchObject({ sealed: false });
  expect(gate.allowed).toBe(false);
});
