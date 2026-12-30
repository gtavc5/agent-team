// Record a snap fixture against the real backend: runs the fixture's steps
// (service/tests/snap/<backend>/<name>.ts) and writes the raw SDK frames,
// interleaved with step markers, to <name>.jsonl next to it.
//
// Usage: npm run capture -- codex <name...>
//
// Every run is a real session on the user's account. Bursts of sessions
// risk an account ban: at most a few fixtures per run, one at a time, with
// a pause between them. Never loop this.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  panelContext,
  panelInvocation,
  panelInvoke,
  resumedPanelInstructions,
} from "../../service/src/session/codex-panel.ts";
import { codexBinary } from "../../service/src/config/codex-binary.ts";
import { codexContextWindow, codexModelId } from "../../service/src/config/presets.ts";
import {
  AppServerClient,
  spawnAppServer,
  type Transport,
} from "../../service/src/session/codex-rpc.ts";
import {
  type Entry,
  type Fixture,
  type Header,
  type Step,
  DEFAULT_MODEL,
  RECORD_CWD,
  resolveToolReply,
  tapeTrim,
} from "../../service/tests/snap/fixture.ts";
import { parseJsonl, writeJsonl } from "./capture-io.ts";
import { capturePi } from "./capture-pi.ts";
import { sanitizePairedCodexCapture } from "./codex-paired-sanitize.ts";
import { REPO_ROOT as ROOT } from "./script-paths.mjs";

const SNAP = path.join(ROOT, "service", "tests", "snap");
const PAUSE_MS = 30_000;
const MAX_PER_RUN = 4;
// A request can hang ~2 min before the CLI times it out and retries.
const STEP_DEADLINE_MS = 300_000;

class Tape {
  entries: Entry[] = [];
  readonly startedAtMs = Date.now();
  constructor(private readonly paired: boolean) {}
  add(e: Omit<Entry, "t">): void {
    this.entries.push({ t: Date.now() - this.startedAtMs, ...e } as Entry);
  }
  sent(m: unknown): void {
    this.add({ sent: this.paired ? structuredClone(m) : tapeTrim(m) });
  }
  frame(f: unknown): void {
    this.add({ frame: this.paired ? structuredClone(f) : tapeTrim(redact(f)) });
  }
}

// What a non-paired recording must not carry: the account's identity and the machine's.
const REDACT = new Set([
  "email",
  "accountId",
  "installationId",
  "serverName",
  "codexHome",
  "instructionSources",
]);
function redact(v: unknown): unknown {
  if (typeof v === "string") return v.replaceAll(os.homedir(), "<home>");
  if (Array.isArray(v)) return v.map(redact);
  if (v && typeof v === "object") {
    const o: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) o[k] = REDACT.has(k) ? "<redacted>" : redact(val);
    return o;
  }
  return v;
}

// The session's own connection to `codex app-server`, every line both ways
// on the tape.
function tapedAppServer(tape: Tape, cwd: string, args: string[], ended: () => boolean): Transport {
  const t = spawnAppServer({ cwd, args });
  return {
    write: (m) => {
      tape.sent(m);
      t.write(m);
    },
    onMessage: (cb) =>
      t.onMessage((m) => {
        tape.frame(m);
        cb(m);
      }),
    onClose: (cb) =>
      t.onClose((reason) => {
        if (!ended()) tape.add({ error: reason });
        tape.add({ close: true });
        cb(reason);
      }),
    close: () => t.close(),
  };
}

function matchesArgs(args: Record<string, unknown>, pattern: Record<string, unknown>): boolean {
  return Object.entries(pattern).every(([k, v]) => args[k] === v);
}

interface ThreadOpenMeta {
  op: "start" | "resume";
  threadId: string;
  path: string | null;
  model: string | null;
  modelProvider: string | null;
}

