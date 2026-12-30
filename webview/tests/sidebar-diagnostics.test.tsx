import type { BrowserBridgeStatus } from "../../shared/browser-bridge";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { Sidebar } from "../src/sidebar/Sidebar";
import { flushEffects } from "./helpers/appTestKit";
import { deferred } from "./helpers/deferred";
import { project, workspace } from "./helpers/fixtures";
import { healthResponse, sidebarProps, stubHealth } from "./helpers/sidebar";

const button = (name: string) => screen.getByRole("button", { name });
const click = (name: string) => fireEvent.click(button(name));
const status = (name = "Notifications") =>
  document.getElementById(button(name).getAttribute("aria-describedby")!)?.textContent;
const sendTest = "Send test push";
const snapshot = "Capture debug snapshot";
const debug = "Debug tools";
const bell = () => button("Notifications");
const mountSidebar = (props?: Parameters<typeof sidebarProps>[0]) =>
  render(<Sidebar {...sidebarProps(props)} />);
const openSidebar = (props?: Parameters<typeof sidebarProps>[0]) =>
  flushEffects(() => mountSidebar(props));
const clickBell = () => flushEffects(() => click("Notifications"));

function stubPush({ stale = false } = {}) {
  const endpoint = "https://push.example/subscription";
  const unsubscribe = vi.fn().mockResolvedValue(true);
  const subscribe = vi
    .fn()
    .mockResolvedValue({ endpoint, toJSON: () => ({ endpoint }), unsubscribe });
  const notification = {
    permission: "default",
    requestPermission: vi.fn().mockResolvedValue("granted"),
  };
  const oldEndpoint = "https://push.example/stale";
  const removeOld = vi.fn().mockResolvedValue(true);
  const old = {
    endpoint: oldEndpoint,
    options: { applicationServerKey: new Uint8Array([2]).buffer },
    unsubscribe: removeOld,
  };
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("PushManager", class {});
  vi.stubGlobal("Notification", notification);
  vi.stubGlobal("navigator", {
    userAgent: "Desktop",
    serviceWorker: Object.assign(new EventTarget(), {
      register: vi.fn().mockResolvedValue(undefined),
      ready: Promise.resolve({
        pushManager: { getSubscription: () => Promise.resolve(stale ? old : null), subscribe },
      }),
    }),
  });
  return { endpoint, unsubscribe, subscribe, notification, oldEndpoint, removeOld };
}

