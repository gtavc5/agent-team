import { act, fireEvent, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { QuotaRow } from "../../shared/quota";
import { quotaRowLabels } from "../src/sidebar/quota";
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
});

it("refreshes quota independently by provider and replaces the snapshot after reconnect", () => {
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
  const refreshes = () => sock.frames().filter((f) => f.type === "refresh_quota");
  fireEvent.click(view.getByRole("button", { name: /Agy: Gemini/ }));
  expect(view.getByText(/34% used/)).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: /Codex/ }));
  expect(view.getByText("unavailable: usage unavailable")).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Refresh" }));
  expect(refreshes()).toEqual([
    { type: "refresh_quota", force: false },
    { type: "refresh_quota", force: false, providers: ["antigravity-acp"] },
    { type: "refresh_quota", force: false, providers: ["native-codex"] },
    { type: "refresh_quota", force: true },
  ]);
  receive(sock, { type: "quota_snapshot", quota: { rows, refreshing: true } });
  expect(view.getByRole("button", { name: "Refreshing…" }).hasAttribute("disabled")).toBe(true);
  act(() => {
    sock.drop();
    window.dispatchEvent(new Event("online"));
  });
  const next = latestSocket();
  expect(next).not.toBe(sock);
  const quota = geminiPoolQuota(Date.now(), "google-ai-ultra");
  act(() => openSocket(next, initFrame([], { quota })));
  expect(next.frames()).toContainEqual({ type: "refresh_quota", force: false });
  expect(view.queryByRole("button", { name: /Codex/ })).toBeNull();
  const ultra = view.getByRole("button", { name: /^Ultra\b/ });
  expect(ultra.getAttribute("aria-current")).toBe("true");
  expect(within(ultra).getByText("Ready")).toBeTruthy();
  expect(within(ultra).queryByText(/%/)).toBeNull();
  fireEvent.click(ultra);
  expect(view.getByText("No usage percentages reported.")).toBeTruthy();
  receive(next, {
    type: "quota_snapshot",
    quota: geminiPoolQuota(Date.now(), "antigravity-acp", false),
  });
  expect(view.getByRole("button", { name: /Agy: Gemini/ }).getAttribute("aria-current")).toBe(
    "true",
  );
  expect(ultra.hasAttribute("aria-current")).toBe(false);
  expect(within(ultra).getByText("Not available")).toBeTruthy();
  expect(within(ultra).queryByRole("img")).toBeNull();
});
