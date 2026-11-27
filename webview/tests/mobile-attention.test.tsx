import { fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MobileMenuButton } from "../src/sidebar/MobileMenuButton";
import { initFrame } from "./fakeSocket";
import { mobileAttention } from "./helpers/fixtures";
import { bootProjectApp, resetProjectApp, setupProjectApp } from "./helpers/projectApp";
import { mountStateApp } from "./helpers/stateTestKit";

beforeEach(() => {
  setupProjectApp();
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
});
afterEach(resetProjectApp);

describe("MobileMenuButton", () => {
  it("renders a quiet session count, amber your-turn state, and an accessible status", () => {
    const onClick = vi.fn();
    const { rerender } = render(
      <MobileMenuButton
        attention={{ count: 2, unread: 2, yourTurn: 0, failed: 0 }}
        onClick={onClick}
      />,
    );
    const button = () => document.querySelector<HTMLButtonElement>(".mobile-menu-btn")!;
    const badge = () => button().querySelector(".attention-badge");
    expect(button().getAttribute("aria-label")).toBe(
      "Open workspace menu: 2 background sessions need attention",
    );
    expect(badge()!.textContent).toBe("2");
    expect(badge()!.classList).not.toContain("attention-badge-your-turn");

    rerender(
      <MobileMenuButton
        attention={{ count: 2, unread: 1, yourTurn: 1, failed: 0 }}
        onClick={onClick}
      />,
    );
    expect(button().getAttribute("aria-label")).toBe(
      "Open workspace menu: 2 background sessions need attention, 1 your turn",
    );
    expect(badge()!.classList).toContain("attention-badge-your-turn");
    fireEvent.click(button());
    expect(onClick).toHaveBeenCalledTimes(1);

    rerender(
      <MobileMenuButton
        attention={{ count: 0, unread: 0, yourTurn: 0, failed: 0 }}
        onClick={onClick}
      />,
    );
    expect(badge()).toBeNull();
    expect(button().getAttribute("aria-label")).toBe(
      "Open workspace menu: no background sessions need attention",
    );
  });
});

describe("App mobile attention badge", () => {
  it("counts background sessions rather than unread messages and follows state updates", () => {
    const { workspaces, active, waiting, unread, projects } = mobileAttention(Date.now());
    const { recv } = bootProjectApp(workspaces, projects, active.id);
    const button = () =>
      document.querySelector<HTMLButtonElement>(".panel-header .mobile-menu-btn")!;
    const badge = () => button().querySelector(".attention-badge");
    expect(badge()!.textContent).toBe("2");
    expect(badge()!.classList).toContain("attention-badge-your-turn");
    expect(button().getAttribute("aria-label")).toContain(
      "2 background sessions need attention, 1 your turn",
    );

    recv({ type: "workspace_seen", workspaceId: unread.id });
    expect(badge()!.textContent).toBe("1");
    expect(badge()!.classList).toContain("attention-badge-your-turn");

    recv({ type: "workspace_updated", workspace: { ...waiting, awaitsUser: false } });
    expect(badge()).toBeNull();
    expect(button().getAttribute("aria-label")).toBe(
      "Open workspace menu: no background sessions need attention",
    );
  });

  it("gives the empty-state menu the same accessible status and hides a zero badge", () => {
    mountStateApp(initFrame([]));
    const button = document.querySelector<HTMLButtonElement>(".empty-header .mobile-menu-btn")!;
    expect(button.getAttribute("aria-label")).toBe(
      "Open workspace menu: no background sessions need attention",
    );
    expect(button.querySelector(".attention-badge")).toBeNull();
  });
});
