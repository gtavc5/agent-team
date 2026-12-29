import { execFile, fork } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { basename } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { IPty } from "node-pty";
import type { WebSocket } from "ws";
import { preparePtyHelper } from "../storage/host-paths";
import { TerminalOutput } from "./terminal-output";

type Size = { cols: number; rows: number };
type Session = {
  pty: IPty;
  shell: string;
  generation: string;
  output: TerminalOutput;
  viewers: Map<WebSocket, Size>;
  writer?: WebSocket;
  exited: Promise<void>;
  stopping?: Promise<void>;
};
const windows = process.platform === "win32";
import { hiddenConsoleOptions } from "../storage/hidden-console";
const run = promisify(execFile);

function spawnShell(cwd: string, size: Size) {
  // Optional native code must not load during server startup or restricted doctor runs.
  const load = createRequire(__filename);
  const native = load("node-pty") as typeof import("node-pty");
  if (process.platform === "darwin") preparePtyHelper(load.resolve("node-pty"));
  const shell = windows ? process.env.ComSpec || "cmd.exe" : process.env.SHELL || "/bin/sh";
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("YAAT_")),
  );
  // Launch agents often have no locale. Readline then treats UTF-8 keystrokes as Meta commands.
  if (!windows && !env.LANG) env.LANG = process.platform === "darwin" ? "en_US.UTF-8" : "C.UTF-8";
  const pty = native.spawn(shell, windows ? [] : ["-l"], {
    cwd,
    ...size,
    env,
    name: "xterm-256color",
  });
  return { pty, shell };
}

async function foreground({ pty, shell }: Session): Promise<string | undefined> {
  if (windows) {
    // ConPTY has no tcgetpgrp. Query the attached console, not every process
    // descended from cmd (which also includes detached GUI applications).
    const helper = createRequire(__filename).resolve("node-pty/lib/conpty_console_list_agent.js");
    const child = fork(helper, [String(pty.pid)], { execArgv: [], timeout: 3000, silent: true });
    const reply: unknown[] = await Promise.race([once(child, "message"), once(child, "exit")]);
    const pids = (reply[0] as { consoleProcessList?: number[] } | null)?.consoleProcessList;
    if (!pids) throw new Error("Cannot query WebShell console");
    for (const id of pids) {
      if (id === child.pid || id === pty.pid) continue;
      const { stdout } = await run("tasklist", ["/FI", `PID eq ${id}`, "/FO", "CSV", "/NH"], {
        ...hiddenConsoleOptions,
        timeout: 3000,
      });
      const job = /^"([^"]+)"/.exec(stdout.trim())?.[1];
      if (job && !/^(cmd|powershell|pwsh|bash|sh)\.exe$/i.test(job)) return job;
    }
    return;
  }
  const job = basename(pty.process || "").replace(/^-/, "");
  if (!job || job === basename(shell) || /^(?:ba|da|z|fi|tc|c|k|a)?sh$/.test(job)) return;
  return job;
}

