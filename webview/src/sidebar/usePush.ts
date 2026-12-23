import { productionRoot } from "../ui/builds";
import { useEffect, useRef, useState } from "react";
import { tWorkspace } from "../ui/i18n/workspace";

export function pushGuidance() {
  if (!window.isSecureContext) return tWorkspace("pushHttps");
  const ios =
    /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  if (
    ios &&
    !(navigator as Navigator & { standalone?: boolean }).standalone &&
    !window.matchMedia?.("(display-mode: standalone)").matches
  )
    return tWorkspace("pushHomeScreen");
  if (!("Notification" in window) || !("PushManager" in window) || !navigator.serviceWorker)
    return tWorkspace("pushUnsupported");
  if (Notification.permission === "denied") return tWorkspace("pushBlocked");
  return "";
}

function applicationKey(key: string) {
  return Uint8Array.from(atob(key.replaceAll("-", "+").replaceAll("_", "/")), (c) =>
    c.charCodeAt(0),
  );
}

class PushApiError extends Error {}

// Only display fixed diagnostics from the push API, never proxy or transport details.
const pushDiagnostics = new Set([
  "Invalid push subscription",
  "Subscription limit reached",
  "Push service unavailable",
  "No such push action",
  "Send JSON",
  "Too large",
  "Invalid JSON",
]);

type PushStatus = { text: string; tone?: "saved" | "error" };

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
    if (r.status === 401) throw new PushApiError(tWorkspace("pushSignIn"));
    const data: unknown = await r.json().catch(() => null);
    if (data && typeof data === "object" && "error" in data) {
      const { error } = data;
      if (typeof error === "string" && pushDiagnostics.has(error)) throw new PushApiError(error);
    }
    throw new Error(tWorkspace("pushServiceUnavailable"));
  }
  return r.json() as Promise<T>;
}

export function usePush(connected: boolean) {
  const [registration, setRegistration] = useState<ServiceWorkerRegistration>();
  const stale = useRef<PushSubscription | null>(null);
  const [key, setKey] = useState("");
  const [sub, setSub] = useState<PushSubscription | null>(null);
  const [status, setStatus] = useState<PushStatus>();
  const [busy, setBusy] = useState(false),
    [testing, setTesting] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const guidance = pushGuidance();

  const latestAction = useRef(0);

  useEffect(() => {
    if (!status || busy || testing) return;
    const timer = setTimeout(() => setStatus(undefined), status.tone === "error" ? 8000 : 4000);
    return () => clearTimeout(timer);
  }, [status, busy, testing]);

  // Fence async status updates so a slow background init or earlier click cannot clobber a newer gesture.
  function startAction() {
    const id = ++latestAction.current;
    return (text: string, tone?: PushStatus["tone"]) => {
      if (latestAction.current === id) setStatus(text ? { text, tone } : undefined);
    };
  }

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
          setStatus(mismatch ? { text: tWorkspace("pushKeyChanged") } : undefined);
        }
      }
    };
    void init().catch((error: unknown) => {
      if (live) {
        setRegistration(undefined);
        if (latestAction.current === id) {
          setStatus({
            text: failure(error, tWorkspace("pushUnavailableRetry")),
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
    const report = startAction();
    if (guidance || !connected) {
      report(guidance || tWorkspace("pushOffline"), "error");
      return true;
    }
    if (!registration || !key) {
      report(tWorkspace("pushPreparing"));
      setAttempt((n) => n + 1);
      return true;
    }
    setBusy(true);
    report(sub ? tWorkspace("pushTurningOff") : tWorkspace("pushTurningOn"));
    try {
      if (sub) {
        await api("unsubscribe", { endpoint: sub.endpoint });
        await sub.unsubscribe();
        setSub(null);
        report(tWorkspace("pushOff"), "saved");
      } else {
        if (
          Notification.permission !== "granted" &&
          (await Notification.requestPermission()) !== "granted"
        ) {
          report(pushGuidance() || tWorkspace("pushPermissionNotGranted"), "error");
          return true;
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
        report(tWorkspace("pushOn"), "saved");
      }
    } catch (error) {
      report(failure(error, tWorkspace("pushUpdateFailed")), "error");
      return true;
    } finally {
      setBusy(false);
    }
  }

  const receipt = useRef<((status: PushStatus) => void) | null>(null);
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
              text: "Test notification received here. If hidden, check system notification settings.",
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
    if (testing || !connected) return;
    const report = startAction();
    // The browser can receive the push before the broadcast HTTP response.
    const delivery = new Promise<PushStatus>((resolve) => {
      receipt.current = resolve;
    });
    setTesting(true);
    report(tWorkspace("pushSendingTest"));
    try {
      const { accepted, expired, failed } = await api<{
        accepted: number;
        expired: number;
        failed: number;
      }>("test", {});
      // Put problems first so they stay visible when a narrow strip truncates the status.
      const problems = [
        failed && tWorkspace("pushCountFailed", { count: failed }),
        expired && tWorkspace("pushCountExpired", { count: expired }),
      ]
        .filter(Boolean)
        .join(tWorkspace("gitListSep"));
      const relay = accepted ? tWorkspace("pushSentRelay", { count: accepted }) : "";
      if (!relay && !problems) {
        report(sub || guidance ? tWorkspace("pushNoDevices") : tWorkspace("pushEnableFirst"));
        return;
      }
      const result = (text: string, tone?: PushStatus["tone"]) =>
        report([text, problems].filter(Boolean).join(" · "), problems ? "error" : tone);
      result(relay);
      if (accepted && sub && !guidance) {
        const timer = setTimeout(
          () =>
            receipt.current?.({
              text: tWorkspace("pushNoReceipt", { relay }),
              tone: "error",
            }),
          4500,
        );
        const received = await delivery;
        clearTimeout(timer);
        result(received.text, received.tone);
      }
    } catch (error) {
      report(failure(error, tWorkspace("pushTestFailed")), "error");
    } finally {
      receipt.current = null;
      setTesting(false);
    }
  }

  const hint =
    guidance ||
    (!connected
      ? tWorkspace("pushOffline")
      : !registration
        ? status?.text || tWorkspace("pushPreparing")
        : sub
          ? tWorkspace("pushTurnOff")
          : tWorkspace("pushTurnOn"));
  return {
    subscribed: !!sub && !guidance,
    hint,
    status,
    busy,
    testing,
    toggle,
    testPush,
    clearStatus: () => startAction()(""),
    unavailable: !!guidance || !connected,
  };
}
