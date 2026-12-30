import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { RECONNECT_DELAY_MS, resolveWsUrl } from "../state/wsTransport";
import { ConfirmDialog } from "../workspace/dialogs";
import "./web-shell.css";

type TerminalMessage =
  | { type: "ready"; generation: string; writer: boolean; data: string }
  | { type: "writer" }
  | { type: "output"; data: string }
  | { type: "confirm"; job: string }
  | { type: "ended"; reason: string };

export function WebShell({ wsId }: { wsId: string }) {
  return (
    <Suspense fallback={null}>
      <Shell key={wsId} wsId={wsId} />
    </Suspense>
  );
}

const Shell = lazy(async () => {
  const [{ Terminal }, { FitAddon }] = await Promise.all([
    import("@xterm/xterm"),
    import("@xterm/addon-fit"),
    import("@xterm/xterm/css/xterm.css"),
  ]);
  return {
    default: function ShellSession({ wsId }: { wsId: string }) {
      const host = useRef<HTMLDivElement>(null);
      const socket = useRef<WebSocket | null>(null);
      const [attempt, setAttempt] = useState(0);
      const [status, setStatus] = useState("Connecting…");
      const [ended, setEnded] = useState(false);
      const [job, setJob] = useState<string>();

      useEffect(() => {
        const element = host.current!;
        const style = getComputedStyle(element);
        const theme = () => ({
          background: style.getPropertyValue("--bg-primary").trim(),
          foreground: style.getPropertyValue("--text-primary").trim(),
          cursor: style.getPropertyValue("--text-primary").trim(),
        });
        const term = new Terminal({
          disableStdin: true,
          fontFamily: style.getPropertyValue("--font-mono"),
          fontSize: 13,
          theme: theme(),
        });
        const fit = new FitAddon();
        term.loadAddon(fit);
        term.open(element);
        fit.fit();
        const resize = new ResizeObserver(() => {
          if (element.clientWidth && element.clientHeight) fit.fit();
        });
        resize.observe(element);
        const appearance = new MutationObserver(() => {
          term.options.theme = theme();
        });
        appearance.observe(document.documentElement, {
          attributes: true,
          attributeFilter: ["data-theme"],
        });

        const key = `webshell:${wsId}`;
        const url = new URL("ws/terminal", resolveWsUrl());
        url.searchParams.set("wsId", wsId);
        const ws = new WebSocket(url);
        socket.current = ws;
        let retry: number | undefined;
        let attached = false;
        const send = (message: object) => {
          if (socket.current === ws && ws.readyState === WebSocket.OPEN)
            ws.send(JSON.stringify(message));
        };
        ws.onopen = () =>
          send({
            type: "attach",
            generation: sessionStorage.getItem(key),
            cols: term.cols,
            rows: term.rows,
          });
        term.onResize(({ cols, rows }) => {
          if (attached) send({ type: "resize", cols, rows });
        });
        term.onData((data) => send({ type: "input", data }));
        ws.onmessage = ({ data }: MessageEvent<string>) => {
          if (socket.current !== ws) return;
          const message = JSON.parse(data) as TerminalMessage;
          switch (message.type) {
            case "ready":
              attached = true;
              sessionStorage.setItem(key, message.generation);
              send({ type: "resize", cols: term.cols, rows: term.rows });
              if (!message.writer) {
                setStatus("Viewing · another tab has control");
                term.write(message.data);
                break;
              }
            // fall through
            case "writer":
              // xterm onData includes device replies, not just typing. Keep stdin
              // disabled until replay (or queued mirror output) has been parsed.
              term.write(message.type === "ready" && message.data ? message.data : "\0", () => {
                if (socket.current !== ws) return;
                term.options.disableStdin = false;
                setStatus("");
                term.focus();
              });
              break;
            case "output":
              term.write(message.data);
              break;
            case "confirm":
              setJob(message.job);
              break;
            case "ended":
              sessionStorage.removeItem(key);
              socket.current = null;
              term.options.disableStdin = true;
              setStatus(`ended: ${message.reason.toLowerCase()}`);
              setEnded(true);
              setJob(undefined);
              break;
          }
        };
        ws.onclose = () => {
          if (socket.current !== ws) return;
          socket.current = null;
          term.options.disableStdin = true;
          setJob(undefined);
          setStatus("Reconnecting…");
          retry = window.setTimeout(() => setAttempt((n) => n + 1), RECONNECT_DELAY_MS);
        };
        return () => {
          clearTimeout(retry);
          socket.current = null;
          ws.close();
          resize.disconnect();
          appearance.disconnect();
          term.dispose();
        };
      }, [wsId, attempt]);

      function close() {
        const ws = socket.current;
        if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "close", job }));
        setJob(undefined);
      }

      return (
        <div className="web-shell">
          <div className="web-shell-bar">
            {status ? (
              <span role="status">{status}</span>
            ) : (
              <details>
                <summary>Shell help</summary>
                Closing this panel or reconnecting leaves the shell running. Restarting YAAT ends
                it.
              </details>
            )}
            {ended ? (
              <button
                className="btn-inline"
                onClick={() => {
                  setEnded(false);
                  setStatus("Connecting…");
                  setAttempt((n) => n + 1);
                }}
              >
                New shell
              </button>
            ) : (
              !status && (
                <button
                  className="btn-inline"
                  aria-label="Close shell"
                  title="Close shell"
                  onClick={close}
                >
                  Close shell
                </button>
              )
            )}
          </div>
          <div
            className="web-shell-terminal"
            ref={host}
            onKeyDown={(event) => event.stopPropagation()}
          />
          {job && (
            <ConfirmDialog
              title="Close shell?"
              body={`Stops ${job} and closes the shell for all viewers.`}
              danger
              confirmLabel="Close shell"
              onConfirm={close}
              onClose={() => setJob(undefined)}
            />
          )}
        </div>
      );
    },
  };
});
