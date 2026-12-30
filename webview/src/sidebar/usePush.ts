import type { ActionStatus } from "./FeedbackButton";
import { productionRoot } from "../ui/builds";
import { useEffect, useRef, useState } from "react";

export function pushGuidance() {
  if (!window.isSecureContext) return "Use HTTPS to enable notifications";
  const ios =
    /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  if (
    ios &&
    !(navigator as Navigator & { standalone?: boolean }).standalone &&
    !window.matchMedia?.("(display-mode: standalone)").matches
  )
    return "Add YAAT to your Home Screen to enable notifications";
  if (!("Notification" in window) || !("PushManager" in window) || !navigator.serviceWorker)
    return "Notifications are not supported in this browser";
  if (Notification.permission === "denied") return "Notifications are blocked in browser settings";
  return "";
}

function applicationKey(key: string) {
  return Uint8Array.from(atob(key.replaceAll("-", "+").replaceAll("_", "/")), (c) =>
    c.charCodeAt(0),
  );
}

class PushApiError extends Error {}

function failure(error: unknown, fallback: string) {
  return error instanceof PushApiError ? error.message : fallback;
}

async function api<T = unknown>(action: string, body?: unknown) {
  const r = await fetch(
    `api/push/${action}`,
    body === undefined
      ? {}
      : {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
  );
  if (!r.ok) {
    const data: unknown = await r.json().catch(() => null);
    if (data && typeof data === "object" && "error" in data) {
      const { error } = data;
      if (typeof error === "string" && error.trim()) throw new PushApiError(error);
    }
    throw new PushApiError("Push service unavailable");
  }
  return r.json() as Promise<T>;
}

export function usePush(connected: boolean) {
  const [registration, setRegistration] = useState<ServiceWorkerRegistration>();
  const stale = useRef<PushSubscription | null>(null);
  const [key, setKey] = useState("");
  const [sub, setSub] = useState<PushSubscription | null>(null);
  const [status, setStatus] = useState<ActionStatus>();
  const [testStatus, setTestStatus] = useState<ActionStatus>();
  const [busy, setBusy] = useState(false),
    [testing, setTesting] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const guidance = pushGuidance();

  const latestAction = useRef(0);

  useEffect(() => {
    if (!connected || guidance) return;
    let live = true;
    const id = latestAction.current;
    const init = async () => {
      // Prepare the worker and application key before the bell gesture, including on iOS.
      const root = productionRoot(location.href);
      await navigator.serviceWorker.register(new URL("sw.js", root), {
        scope: root.href,
        updateViaCache: "none",
      });
      const [reg, { publicKey }] = await Promise.all([
        navigator.serviceWorker.ready,
        api<{ publicKey: string }>("public-key"),
      ]);
      const existing = await reg.pushManager.getSubscription();
      if (!live) return;
      const bound = existing?.options?.applicationServerKey;
      const current = applicationKey(publicKey);
      const mismatch =
        bound &&
        (bound.byteLength !== current.byteLength ||
          new Uint8Array(bound).some((byte, i) => byte !== current[i]));
      // Replacing an old signing key requires a fresh browser subscription and a gesture.
      stale.current = mismatch ? existing : null;
      if (existing && !mismatch) await api("subscribe", existing.toJSON());
      if (live) {
        setRegistration(reg);
        setKey(publicKey);
        setSub(mismatch ? null : existing);
        if (latestAction.current === id) {
          setStatus(
            mismatch
              ? { text: "Notification key changed. Enable notifications again.", tone: "renew" }
              : undefined,
          );
        }
      }
    };
    void init().catch((error: unknown) => {
      if (live) {
        setRegistration(undefined);
        if (latestAction.current === id) {
          setStatus({
            text: failure(error, "Notifications unavailable. Click to retry."),
            tone: "error",
          });
        }
      }
    });
    return () => {
      live = false;
    };
  }, [guidance, connected, attempt]);

  async function toggle() {
    if (busy) return;
    if (guidance || !connected) return;
    if (!registration || !key) {
      // Let the in-flight setup finish. Only restart a failed attempt.
      if (status?.tone === "error") setAttempt((n) => n + 1);
      setStatus({ text: "Preparing notifications…", tone: "preparing" });
      return;
    }
    ++latestAction.current;
    setBusy(true);
    setStatus({ text: sub ? "Turning notifications off…" : "Turning notifications on…" });
    try {
      if (sub) {
        await api("unsubscribe", { endpoint: sub.endpoint });
        await sub.unsubscribe();
        setSub(null);
        setStatus({ text: "Notifications off", tone: "saved" });
      } else {
        if (
          Notification.permission !== "granted" &&
          (await Notification.requestPermission()) !== "granted"
        ) {
          setStatus({ text: pushGuidance() || "Permission not granted", tone: "error" });
          return;
        }
        if (stale.current) {
          await api("unsubscribe", { endpoint: stale.current.endpoint });
          await stale.current.unsubscribe();
          stale.current = null;
        }
        const next = await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: applicationKey(key),
        });
        try {
          await api("subscribe", next.toJSON());
        } catch (error) {
          // Keep the server diagnostic even if the browser cannot undo the subscription.
          await next.unsubscribe().catch(() => {});
          throw error;
        }
        setSub(next);
        setStatus({ text: "Notifications on", tone: "saved" });
      }
    } catch (error) {
      setStatus({ text: failure(error, "Notification update failed. Try again."), tone: "error" });
    } finally {
      setBusy(false);
    }
  }

  const receipt = useRef<((status: ActionStatus) => void) | null>(null);
  useEffect(() => {
    const worker = navigator.serviceWorker;
    if (!worker) return;
    function receive({
      data,
    }: MessageEvent<{ type?: unknown; ok?: unknown; permission?: unknown; error?: unknown }>) {
      if (data?.type !== "yaat.push-test-receipt" || typeof data.ok !== "boolean") return;
      receipt.current?.(
        data.ok
          ? {
              text: "Test notification received here.",
              tone: "saved",
            }
          : {
              text:
                data.permission === "denied"
                  ? "Notifications are blocked in browser settings"
                  : typeof data.error === "string"
                    ? `Could not show notification (${data.error})`
                    : "Could not show notification",
              tone: "error",
            },
      );
    }
    worker.addEventListener("message", receive);
    return () => worker.removeEventListener("message", receive);
  }, []);

  async function testPush() {
    if (receipt.current || !connected) return;
    // The browser can receive the push before the broadcast HTTP response.
    const delivery = new Promise<ActionStatus>((resolve) => {
      receipt.current = resolve;
    });
    setTesting(true);
    setTestStatus({ text: "Sending test push…" });
    try {
      const { accepted, expired, failed } = await api<{
        accepted: number;
        expired: number;
        failed: number;
      }>("test", {});
      const problems = [failed && `${failed} failed`, expired && `${expired} expired`]
        .filter(Boolean)
        .join(", ");
      const relay = accepted ? `Sent to push relay (${accepted})` : "";
      if (!relay && !problems) {
        setTestStatus({
          text: sub || guidance ? "No subscribed devices" : "Enable notifications first",
          tone: "error",
        });
        return;
      }
      const result = (text: string, tone?: ActionStatus["tone"]) =>
        setTestStatus({
          text: [text, problems].filter(Boolean).join(" · "),
          tone: problems ? "error" : tone,
        });
      result(relay, "relay");
      if (accepted && sub && !guidance) {
        const timer = setTimeout(
          () =>
            receipt.current?.({
              text: `${relay}. No receipt here yet. Check the network or other devices.`,
              tone: "error",
            }),
          4500,
        );
        const received = await delivery;
        clearTimeout(timer);
        result(received.text, received.tone);
      }
    } catch (error) {
      setTestStatus({ text: failure(error, "Test push failed"), tone: "error" });
    } finally {
      receipt.current = null;
      setTesting(false);
    }
  }

  const hint =
    guidance ||
    (!connected
      ? "Push service offline"
      : !registration
        ? status?.text || "Preparing notifications…"
        : sub
          ? "Turn notifications off"
          : "Turn notifications on");

  return {
    subscribed: !!sub && !guidance,
    hint,
    status,
    busy: busy || (status?.tone === "preparing" && connected && !guidance),
    testing,
    toggle,
    testPush,
    testStatus,
    unavailable: !!guidance || !connected,
  };
}
