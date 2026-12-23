import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { Sidebar } from "../src/sidebar/Sidebar";
import { flushEffects } from "./helpers/appTestKit";
import { deferred } from "./helpers/deferred";
import { workspace } from "./helpers/fixtures";
import { healthResponse, sidebarProps, stubHealth } from "./helpers/sidebar";

const button = (name: string) => screen.getByRole("button", { name });
const click = (name: string) => fireEvent.click(button(name));
const status = () => document.querySelector(".sidebar-debug-status")!.textContent;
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
  await openSidebar({ onDebugSnapshot, onReplayDemo, onCreateIn, workspaces: [workspace("w")] });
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
  fireEvent.click(screen.getByTitle("New workspace in /repo"));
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
  await flushEffects(() => click("Send test push"));
  expect(status()).toBe("Sent to push relay (2) · 1 failed");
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
  ["Invalid push subscription", "Invalid push subscription"],
  ["Proxy failed: https://push.example/private-token", "Notification update failed. Try again."],
])(
  "rolls back a rejected push subscription and shows only safe status (%s)",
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
    await flushEffects(() => click("Send test push"));
    const feedback = document.querySelector(".sidebar-debug-status")!;
    expect(feedback.textContent).toBe("Enable notifications first");
    expect(feedback.getAttribute("title")).toBe(feedback.textContent);
    expect(feedback.hasAttribute("aria-live")).toBe(false);
    expect(feedback.className).toBe("sidebar-debug-status");
    expect(button(snapshot).getAttribute("aria-busy")).toBe("true");
    expect(button(snapshot).hasAttribute("disabled")).toBe(true);
    click(snapshot);
    expect(onDebugSnapshot).toHaveBeenCalledTimes(1);
    await flushEffects(() => {
      if (result === "success") upload.resolve();
      else upload.reject(new Error("late failure"));
    });
    expect(document.querySelector(".sidebar-debug-status")).toBe(feedback);
    expect(status()).toBe("Enable notifications first");
    expect(button(snapshot).getAttribute("aria-busy")).toBe("false");
    await flushEffects(() => click(snapshot));
    expect(onDebugSnapshot).toHaveBeenCalledTimes(2);
    expect(status()).toBe("Snapshot saved");
  },
);

it("renders all five browser bridge states, copyable foreground one-liner, download link, and refresh", async () => {
  const states = [
    {
      state: "unconfigured",
      configured: false,
      detail: "No [browser] section configured in config.toml.",
      nextStep: "Add [browser] to config.toml and restart YAAT.",
      scriptPath: "api/browser-bridge/script",
      checkedAt: "2026-12-22T05:00:00.000Z",
    },
    {
      state: "bind_failed",
      configured: true,
      configuredPort: 9223,
      transport: "socket",
      socket: "/home/user/.cache/yaat/cdp.sock",
      bindError: { code: "EADDRINUSE", message: "Port 9223 is already in use on 127.0.0.1" },
      detail: "Failed to bind loopback port 9223 (EADDRINUSE).",
      nextStep: "Free port 9223 or change [browser].port in config.toml.",
      connectCommand:
        "ssh devbox 'cat /opt/yaat/dist/browser-bridge.mjs' | node --input-type=module - --ssh devbox --remote-socket /home/user/.cache/yaat/cdp.sock",
      scriptPath: "api/browser-bridge/script",
      checkedAt: "2026-12-22T05:00:01.000Z",
    },
    {
      state: "waiting_for_client",
      configured: true,
      configuredPort: 9223,
      port: 9223,
      cdpUrl: "http://127.0.0.1:9223",
      transport: "socket",
      socket: "/home/user/.cache/yaat/cdp.sock",
      detail: "Waiting for client bridge.",
      nextStep: "Run the foreground connect command on the Chrome machine (press Ctrl-C to stop).",
      connectCommand:
        "ssh devbox 'cat /opt/yaat/dist/browser-bridge.mjs' | node --input-type=module - --ssh devbox --remote-socket /home/user/.cache/yaat/cdp.sock",
      scriptPath: "api/browser-bridge/script",
      checkedAt: "2026-12-22T05:00:02.000Z",
    },
    {
      state: "waiting_for_chrome",
      configured: true,
      configuredPort: 9223,
      port: 9223,
      cdpUrl: "http://127.0.0.1:9223",
      transport: "socket",
      detail: "Client bridge connected, waiting for Chrome remote debugging.",
      nextStep: "Open Chrome and enable chrome://inspect/#remote-debugging.",
      connectCommand:
        "ssh devbox 'cat /opt/yaat/dist/browser-bridge.mjs' | node --input-type=module - --ssh devbox --remote-socket /home/user/.cache/yaat/cdp.sock",
      scriptPath: "api/browser-bridge/script",
      checkedAt: "2026-12-22T05:00:03.000Z",
    },
    {
      state: "connected",
      configured: true,
      configuredPort: 9223,
      port: 9223,
      cdpUrl: "http://127.0.0.1:9223",
      transport: "socket",
      detail: "Chrome reachable on 127.0.0.1:9223.",
      chrome: { browser: "Chrome (YAAT bridge)", protocolVersion: "1.3" },
      connectCommand:
        "ssh devbox 'cat /opt/yaat/dist/browser-bridge.mjs' | node --input-type=module - --ssh devbox --remote-socket /home/user/.cache/yaat/cdp.sock",
      scriptPath: "api/browser-bridge/script",
      checkedAt: "2026-12-22T05:00:04.000Z",
    },
  ] as const;

  let index = 0;
  const fetch = vi.fn((url: string) => {
    if (url === "api/diagnostics") return Promise.resolve(healthResponse());
    if (url === "api/browser-bridge/status") {
      const payload = states[Math.min(index++, states.length - 1)];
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
  // Popover stays lazy: no bridge probe while closed.
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(["api/diagnostics"]);

  click(debug);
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
  // 1. unconfigured (wait for the lazy BrowserBridgePanel chunk + status probe)
  await waitFor(() => expect(panel.textContent).toContain("Unconfigured"));
  expect(panel.querySelector("a[download='browser-bridge.mjs']")?.getAttribute("href")).toBe(
    "api/browser-bridge/script",
  );

  // 2. bind_failed
  await flushEffects(() => fireEvent.click(popoverButton("Refresh browser bridge status")));
  expect(panel.textContent).toContain("Bind failed");
  expect(panel.textContent).toContain("EADDRINUSE");
  expect(panel.textContent).toContain("Foreground connect (Ctrl-C to stop)");
  expect(popoverButton("Copy connect command")).toBeTruthy();

  // 3. waiting_for_client
  await flushEffects(() => fireEvent.click(popoverButton("Refresh browser bridge status")));
  expect(panel.textContent).toContain("Waiting for client");
  expect(panel.textContent).toContain("127.0.0.1:9223 (socket)");

  // 4. waiting_for_chrome
  await flushEffects(() => fireEvent.click(popoverButton("Refresh browser bridge status")));
  expect(panel.textContent).toContain("Waiting for Chrome");

  // 5. connected
  await flushEffects(() => fireEvent.click(popoverButton("Refresh browser bridge status")));
  expect(panel.textContent).toContain("Connected");
  expect(panel.textContent).toContain("Chrome reachable on 127.0.0.1:9223.");
});
