import { afterEach, it, expect } from "vitest";
import { page } from "vitest/browser";
import "../../src/styles.css";
import { initFrame } from "../fakeSocket";
import { button, cleanupSocketApp, mountSocketApp, socketReceiver } from "../helpers/appBrowserKit";
import { themedViewport } from "../helpers/browser";
import { workspace, project, agent } from "../helpers/fixtures";

afterEach(cleanupSocketApp);

it("keeps Lead review out of Needs you and shows independent review requests across reconnect", async () => {
  await themedViewport(1280, 800, "light");
  const lead = workspace("lead", {
    projectLink: { projectId: "p", role: "lead" },
    agents: [agent("l")],
  });
  const worker = workspace("Parser", {
    projectLink: { projectId: "p", role: "worker" },
    agents: [agent("w")],
  });
  const pending = { ...worker, pendingLeadReview: true };
  const both = { ...pending, needsReview: true, awaitsUser: true };
  const boot = (w: typeof worker) =>
    mountSocketApp(lead.id, initFrame([lead, w], { projects: [project("p")] }));
  const { sock } = boot(worker);
  const { receive } = socketReceiver(sock);
  receive({ type: "workspace_updated", workspace: pending });
  await expect.element(page.getByText("Lead review", { exact: true })).toBeVisible();
  expect(button("Needs you").query()).toBeNull();
  receive({ type: "workspace_updated", workspace: both });
  const check = async () => {
    await button("Needs you").click();
    await expect.element(page.getByRole("img", { name: "Waiting for your review" })).toBeVisible();
    await button("Needs you").click();
    await page.getByRole("button", { name: /Sessions, files, code/ }).click();
    const option = page.getByRole("option", { name: /Parser/ });
    await expect.element(option.getByText("Lead review")).toBeVisible();
    await expect
      .element(option.getByRole("img", { name: "Waiting for your review" }))
      .toBeVisible();
  };
  await check();
  cleanupSocketApp();
  boot(both);
  await check();
});