function codexDriver(
  tape: Tape,
  initialModel: string,
  fixture: Fixture,
  cwd: string,
  api?: { url: string },
) {
  const version = execFileSync(codexBinary(), ["--version"], { encoding: "utf-8" }).trim();
  // The stand-in is a provider of its own, whatever the user's config.toml
  // picks; the ChatGPT login still signs its requests.
  const args = api
    ? [
        "-c",
        'model_provider="capture"',
        "-c",
        `model_providers.capture={ name = "capture", base_url = "${api.url}", wire_api = "responses", requires_openai_auth = true, supports_websockets = false }`,
      ]
    : [];
  let tools = fixture.tools ?? [];
  let instructions = fixture.instructions ?? "Panel tools of a recorded fixture.";
  let changed = false;
  const refresh = fixture.steps.some((step) => step.op === "panelTools");
  const namespaces = new Map<string, typeof tools>();
  for (const t of tools) {
    if (!t.namespace) continue;
    namespaces.set(t.namespace, [...(namespaces.get(t.namespace) ?? []), t]);
  }
  const spec = (t: (typeof tools)[number]) => ({
    type: "function",
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema,
    ...(t.deferLoading && { deferLoading: true }),
  });
  const dynamicTools = [
    ...tools.filter((t) => !t.namespace).map(spec),
    ...[...namespaces].map(([name, ts]) => ({
      type: "namespace",
      name,
      description:
        name === "panel"
          ? "The agent-team panel: its projects, sessions and board."
          : `The ${name} tools.`,
      tools: [...ts.map(spec), ...(refresh && name === "panel" ? [panelInvoke] : [])],
    })),
  ];

  let activeModel = initialModel;
  let activeEffort: string | undefined = fixture.effort ?? "low";
  let launchedKey: string | null = null;
  let server: { client: AppServerClient; closed: Promise<void>; ended: boolean } | null = null;
  let threadId: string | null = null;
  let threadPath: string | null = null;
  const threadOpens: ThreadOpenMeta[] = [];
  let turnId: string | null = null;
  let completed = 0;
  let steers = 0;
  let lastAt = Date.now();
  let seen: string[] = [];
  const peerWaiters: Array<{
    toolName: string;
    namespace: string | null;
    peerArgMatch: Record<string, unknown>;
    resolve: () => void;
  }> = [];

  const launchKey = () => JSON.stringify(codexContextWindow(activeModel));

  const threadParams = () => {
    const window = codexContextWindow(activeModel);
    return {
      cwd,
      model: codexModelId(activeModel),
      sandbox: "danger-full-access",
      approvalPolicy: "never",
      serviceTier: "default",
      config: {
        ...(window && { model_context_window: window }),
        "features.apps": false,
        "features.sleep_tool": false,
      },
      ...((tools.length || refresh) && {
        developerInstructions:
          refresh && threadId
            ? resumedPanelInstructions(
                instructions,
                tools.map((t) => t.name),
              )
            : instructions,
      }),
      ...fixture.options,
    };
  };

  const onNotification = (method: string, p: Record<string, unknown>) => {
    lastAt = Date.now();
    seen.push(JSON.stringify({ method, params: p }));
    // A subagent's turns run on threads of their own.
    if (p.threadId !== threadId) return;
    if (method === "turn/started") turnId = (p.turn as { id: string }).id;
    if (method === "turn/completed") {
      turnId = null;
      completed++;
    }
  };
  const onRequest = async (method: string, p: Record<string, unknown>): Promise<unknown> => {
    lastAt = Date.now();
    seen.push(JSON.stringify({ method, params: p }));
    if (method !== "item/tool/call") {
      throw new Error(`the recorder does not handle ${method}`);
    }
    const call = panelInvocation(String(p.tool), p.arguments);
    const tool = tools.find(
      (t) =>
        p.threadId === threadId &&
        t.name === call?.name &&
        (t.namespace ?? null) === (p.namespace ?? null),
    );
    const toolArgs =
      call?.args && typeof call.args === "object" && !Array.isArray(call.args)
        ? (call.args as Record<string, unknown>)
        : {};

    if (tool?.reversePair) {
      const isPeer = matchesArgs(toolArgs, tool.reversePair.peerArgMatch);
      const shouldWait =
        !isPeer && (!tool.reversePair.argMatch || matchesArgs(toolArgs, tool.reversePair.argMatch));
      if (shouldWait) {
        const timeoutMs = tool.reversePair.timeoutMs ?? 250;
        await new Promise<void>((resolve) => {
          const waiter = {
            toolName: tool.name,
            namespace: tool.namespace ?? null,
            peerArgMatch: tool.reversePair!.peerArgMatch,
            resolve: () => {
              clearTimeout(timer);
              const idx = peerWaiters.indexOf(waiter);
              if (idx >= 0) peerWaiters.splice(idx, 1);
              resolve();
            },
          };
          const timer = setTimeout(waiter.resolve, timeoutMs);
          peerWaiters.push(waiter);
        });
      }
    }
    if (tool?.delayMs && tool.delayMs > 0) {
      await sleep(tool.delayMs);
    }

    const reply = tool
      ? call?.describe
        ? {
            text: JSON.stringify({ description: tool.description, inputSchema: tool.inputSchema }),
            success: true,
          }
        : resolveToolReply(tool, toolArgs)
      : {
          text: `${call?.name ?? String(p.tool)} is not available to this session.`,
          success: false,
        };

    if (tool) {
      for (const waiter of [...peerWaiters]) {
        if (
          waiter.toolName === tool.name &&
          waiter.namespace === (tool.namespace ?? null) &&
          matchesArgs(toolArgs, waiter.peerArgMatch)
        ) {
          setTimeout(waiter.resolve, 5);
        }
      }
    }

    return {
      contentItems: [{ type: "inputText", text: reply.text }],
      success: reply.success,
    };
  };

  const end = async () => {
    const s = server;
    if (!s) return;
    s.ended = true;
    s.client.close();
    await s.closed;
  };

  const ensure = async (): Promise<AppServerClient> => {
    const key = launchKey();
    if (server && launchedKey !== key) await end();
    if (server) return server.client;
    let close!: () => void;
    const s = {
      client: null as unknown as AppServerClient,
      closed: new Promise<void>((r) => (close = r)),
      ended: false,
    };
    s.client = new AppServerClient(
      tapedAppServer(tape, cwd, args, () => s.ended),
      {
        notification: onNotification,
        request: onRequest,
        close: () => {
          if (server === s) server = null;
          turnId = null;
          close();
        },
      },
    );
    server = s;
    await s.client.initialize();
    const isResume = threadId !== null;
    const res = isResume
      ? await s.client.request<{
          thread: { id: string; path?: string | null };
          model?: string | null;
          modelProvider?: string | null;
        }>("thread/resume", {
          threadId,
          ...threadParams(),
          excludeTurns: true,
        })
      : await s.client.request<{
          thread: { id: string; path?: string | null };
          model?: string | null;
          modelProvider?: string | null;
        }>("thread/start", {
          ...threadParams(),
          ...(tools.length && {
            dynamicTools,
          }),
        });
    if (isResume && res.thread.id !== threadId) {
      throw new Error(`thread/resume changed threadId (${threadId} -> ${res.thread.id})`);
    }
    threadId = res.thread.id;
    if (res.thread.path) threadPath = res.thread.path;
    threadOpens.push({
      op: isResume ? "resume" : "start",
      threadId: res.thread.id,
      path: res.thread.path ?? null,
      model: res.model ?? null,
      modelProvider: res.modelProvider ?? null,
    });
    launchedKey = key;
    return s.client;
  };

  return {
    setPanelTools(step: Extract<Step, { op: "panelTools" }>) {
      tools = step.tools;
      instructions = step.instructions;
      changed = true;
    },
    async send(text: string) {
      const client = await ensure();
      const input = [{ type: "text", text, text_elements: [] }];
      seen = [];
      if (turnId) {
        await client.request("turn/steer", {
          threadId,
          input,
          expectedTurnId: turnId,
          clientUserMessageId: `steer-${++steers}`,
        });
        return;
      }
      completed = 0;
      const res = await client.request<{ turn: { id: string } }>("turn/start", {
        threadId,
        input,
        ...(changed && {
          additionalContext: panelContext(
            instructions,
            tools.map((t) => t.name),
          ),
        }),
        model: codexModelId(activeModel),
        summary: "detailed",
        ...(activeEffort && { effort: activeEffort }),
        serviceTier: "default",
      });
      changed = false;
      if (completed === 0) turnId = res.turn.id;
    },
    async wait(until: Extract<Step, { op: "wait" }>["for"]) {
      if (typeof until === "number") return sleep(until);
      const deadline = Date.now() + STEP_DEADLINE_MS;
      while (Date.now() < deadline) {
        const quiet = Date.now() - lastAt;
        if (typeof until === "object" && seen.some((f) => f.includes(until.frame))) return;
        if (until === "result" && completed > 0 && !turnId && quiet > 300) return;
        if (until === "idle" && completed > 0 && !turnId && quiet > 4000) return;
        if (!server && typeof until !== "object") return;
        await sleep(200);
      }
      throw new Error(`wait(${JSON.stringify(until)}) timed out`);
    },
    end,
    async abort() {
      if (server && turnId) await server.client.request("turn/interrupt", { threadId, turnId });
    },
    async interrupt() {
      if (!server || !turnId) return tape.add({ control: { op: "interrupt", error: "no turn" } });
      await server.client.request("turn/interrupt", { threadId, turnId });
    },
    async compact() {
      const client = await ensure();
      completed = 0;
      await client.request("thread/compact/start", { threadId });
    },
    setModel(model: string, effort?: string) {
      activeModel = model;
      activeEffort = effort;
    },
    setEffort(level: string) {
      activeEffort = level;
    },
    getThreadMeta: () => ({ threadId, threadPath, threadOpens }),
    cli: version,
  };
}