function pushRoutes(replies: Record<string, () => Response> = {}) {
  const fetch = vi.fn((url: string, _init?: RequestInit) => {
    if (url === "api/diagnostics") return Promise.resolve(healthResponse());
    if (url === "api/push/public-key") return Promise.resolve(Response.json({ publicKey: "AQ" }));
    const respond = replies[url];
    return respond
      ? Promise.resolve(respond())
      : Promise.reject(new Error(`Unexpected request: ${url}`));
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  history.replaceState(null, "", location.pathname);
});

it("opens diagnostics and dispatches Demo and folder actions without capturing", async () => {
  const fetch = stubHealth([{ severity: "info" }]);
  const onDebugSnapshot = vi.fn(),
    onReplayDemo = vi.fn(),
    onCreateIn = vi.fn();
  await openSidebar({
    onDebugSnapshot,
    onReplayDemo,
    onCreateIn,
    projects: [project("p")],
    committedProjectId: "p",
    workspaces: [workspace("lead", { projectLink: { projectId: "p", role: "lead" } })],
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  const [url, init] = fetch.mock.calls[0];
  expect(url).toBe("api/diagnostics");
  expect(init?.signal).toBeInstanceOf(AbortSignal);
  expect(screen.queryByRole("link", { name: /Service diagnostics/ })).toBeNull();
  click(debug);
  const link = screen.getByRole("link", { name: "Service diagnostics" });
  expect(link.getAttribute("href")).toBe("api/diagnostics?format=text");
  expect(link.getAttribute("target")).toBe("_blank");
  expect(link.getAttribute("rel")).toBe("noopener noreferrer");
  click("Replay demo");
  fireEvent.click(screen.getByTitle("New session in Project"));
  expect(onReplayDemo).toHaveBeenCalledTimes(1);
  expect(onCreateIn).toHaveBeenCalledExactlyOnceWith("/repo");
  fireEvent.keyDown(link, { key: "Escape" });
  expect(document.activeElement).toBe(button(debug));
  expect(screen.queryByRole("button", { name: snapshot })).toBeNull();
  expect(onDebugSnapshot).not.toHaveBeenCalled();
});

it("keeps an unknown health probe quiet and exposes only a generic degraded cue after polling", async () => {
  vi.useFakeTimers();
  const initial = deferred<ReturnType<typeof healthResponse>>();
  const fetch = vi
    .fn()
    .mockReturnValueOnce(initial.promise)
    .mockResolvedValue(
      healthResponse([{ severity: "warning", detail: "private diagnostics detail" }]),
    );
  vi.stubGlobal("fetch", fetch);
  mountSidebar();
  expect(button(debug)).toBeTruthy();
  await flushEffects(() => initial.resolve(healthResponse()));
  expect(button(debug)).toBeTruthy();
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  click("Debug tools (service diagnostics unhealthy)");
  expect(screen.getByRole("link", { name: "Service diagnostics (unhealthy)" })).toBeTruthy();
  expect(document.body.textContent).not.toContain("private diagnostics detail");
});

it("explains blocked notifications without a prompt or subscription request", async () => {
  const { notification, subscribe } = stubPush();
  notification.permission = "denied";
  const fetch = pushRoutes();
  await openSidebar();
  await clickBell();
  expect(status()).toBe("Notifications are blocked in browser settings");
  expect(notification.requestPermission).not.toHaveBeenCalled();
  expect(subscribe).not.toHaveBeenCalled();
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(["api/diagnostics"]);
});

it("replaces a stale subscription, sends a test, and unsubscribes only on explicit actions", async () => {
  const { endpoint, unsubscribe, subscribe, notification, oldEndpoint, removeOld } = stubPush({
    stale: true,
  });
  const fetch = pushRoutes({
    "api/push/subscribe": () => Response.json({}),
    "api/push/test": () => Response.json({ accepted: 2, failed: 1, expired: 0 }),
    "api/push/unsubscribe": () => Response.json({}),
  });
  await openSidebar();
  expect(notification.requestPermission).not.toHaveBeenCalled();
  expect(subscribe).not.toHaveBeenCalled();
  expect(removeOld).not.toHaveBeenCalled();
  const actions = () =>
    fetch.mock.calls
      .filter(([, init]) => init?.method === "POST")
      .map(([url, init]) => [url, JSON.parse(init!.body as string) as unknown]);
  expect(actions()).toEqual([]);
  await clickBell();
  expect(subscribe).toHaveBeenCalledExactlyOnceWith({
    userVisibleOnly: true,
    applicationServerKey: new Uint8Array([1]),
  });
  expect(bell().getAttribute("aria-pressed")).toBe("true");
  click(debug);
  await flushEffects(() => click(sendTest));
  expect(status(sendTest)).toBe("Sent to push relay (2) · 1 failed");
  expect(button(sendTest).getAttribute("data-feedback")).not.toBe("saved");
  await clickBell();
  expect(unsubscribe).toHaveBeenCalledTimes(1);
  expect(removeOld).toHaveBeenCalledTimes(1);
  expect(actions()).toEqual([
    ["api/push/unsubscribe", { endpoint: oldEndpoint }],
    ["api/push/subscribe", { endpoint }],
    ["api/push/test", {}],
    ["api/push/unsubscribe", { endpoint }],
  ]);
});

it.each([
  ["Push relay is temporarily unavailable", "Push relay is temporarily unavailable"],
  ["", "Push service unavailable"],
])(
  "rolls back a rejected push subscription and shows the API error or fallback (%s)",
  async (error, expected) => {
    const { unsubscribe } = stubPush();
    pushRoutes({ "api/push/subscribe": () => Response.json({ error }, { status: 400 }) });
    await openSidebar();
    await clickBell();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(bell().getAttribute("aria-pressed")).toBe("false");
    expect(status()).toBe(expected);
  },
);

it.each(["success", "failure"])(
  "keeps test-push feedback through late snapshot %s",
  async (result) => {
    stubPush();
    pushRoutes({ "api/push/test": () => Response.json({ accepted: 0, expired: 0, failed: 0 }) });
    const upload = deferred();
    const onDebugSnapshot = vi
      .fn()
      .mockReturnValueOnce(upload.promise)
      .mockResolvedValue(undefined);
    await openSidebar({ onDebugSnapshot });
    click(debug);
    click(snapshot);
    await flushEffects(() => click(sendTest));
    expect(status(sendTest)).toBe("Enable notifications first");
    expect(button(sendTest).title).toBe(status(sendTest));
    expect(status(snapshot)).toBe("Saving snapshot…");
    expect(button(snapshot).getAttribute("aria-busy")).toBe("true");
    expect(button(snapshot).hasAttribute("disabled")).toBe(true);
    click(snapshot);
    expect(onDebugSnapshot).toHaveBeenCalledTimes(1);
    await flushEffects(() => {
      if (result === "success") upload.resolve();
      else upload.reject(new Error("late failure"));
    });
    expect(status(sendTest)).toBe("Enable notifications first");
    expect(status(snapshot)).toBe(result === "success" ? "Snapshot saved" : "Snapshot failed");
    expect(button(snapshot).getAttribute("aria-busy")).toBe("false");
    await flushEffects(() => click(snapshot));
    if (result === "failure") {
      expect(onDebugSnapshot).toHaveBeenCalledTimes(1);
      const panel = document.getElementById(button(snapshot).getAttribute("popovertarget")!)!;
      expect(panel.textContent).toContain("late failure");
      await flushEffects(() => fireEvent.click(panel.querySelector("button")!));
    }
    expect(onDebugSnapshot).toHaveBeenCalledTimes(2);
    expect(status(snapshot)).toBe("Snapshot saved");
  },
);

it("renders browser bridge states, install command, download link, and refresh", async () => {
  const download = {
    scriptPath: "api/browser-bridge/script",
    scriptFilename: "yaat-browser-bridge-0123abcd.mjs",
    checkedAt: "2026-12-22T05:00:00.000Z",
  };
  const base = {
    ...download,
    configured: true,
    configuredPort: 9223,
    transport: "socket",
    connectCommand: `node ~/Downloads/${download.scriptFilename} --install --ssh devbox --remote-socket /home/user/bridge.sock`,
  } as const;
  let payload: BrowserBridgeStatus = {
    ...download,
    configured: false,
    state: "unconfigured",
    detail: "No [browser] section configured.",
  };
  const fetch = vi.fn((url: string) => {
    if (url === "api/diagnostics") return Promise.resolve(healthResponse());
    if (url === "api/browser-bridge/status") {
      return Promise.resolve(Response.json(payload));
    }
    return Promise.reject(new Error(`Unexpected request: ${url}`));
  });
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );

  await openSidebar();
  expect(fetch.mock.calls.some(([url]) => url === "api/browser-bridge/status")).toBe(false);
  const trigger = button("Browser bridge");
  const panelId = trigger.getAttribute("popovertarget");
  expect(panelId).toBeTruthy();
  const panel = document.getElementById(panelId!)!;
  await flushEffects(() => {
    const toggle = new Event("toggle");
    Object.defineProperty(toggle, "newState", { value: "open" });
    panel.dispatchEvent(toggle);
  });

  const popoverButton = (name: string) => screen.getByRole("button", { name, hidden: true });
  const refresh = async (next: BrowserBridgeStatus) => {
    payload = next;
    await flushEffects(() => fireEvent.click(popoverButton("Refresh browser bridge status")));
  };
  await waitFor(() => expect(panel.textContent).toContain("Unconfigured"));
  expect(panel.querySelector("a[download]")?.getAttribute("href")).toBe(download.scriptPath);
  expect(panel.textContent).not.toContain("Install & start");
  await refresh({
    ...base,
    state: "bind_failed",
    detail: "Failed to bind loopback port.",
    bindError: { code: "EADDRINUSE", message: "Port in use" },
  });
  expect(panel.textContent).toContain("Bind failed");
  expect(panel.textContent).toContain("EADDRINUSE");
  expect(popoverButton("Copy connect command")).toBeTruthy();
  await refresh({ ...base, port: 9223, state: "waiting_for_client", detail: "Start the bridge." });
  expect(panel.textContent).toContain("Waiting for client");
  expect(panel.textContent).toContain("127.0.0.1:9223 (socket)");
  for (const [browser, detail] of [
    ["edge", "Enable remote debugging at edge://inspect/#remote-debugging."],
    ["chrome", "Enable remote debugging at chrome://inspect/#remote-debugging."],
    [
      undefined,
      "Enable remote debugging at chrome://inspect/#remote-debugging or edge://inspect/#remote-debugging.",
    ],
  ] as const) {
    await refresh({
      ...base,
      port: 9223,
      state: "waiting_for_chrome",
      browser,
      detail,
      tabs: { state: "waiting_for_extension" },
    });
    expect(panel.textContent).toContain("Waiting for browser");
    expect(panel.textContent).toContain(detail);
    expect(panel.textContent).toContain("Tabs · Optional · Not connected");
  }
});

it("renders active and cancelled host review status pills in the sidebar", async () => {
  stubHealth([]);
  await openSidebar({
    projects: [project("p")],
    committedProjectId: "p",
    workspaces: [
      workspace("lead", { projectLink: { projectId: "p", role: "lead" } }),
      workspace("active-author", {
        name: "Slice A",
        projectLink: { projectId: "p", role: "worker" },
        reviewStatus: { state: "active", round: 1, maxRounds: 2, reviewerName: "Opus" },
      }),
      workspace("cancelled-author", {
        name: "Slice B",
        projectLink: { projectId: "p", role: "worker" },
        pendingLeadReview: true,
        reviewStatus: { state: "cancelled", round: 1, maxRounds: 2, reviewerName: "Opus" },
      }),
    ],
  });
  expect(screen.getByText("Review 1/2 · Opus")).toBeTruthy();
  expect(screen.getByText("Review cancelled — you stepped in")).toBeTruthy();
});
