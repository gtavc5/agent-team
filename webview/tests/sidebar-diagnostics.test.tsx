import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { Sidebar } from "../src/sidebar/Sidebar";
import { deferred } from "./helpers/deferred";
import { workspace } from "./helpers/fixtures";
import { healthResponse, sidebarProps, stubHealth } from "./helpers/sidebar";

const button = (name: string) => screen.getByRole("button", { name });
const click = (name: string) => fireEvent.click(button(name));
const status = () => screen.getByRole("status").textContent;
const snapshot = "Capture debug snapshot";
const debug = "Debug tools";
const bell = () => button("Notifications");
const flush = () => act(async () => {});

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
    serviceWorker: {
      register: vi.fn().mockResolvedValue(undefined),
      ready: Promise.resolve({
        pushManager: { getSubscription: () => Promise.resolve(stale ? old : null), subscribe },
      }),
    },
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
  const fetch = vi.fn((_url: string, _init?: RequestInit) =>
    Promise.resolve(healthResponse([{ severity: "info" }])),
  );
  vi.stubGlobal("fetch", fetch);
  const onDebugSnapshot = vi.fn(),
    onReplayDemo = vi.fn(),
    onCreateIn = vi.fn();
  render(
    <Sidebar
      {...sidebarProps({ onDebugSnapshot, onReplayDemo, onCreateIn, workspaces: [workspace("w")] })}
    />,
  );
  await flush();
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

it("never uploads on ?debug=1 or overlapping clicks, and retries after a failed upload", async () => {
  history.replaceState(null, "", "?debug=1");
  stubHealth();
  const pending = deferred();
  const onDebugSnapshot = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(undefined);
  render(<Sidebar {...sidebarProps({ onDebugSnapshot })} />);
  await flush();
  expect(button(snapshot)).toBeTruthy();
  expect(onDebugSnapshot).not.toHaveBeenCalled();
  click(snapshot);
  click(snapshot);
  expect(status()).toBe("Saving snapshot…");
  expect(onDebugSnapshot).toHaveBeenCalledTimes(1);
  pending.reject(new Error("private filesystem path"));
  await flush();
  expect(status()).toBe("Snapshot failed");
  click(snapshot);
  await flush();
  expect(onDebugSnapshot).toHaveBeenCalledTimes(2);
  expect(status()).toBe("Snapshot saved");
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
  render(<Sidebar {...sidebarProps()} />);
  expect(button(debug)).toBeTruthy();
  initial.resolve(healthResponse());
  await flush();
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
  render(<Sidebar {...sidebarProps()} />);
  await flush();
  fireEvent.click(bell());
  await flush();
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
  render(<Sidebar {...sidebarProps()} />);
  await flush();
  expect(notification.requestPermission).not.toHaveBeenCalled();
  expect(subscribe).not.toHaveBeenCalled();
  expect(removeOld).not.toHaveBeenCalled();
  const actions = () =>
    fetch.mock.calls
      .filter(([, init]) => init?.method === "POST")
      .map(([url, init]) => [url, JSON.parse(init!.body as string) as unknown]);
  expect(actions()).toEqual([]);
  fireEvent.click(bell());
  await flush();
  expect(subscribe).toHaveBeenCalledExactlyOnceWith({
    userVisibleOnly: true,
    applicationServerKey: new Uint8Array([1]),
  });
  expect(bell().getAttribute("aria-pressed")).toBe("true");
  click(debug);
  click("Send test push");
  await flush();
  expect(status()).toBe("1 failed · 2 accepted");
  fireEvent.click(bell());
  await flush();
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
    render(<Sidebar {...sidebarProps()} />);
    await flush();
    fireEvent.click(bell());
    await flush();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(bell().getAttribute("aria-pressed")).toBe("false");
    expect(status()).toBe(expected);
  },
);

it("does not let a late snapshot completion replace newer test-push feedback", async () => {
  stubPush();
  pushRoutes({ "api/push/test": () => Response.json({ accepted: 0, expired: 0, failed: 0 }) });
  const upload = deferred();
  const onDebugSnapshot = vi.fn(() => upload.promise);
  render(<Sidebar {...sidebarProps({ onDebugSnapshot })} />);
  await flush();
  click(debug);
  click(snapshot);
  click("Send test push");
  await flush();
  expect(status()).toBe("Enable notifications first");
  click(snapshot);
  expect(onDebugSnapshot).toHaveBeenCalledTimes(1);
  upload.resolve();
  await flush();
  expect(status()).toBe("Enable notifications first");
});