// Refuses every Responses request as a spent Codex limit does: a 429 whose
// body names usage_limit_reached, with the x-codex-* rate-limit headers
// (names from the codex binary; the body's fields are the documented ones,
// not seen from the real backend).
async function codexUsageLimitApi(): Promise<{ url: string; close(): void }> {
  const resetsAt = Math.ceil(Date.now() / 600_000) * 600 + 1800;
  const server = http.createServer((req, res) => {
    console.log(`api: ${req.method} ${req.url}`);
    req.resume();
    req.on("end", () => {
      res.writeHead(429, {
        "content-type": "application/json",
        "x-codex-primary-used-percent": "100",
        "x-codex-primary-window-minutes": "300",
        "x-codex-primary-reset-at": String(resetsAt),
        "x-codex-secondary-used-percent": "41",
        "x-codex-secondary-window-minutes": "10080",
        "x-codex-secondary-reset-at": String(resetsAt + 6 * 86400),
      });
      res.end(
        JSON.stringify({
          error: {
            type: "usage_limit_reached",
            message: "The usage limit has been reached",
            plan_type: "pro",
            resets_at: resetsAt,
            resets_in_seconds: resetsAt - Math.floor(Date.now() / 1000),
          },
        }),
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}`, close: () => server.close() };
}

// --- run --------------------------------------------------------------------

function materialize(cwd: string, files: Fixture["files"]): void {
  fs.mkdirSync(cwd, { recursive: true });
  for (const [rel, content] of Object.entries(files ?? {})) {
    const file = path.join(cwd, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (typeof content === "string") fs.writeFileSync(file, content);
    else fs.writeFileSync(file, Buffer.from(content.base64, "base64"));
  }
}

function makePrivateDir(prefix: string): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  fs.chmodSync(dir, 0o700);
  if (dir === ROOT || dir.startsWith(ROOT + path.sep)) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw new Error(`Refusing to create private capture dir inside repository: ${dir}`);
  }
  return dir;
}

async function readVerifiedRollout(threadId: string, threadPath: string): Promise<unknown[]> {
  let prevSize = -1;
  for (let i = 0; i < 10; i++) {
    await sleep(150);
    if (fs.existsSync(threadPath)) {
      const size = fs.statSync(threadPath).size;
      if (size > 0 && size === prevSize) break;
      prevSize = size;
    }
  }
  if (!fs.existsSync(threadPath)) {
    throw new Error(`Paired rollout file not found at ${threadPath}`);
  }
  const base = path.basename(threadPath);
  const match = /^rollout-(?:[\dT-]+-)?([0-9a-f-]{36})\.jsonl$/i.exec(base);
  if (!match || match[1] !== threadId) {
    throw new Error(`Rollout filename UUID mismatch: ${base} vs ${threadId}`);
  }
  const lines = parseJsonl<Record<string, unknown>>(fs.readFileSync(threadPath, "utf8"));
  const first = lines[0];
  const firstPayload =
    first && typeof first.payload === "object" ? (first.payload as Record<string, unknown>) : null;
  if (first?.type !== "session_meta" || firstPayload?.id !== threadId) {
    throw new Error(`Rollout first line session_meta.payload.id mismatch (expected ${threadId})`);
  }
  return lines;
}

async function record(name: string): Promise<void> {
  const backend = "codex";
  const file = path.join(SNAP, backend, `${name}.ts`);
  const fixture = ((await import(file)) as { default: Fixture }).default;
  const model = fixture.model ?? DEFAULT_MODEL[backend];
  const paired = fixture.pairedRollout === true;
  const cwd = paired ? makePrivateDir("yaat-codex-cwd-") : RECORD_CWD;
  const rawDir = paired ? makePrivateDir("yaat-codex-raw-") : null;
  materialize(cwd, fixture.files);
  const tape = new Tape(paired);
  const api = fixture.api === "usage-limit" ? await codexUsageLimitApi() : undefined;
  const driver = codexDriver(tape, model, fixture, cwd, api);
  const run = async (step: Step) => {
    switch (step.op) {
      case "send":
        return driver.send(step.text);
      case "wait":
        return driver.wait(step.for);
      case "end":
        return driver.end();
      case "abort":
        return driver.abort();
      case "interrupt":
        return driver.interrupt();
      case "compact":
        return driver.compact();
      case "panelTools":
        return driver.setPanelTools(step);
      case "model":
        return driver.setModel(step.model, step.effort);
      case "effort":
        return driver.setEffort(step.level);
    }
  };
  let failure: Error | undefined;
  try {
    for (const [i, step] of fixture.steps.entries()) {
      tape.add({ step: { i, ...step } });
      await run(step);
    }
  } catch (e) {
    failure = e instanceof Error ? e : new Error(JSON.stringify(e));
    tape.add({ error: failure.message });
  }
  try {
    await driver.end();
  } catch (e) {
    failure ??= e instanceof Error ? e : new Error(JSON.stringify(e));
    tape.add({ error: failure.message });
  }
  api?.close();
  const header: Header = {
    backend,
    fixture: name,
    description: fixture.description,
    model,
    cli: driver.cli,
    recordedAt: new Date().toISOString(),
  };

  if (paired) {
    try {
      const { threadId, threadPath, threadOpens } = driver.getThreadMeta();
      if (failure) throw failure;
      if (!threadId || !threadPath) {
        throw new Error("Paired capture missing threadId or thread.path");
      }
      const rolloutLines = await readVerifiedRollout(threadId, threadPath);
      const rawTypes = new Map<string, number>();
      const compactionKeys: Array<{ type: string; keys: string[] }> = [];
      for (const row of rolloutLines) {
        if (!row || typeof row !== "object") continue;
        const r = row as Record<string, unknown>;
        const p =
          r.payload && typeof r.payload === "object"
            ? (r.payload as Record<string, unknown>)
            : null;
        const rowType = typeof r.type === "string" ? r.type : "?";
        const payloadType = typeof p?.type === "string" ? p.type : "?";
        const tag =
          rowType === "event_msg" || rowType === "response_item"
            ? `${rowType}.${payloadType}`
            : rowType;
        rawTypes.set(tag, (rawTypes.get(tag) ?? 0) + 1);
        if (r.type === "compacted" || p?.type === "context_compacted") {
          compactionKeys.push({ type: tag, keys: p ? Object.keys(p).sort() : [] });
        }
      }
      console.log("raw rollout row types:", Object.fromEntries([...rawTypes].sort()));
      if (compactionKeys.length) console.log("raw compaction rows:", compactionKeys);
      const sanitized = sanitizePairedCodexCapture({
        rpcEntries: tape.entries,
        rolloutLines,
        header,
        anchorMs: tape.startedAtMs,
        cwd,
        hostHints: {
          homedir: os.homedir(),
          tmpdir: os.tmpdir(),
          username: os.userInfo().username,
        },
      });
      const rpcOut = path.join(SNAP, backend, `${name}.jsonl`);
      const rolloutOut = path.join(SNAP, backend, `${name}.rollout.jsonl`);
      writeJsonl(rpcOut, [{ header: sanitized.header }, ...sanitized.rpcEntries]);
      writeJsonl(rolloutOut, sanitized.rolloutLines);
      console.log(
        `${backend}/${name}: ${sanitized.rpcEntries.length} rpc entries -> ${path.relative(ROOT, rpcOut)}, ${sanitized.rolloutLines.length} rollout rows -> ${path.relative(ROOT, rolloutOut)} (opens=${threadOpens.length})`,
      );
      fs.rmSync(rawDir!, { recursive: true, force: true });
    } catch (e) {
      const err = e instanceof Error ? e : new Error(JSON.stringify(e));
      const dumpOut = path.join(rawDir!, `${name}.failed.rpc.jsonl`);
      writeJsonl(dumpOut, [{ header, startedAtMs: tape.startedAtMs }, ...tape.entries], {
        mode: 0o600,
      });
      const { threadPath } = driver.getThreadMeta();
      if (threadPath && fs.existsSync(threadPath)) {
        const rawRolloutOut = path.join(rawDir!, `${name}.failed.rollout.jsonl`);
        fs.copyFileSync(threadPath, rawRolloutOut);
        fs.chmodSync(rawRolloutOut, 0o600);
      }
      console.error(`Paired capture failed; raw private dump saved to ${dumpOut}`);
      throw err;
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
    return;
  }

  // A non-paired failed run still leaves its tape (as <name>.failed.jsonl), so the
  // session it cost is not wasted.
  const out = path.join(SNAP, backend, failure ? `${name}.failed.jsonl` : `${name}.jsonl`);
  writeJsonl(out, [{ header }, ...tape.entries]);
  console.log(`${backend}/${name}: ${tape.entries.length} entries -> ${path.relative(ROOT, out)}`);
  if (failure) throw failure;
}

const [backend, ...names] = process.argv.slice(2);
if (backend === "pi") {
  await capturePi(names, SNAP);
  process.exit(0);
}
if (backend !== "codex" || names.length === 0) {
  console.error("usage: npm run capture -- codex <name...>");
  process.exit(2);
}
if (names.length > MAX_PER_RUN) {
  console.error(`too many fixtures (${names.length}); record at most ${MAX_PER_RUN} per run`);
  process.exit(2);
}
for (const [i, name] of names.entries()) {
  if (i > 0) {
    console.log(`pausing ${PAUSE_MS / 1000}s before ${name}`);
    await sleep(PAUSE_MS);
  }
  await record(name);
}
process.exit(0);
