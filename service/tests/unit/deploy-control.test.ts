import { expect, it, onTestFinished } from "vitest";
import { DeployControl } from "../../src/server/deploy-control";
import { testDirectory } from "./helpers/temp-directory";

it("requires the current boot and lease owner for minimal seal and unseal requests", async () => {
  const baseDir = testDirectory("yaat-dc-");
  const control = new DeployControl(
    { baseDir, port: 19738, label: "test", releaseId: "gen-one", installedRepoDir: baseDir },
    () => ({}),
    async () => {},
    () => {},
  );
  onTestFinished(() => control.close());
  const { bootId } = control.status();
  const seal = { cmd: "seal", bootId, deployId: "job" };
  const unseal = { cmd: "unseal", bootId, deployId: "job" };

  await expect(control.request({ ...seal, bootId: "stale" })).rejects.toThrow(
    "Target identity mismatch",
  );
  await expect(control.request({ cmd: "seal", bootId })).rejects.toThrow("Invalid deploy ID");
  expect(await control.request(seal)).toMatchObject({
    sealed: true,
    deployId: "job",
    commitReady: true,
  });
  await expect(control.request({ ...unseal, bootId: "stale" })).rejects.toThrow(
    "Target identity mismatch",
  );
  await expect(control.request({ ...unseal, deployId: "other-job" })).rejects.toThrow(
    "Seal owner mismatch",
  );
  expect(control.sealed).toBe(true);
  expect(await control.request(unseal)).toMatchObject({ sealed: false, commitReady: false });
});
