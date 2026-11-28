import { screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { initFrame } from "./fakeSocket";
import { mobileAttention } from "./helpers/fixtures";
import { bootProjectApp, resetProjectApp, setupProjectApp } from "./helpers/projectApp";
import { mountStateApp } from "./helpers/stateTestKit";

beforeEach(() => {
  setupProjectApp();
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
});
afterEach(resetProjectApp);

const menu = (status: string) =>
  screen.getByRole("button", { name: `Open workspace menu: ${status}` });
const badge = (button: HTMLElement) => button.querySelector(".attention-badge");
const noAttention = "no background sessions need attention";

it("updates the accessible mobile badge on seen and dialog resolution frames", () => {
  const { workspaces, active, waiting, unread, projects } = mobileAttention(Date.now());
  const { recv } = bootProjectApp(workspaces, projects, active.id);
  expect(badge(menu("2 background sessions need attention, 1 your turn"))?.textContent).toBe("2");
  recv({ type: "workspace_seen", workspaceId: unread.id });
  expect(badge(menu("1 background session needs attention, 1 your turn"))?.textContent).toBe("1");
  recv({ type: "workspace_updated", workspace: { ...waiting, awaitsUser: false } });
  expect(badge(menu(noAttention))).toBeNull();
});

it("exposes the same zero-attention state in the empty workspace header", () => {
  mountStateApp(initFrame([]));
  expect(badge(menu(noAttention))).toBeNull();
});
