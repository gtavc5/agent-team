// No fetch handler or app cache: Web Push does not change normal navigation.
const root = new URL(self.registration.scope);
async function appWindows() {
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  return windows.filter((client) => {
    const url = new URL(client.url);
    return (
      client.frameType !== "nested" &&
      url.origin === root.origin &&
      url.pathname.startsWith(root.pathname) &&
      /^(?:preview\/[0-9a-f]{8}\/)?(?:index\.html)?$/.test(url.pathname.slice(root.pathname.length))
    );
  });
}
// Chromium's WindowClient.url can still be the initial navigation after
// history.replaceState. Ask the focused document; a silent tab proves nothing.
function displayedWorkspace(client) {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    const finish = (id) => {
      clearTimeout(timer);
      port1.close();
      resolve(id);
    };
    const timer = setTimeout(() => finish(null), 300);
    port1.onmessage = (event) => finish(event.data);
    try {
      client.postMessage({ type: "yaat.focus-workspace" }, [port2]);
    } catch {
      finish(null);
    }
  });
}
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("push", (event) => {
  event.waitUntil(
    (async () => {
      let notice;
      try {
        notice = event.data?.json();
      } catch {
        return;
      }
      if (
        !notice ||
        typeof notice.body !== "string" ||
        !["yourTurn", "failed", "reply", "test"].includes(notice.trigger)
      )
        return;
      const wsId = typeof notice.wsId === "string" ? notice.wsId : "";
      if (notice.test !== true && wsId) {
        const focused = (await appWindows()).filter(
          (c) => c.visibilityState === "visible" && c.focused,
        );
        if ((await Promise.all(focused.map(displayedWorkspace))).includes(wsId)) return;
      }
      let error;
      try {
        await self.registration.showNotification(notice.title || root.hostname, {
          body: notice.body,
          tag: `yaat:${wsId}:${notice.trigger}`,
          data: { wsId },
          icon: new URL("icons/icon-192.png", root).href,
        });
      } catch (cause) {
        if (notice.test !== true) throw cause;
        error = cause?.name || "Notification failed";
      }
      if (notice.test === true) {
        for (const client of await appWindows()) {
          client.postMessage({
            type: "yaat.push-test-receipt",
            ok: !error,
            error,
            permission: self.Notification?.permission,
          });
        }
      }
    })(),
  );
});
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(
    (async () => {
      const wsId = event.notification.data?.wsId,
        url = new URL(root);
      if (typeof wsId === "string" && wsId) url.searchParams.set("ws", wsId);
      const [client] = await appWindows();
      if (client) {
        try {
          await client.focus();
          if (wsId) client.postMessage({ type: "yaat.open-workspace", wsId });
          return;
        } catch {
          /* Window closed during activation. */
        }
      }
      await self.clients.openWindow(url.href);
    })(),
  );
});
