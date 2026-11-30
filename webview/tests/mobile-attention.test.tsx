import { screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { initFrame } from "./fakeSocket";
import { resetProjectApp, setupProjectApp } from "./helpers/projectApp";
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

it("exposes the same zero-attention state in the empty workspace header", () => {
  mountStateApp(initFrame([]));
  expect(badge(menu(noAttention))).toBeNull();
});
