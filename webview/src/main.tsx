import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./fonts/sarasa-mono-sc/regular/result.css";
import "./fonts/sarasa-mono-sc/bold/result.css";
import "./fonts/sarasa-mono-sc/italic/result.css";
import "./fonts/sarasa-mono-sc/bold-italic/result.css";
import "./styles.css";

// Vite serves the shell without the backend's login redirect. Browsers hide
// the HTTP status of a rejected WebSocket handshake.
if (import.meta.env.DEV && !new URLSearchParams(location.search).has("replay")) {
  const session = await fetch("./api/push/public-key", { signal: AbortSignal.timeout(3000) }).catch(
    () => null,
  );
  if (session?.status === 401) location.replace("./login" + location.search);
}

navigator.serviceWorker?.addEventListener("message", (event: MessageEvent<{ type?: unknown }>) => {
  if (event.data?.type === "yaat.focus-workspace")
    event.ports[0]?.postMessage(
      document.visibilityState === "visible" && document.hasFocus()
        ? new URL(location.href).searchParams.get("ws")
        : null,
    );
});

createRoot(document.getElementById("root")!, {
  onUncaughtError(error, info) {
    console.error(error, info.componentStack);
    window.dispatchEvent(new Event("ui:fatal"));
  },
}).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
