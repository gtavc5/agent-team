import { act, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { QuotaRow } from "../../shared/quota";
import {
  quotaRowLabels,
  remaining,
  resetCountdown,
  resetLabel,
  windowLabel,
} from "../src/sidebar/quota";
import { initFrame } from "./fakeSocket";
import { geminiPoolQuota } from "./helpers/fixtures";
import { stubAppSocket } from "./helpers/projectApp";
import { latestSocket, mountStateApp, openSocket, receive } from "./helpers/stateTestKit";

afterEach(() => vi.unstubAllGlobals());

it("keeps distinct Claude quota groups readable in the sidebar", () => {
  const rows: QuotaRow[] = ["Claude and GPT models", "Claude"].map((name) => ({
    provider: "antigravity-acp",
    name,
    availability: "available",
    observedAt: Date.now(),
    windows: [{ label: "5h", usedPct: 40 }],
  }));
  expect(quotaRowLabels(rows)).toEqual(["Agy: Claude and GPT models", "Agy: Claude"]);
  const colliding: QuotaRow[] = [
    {
      provider: "native-codex",
      name: "Codex",
      availability: "available",
      observedAt: Date.now(),
      windows: [],
    },
    {
      provider: "openai-codex",
      name: "Codex",
      availability: "available",
      observedAt: Date.now(),
      windows: [],
    },
  ];
  expect(quotaRowLabels(colliding)).toEqual(["Codex (native)", "Codex (𝝿)"]);
});

it("replaces the snapshot after reconnect", () => {
  stubAppSocket();
  const rows: QuotaRow[] = [
    {
      provider: "antigravity-acp",
      name: "Gemini",
      observedAt: Date.now(),
      windows: [{ label: "weekly", usedPct: 34 }],
      availability: "available",
    },
    {
      provider: "native-codex",
      name: "",
      observedAt: 0,
      windows: [],
      availability: "unavailable",
      reason: "usage unavailable",
    },
  ];
  const snapshot = (rows: QuotaRow[]) => initFrame([], { quota: { refreshing: false, rows } });
  const { view, sock } = mountStateApp(snapshot(rows));
  expect(view.getByText("66%")).toBeTruthy();
  expect(view.getByText("usage unavailable")).toBeTruthy();
  expect(sock.frames()).toContainEqual({ type: "refresh_quota", force: false });
  act(() => {
    sock.drop();
    window.dispatchEvent(new Event("online"));
  });
  const next = latestSocket();
  expect(next).not.toBe(sock);
  const quota = geminiPoolQuota(Date.now(), "google-ai-ultra");
  act(() => openSocket(next, initFrame([], { quota })));
  expect(next.frames()).toContainEqual({ type: "refresh_quota", force: false });
  const bar = within(view.getByRole("button", { name: "Quota" }));
  expect(bar.queryByAltText("Codex")).toBeNull();
  const ultra = bar.getByAltText("Google AI Ultra").closest<HTMLElement>("[title]")!;
  expect(ultra.getAttribute("aria-current")).toBe("true");
  expect(within(ultra).getByLabelText("Ready")).toBeTruthy();
  expect(within(ultra).queryByText(/%/)).toBeNull();
  expect(view.getByText("Ready")).toBeTruthy();
  receive(next, {
    type: "quota_snapshot",
    quota: geminiPoolQuota(Date.now(), "antigravity-acp", false),
  });
  expect(
    bar.getByAltText("Agy: Gemini").closest("[aria-current]")?.getAttribute("aria-current"),
  ).toBe("true");
  expect(ultra.hasAttribute("aria-current")).toBe(false);
  expect(within(ultra).getByLabelText("Not available")).toBeTruthy();
});

it("keeps fractional capacity distinct from exhaustion and reports expired resets", () => {
  expect(remaining(74).tone).toBe("healthy");
  expect(remaining(75).tone).toBe("warning");
  expect(remaining(90).tone).toBe("critical");
  expect(remaining(99.7).text).toBe("<1");
  expect(remaining(100).text).toBe("0");
  const at = new Date(2026, 11, 27, 23, 45).getTime();
  expect(resetLabel(windowLabel("weekly"), at, at - 3600000)).toBe("12/27 23:45");
  expect(resetLabel(windowLabel("5h"), at, at - 3600000)).toBe("1h");
  expect(resetCountdown(60001, 0)).toBe("2m");
  expect(resetCountdown(60001, 60000)).toBe("1m");
  expect(resetCountdown(60001, 120000)).toBe("Awaiting refresh");
});