async function stopTree({ pty, exited }: Session, onStopped?: () => void): Promise<void> {
  if (windows) {
    let killed = false;
    try {
      await run("taskkill", ["/PID", String(pty.pid), "/T", "/F"], {
        ...hiddenConsoleOptions,
        timeout: 3000,
      });
      killed = true;
    } catch {
      /* Process may already have exited; fall back to node-pty teardown below. */
    }
    try {
      pty.kill();
    } catch {
      /* PTY may already be closed. */
    }
    // Notify viewers once taskkill confirms the shell tree is gone, before node-pty's
    // 1s ConPTY socket flush completes, so callers do not race live CWD handles on Windows.
    if (killed) onStopped?.();
    await exited;
    return;
  }
  // Interactive shells put foreground and background jobs in separate process
  // groups. Snapshot children before hangup reparents them, then await them too.
  const owned = new Set([pty.pid]);
  const started = Date.now();
  for (;;) {
    const { stdout } = await run("ps", ["-axo", "pid=,ppid=,stat="], { timeout: 2000 });
    const live = stdout
      .trim()
      .split("\n")
      .map((line) => line.trim().split(/\s+/))
      .filter(([, , stat]) => !stat.startsWith("Z"));
    let count: number;
    do {
      count = owned.size;
      for (const [pid, parent] of live) if (owned.has(+parent)) owned.add(+pid);
    } while (count !== owned.size);
    const remaining = live.filter(([pid]) => owned.has(+pid));
    if (!remaining.length) break;
    const elapsed = Date.now() - started;
    if (elapsed >= 3000) throw new Error("Terminal process tree still running");
    for (const [pid] of remaining) {
      try {
        process.kill(+pid, elapsed < 250 ? "SIGHUP" : "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
    await delay(40);
  }
  onStopped?.();
  await exited;
}

function send(socket: WebSocket, message: object) {
  if (socket.readyState !== socket.OPEN) return;
  if (socket.bufferedAmount > 1 << 20) socket.terminate();
  else socket.send(JSON.stringify(message));
}

function end(socket: WebSocket, reason: string) {
  send(socket, { type: "ended", reason });
  socket.close();
}

function resize(session: Session) {
  if (!session.viewers.size || session.stopping) return;
  const sizes = [...session.viewers.values()];
  const cols = Math.min(...sizes.map((size) => size.cols));
  const rows = Math.min(...sizes.map((size) => size.rows));
  if (cols !== session.pty.cols || rows !== session.pty.rows) {
    try {
      session.pty.resize(cols, rows);
    } catch {
      /* PTY may already be exiting. */
    }
  }
}

function dimensions({ cols, rows }: Record<string, unknown>): Size | undefined {
  if (
    typeof cols !== "number" ||
    typeof rows !== "number" ||
    !Number.isInteger(cols) ||
    !Number.isInteger(rows)
  )
    return;
  if (cols >= 2 && rows >= 1 && cols <= 1000 && rows <= 1000) return { cols, rows };
}

export class TerminalRegistry {
  private readonly sessions = new Map<string, Session>();
  private readonly pending = new Map<WebSocket, string>();
  private readonly instance = randomUUID();
  private closed = false;

  private start(workspaceId: string, cwd: string, size: Size): Session {
    const { pty, shell } = spawnShell(cwd, size);
    const session: Session = {
      pty,
      shell,
      generation: `${this.instance}:${randomUUID()}`,
      output: new TerminalOutput(),
      viewers: new Map(),
      exited: new Promise((resolve) =>
        pty.onExit(() => {
          if (!session.stopping) {
            this.sessions.delete(workspaceId);
            for (const socket of session.viewers.keys()) end(socket, "Shell exited");
          }
          resolve();
        }),
      ),
    };
    pty.onData((chunk) => {
      const data = session.output.append(chunk);
      if (data) for (const socket of session.viewers.keys()) send(socket, { type: "output", data });
    });
    this.sessions.set(workspaceId, session);
    return session;
  }

  attach(socket: WebSocket, workspaceId: string, cwd: string): void {
    socket.on("error", () => socket.terminate());
    if (this.closed) return socket.close();
    this.pending.set(socket, workspaceId);
    let session: Session | undefined;
    // A vanished mobile client may never send close. Don't let it retain
    // exclusive input and minimum geometry after the user reconnects.
    let alive = true;
    socket.on("pong", () => {
      alive = true;
    });
    const heartbeat = setInterval(() => {
      if (!alive || !session) return socket.terminate();
      alive = false;
      socket.ping();
    }, 30_000);
    socket.once("close", () => {
      clearInterval(heartbeat);
      this.pending.delete(socket);
      if (!session?.viewers.delete(socket) || session.stopping) return;
      if (session.writer === socket) {
        session.writer = session.viewers.keys().next().value;
        if (session.writer) send(session.writer, { type: "writer" });
      }
      resize(session);
    });
    socket.on("message", (raw) => {
      if (this.closed || socket.readyState !== socket.OPEN) return;
      if (!Buffer.isBuffer(raw)) return socket.close(1003);
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(raw.toString()) as Record<string, unknown>;
      } catch {
        return socket.close(1007);
      }
      if (!message || typeof message !== "object") return socket.close(1007);
      if (!session) {
        const size = dimensions(message);
        if (!this.pending.delete(socket) || message.type !== "attach" || !size)
          return socket.close(1008);
        const current = this.sessions.get(workspaceId);
        const expected = message.generation;
        if (typeof expected === "string" && expected !== current?.generation) {
          return end(
            socket,
            expected.startsWith(`${this.instance}:`) ? "Shell exited" : "Server restarted",
          );
        }
        if (current?.stopping) return end(socket, "Shell closing");
        try {
          session = current ?? this.start(workspaceId, cwd, size);
        } catch {
          return end(socket, "WebShell unavailable");
        }
        session.viewers.set(socket, size);
        session.writer ??= socket;
        send(socket, {
          type: "ready",
          generation: session.generation,
          writer: session.writer === socket,
          data: session.output.replay(),
        });
        resize(session);
        return;
      }
      // An attachment is permanently bound to one PTY generation.
      if (session.stopping || this.sessions.get(workspaceId) !== session) return;
      if (message.type === "resize") {
        const size = dimensions(message);
        if (size) {
          session.viewers.set(socket, size);
          resize(session);
        }
      } else if (socket === session.writer) {
        if (message.type === "input" && typeof message.data === "string")
          session.pty.write(message.data);
        if (message.type === "close") {
          const attached = session;
          void foreground(attached)
            .catch(() => undefined)
            .then((job) => {
              if (attached.writer !== socket || this.sessions.get(workspaceId) !== attached) return;
              if (job && message.job !== job) return send(socket, { type: "confirm", job });
              return this.remove(workspaceId);
            })
            .catch((error) => console.error("WebShell close failed", error));
        }
      }
    });
  }

  async remove(workspaceId: string, idleOnly = false): Promise<void> {
    for (const [socket, id] of this.pending)
      if (id === workspaceId) {
        this.pending.delete(socket);
        end(socket, "Workspace closed");
      }
    const session = this.sessions.get(workspaceId);
    if (!session || session.stopping) return session?.stopping;
    if (idleOnly) {
      if (await foreground(session)) return;
      if (this.sessions.get(workspaceId) !== session || session.stopping) return;
    }
    const reason = this.closed ? "Server restarted" : "Shell closed";
    const notifyEnded = () => {
      for (const socket of session.viewers.keys()) end(socket, reason);
      session.viewers.clear();
    };
    session.stopping = stopTree(session, notifyEnded)
      .catch(async (error) => {
        // A missing process inventory must not leave the root shell running.
        session.pty.kill(windows ? undefined : "SIGKILL");
        await session.exited;
        throw error;
      })
      .finally(() => {
        notifyEnded();
        this.sessions.delete(workspaceId);
      });
    return session.stopping;
  }

  async close(): Promise<void> {
    this.closed = true;
    const ids = new Set([...this.sessions.keys(), ...this.pending.values()]);
    const results = await Promise.allSettled([...ids].map((id) => this.remove(id)));
    const errors = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason as unknown] : [],
    );
    if (errors.length) throw new AggregateError(errors, "WebShell shutdown failed");
  }
}
