import {
  createModels,
  InMemoryCredentialStore,
  isRetryableAssistantError,
  type Message,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { AgyReplay, model, REPLAY_TIMEOUT_MS } from "./helpers/agy-replay";
import { createAntigravityProvider } from "../../src/acp-provider/provider";
import { hostAgyOauthTokenPath } from "../../src/storage/host-paths";
import { classifyNetworkFailure } from "../../src/session/network-failure";
import { PiProviderAdapter } from "../../src/session/acp/adapter";
import { createReadTool } from "@earendil-works/pi-coding-agent";
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  unlinkSync,
  statSync,
  appendFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import type { SessionEntry, SessionHeader } from "@earendil-works/pi-coding-agent";
import { AntigravityRuntime } from "../../src/acp-provider/runtime";
import { AcpSessionStore } from "../../src/acp-provider/acp/session-store";
import { forkOrigin } from "../../src/acp-provider/acp/fork";
import snap from "../snap/agy-fork.json";

vi.setConfig({ testTimeout: REPLAY_TIMEOUT_MS });

const parent = snap.chunk.params.sessionId;
const child = snap.fork.result.sessionId;
const cwd = snap.request.params.cwd;
const author = "author";
const advisor = "advisor";
const user = { role: "user" as const, content: "author question", timestamp: 1 };
const question = { role: "user" as const, content: "advisor question", timestamp: 2 };
const piTool = (name: string) => ({ name, description: name, parameters: Type.Object({}) });

function bindingReasons(profile: string) {
  const dir = join(profile, "debug");
  return readdirSync(dir)
    .map((file) => {
      const log = readFileSync(join(dir, file), "utf8");
      expect(log).not.toContain(user.content);
      expect(log).not.toContain(parent);
      const bindings = log
        .trim()
        .split("\n")
        .map(
          (line) =>
            JSON.parse(line) as {
              event: string;
              reason: string;
              outcome: string;
              durationMs: number;
            },
        )
        .filter(({ event }) => event === "binding");
      expect(bindings).toHaveLength(1);
      const [record] = bindings;
      expect(record.durationMs).toBeGreaterThanOrEqual(0);
      return `${record.reason}:${record.outcome}`;
    })
    .sort();
}

it("records cold ACP setup once per process, including checkpoint replacements", async () => {
  const tape = new AgyReplay();
  const { layout } = tape;
  vi.stubEnv("PI_ANTIGRAVITY_ACP_DEBUG", "1");
  const runtime = new AntigravityRuntime(tape.connect, "yolo", new AcpSessionStore());
  const send = (messages: Message[]) =>
    runtime.stream(model, { messages }, { sessionId: author }).stream.result();
  try {
    runtime.setSessionCwd(author, cwd);
    const answer = await send([user]);
    expect(
      await runtime.summarizeWarmSession(
        model,
        author,
        [user, answer],
        1,
        "checkpoint",
        AbortSignal.timeout(5000),
      ),
    ).toMatchObject({ summary: "59" });
    await runtime.discoverModels();
    await runtime.summarizeFreshSession(
      model,
      cwd,
      "checkpoint",
      new AbortController().signal,
      runtime.continuationIdentity(author, [user, answer]),
    );
    const next = await send([user]);
    expect(next.stopReason, next.errorMessage).toBe("stop");
    await runtime.invalidateSession(author);
    const replacement = await send([user]);
    const messages: Message[] = [user, replacement];
    for (let i = 0; i < 2; i++) {
      tape.replies = i ? { "session/resume": ["error"] } : {};
      await runtime.closeSession(author);
      runtime.setSessionCwd(author, cwd);
      messages.push(question);
      const reply = await send(messages);
      expect(reply.stopReason, reply.errorMessage).toBe("stop");
      messages.push(reply);
    }
    tape.replies = { initialize: ["exit"] };
    await expect(runtime.discoverModels()).rejects.toThrow();
    expect(bindingReasons(layout.acpProfileDir)).toEqual([
      "checkpoint:ok",
      "discovery:error",
      "discovery:ok",
      "load:ok",
      "new:ok",
      "post-compaction:ok",
      "post-compaction:ok",
      "resume:ok",
    ]);
  } finally {
    await runtime.close();
  }
});

it("recycles the bridge on tool drift and rebuilds when native write authority changes", async () => {
  const tape = new AgyReplay();
  const runtime = new AntigravityRuntime(tape.connect, "yolo", new AcpSessionStore());
  const readTools = ["bash", "web_search", "fetch_content"];
  const cases = [
    { names: readTools, launches: 1, flag: "1" },
    { names: readTools, launches: 1, flag: "1" },
    { names: [...readTools, "write"], launches: 2, flag: undefined },
    { names: [...readTools, "edit"], launches: 3, flag: undefined },
    { names: [...readTools, "write", "edit"], launches: 4, flag: undefined },
    { names: readTools, launches: 5, flag: "1" },
    { names: [], launches: 6, flag: "1" },
  ];
  const messages: Message[] = [];
  try {
    runtime.setSessionCwd(author, cwd);
    for (const { names, launches, flag } of cases) {
      messages.push({ ...user, timestamp: messages.length });
      const answer = await runtime
        .stream(model, { messages, tools: names.map(piTool) }, { sessionId: author })
        .stream.result();
      expect(answer.stopReason, answer.errorMessage).toBe("stop");
      messages.push(answer);
      expect(tape.flags).toHaveLength(launches);
      expect(tape.flags.at(-1)).toBe(flag);
      expect(process.env.YAAT_READ_ONLY).toBeUndefined();
    }
    expect(tape.sessions).toHaveLength(3);
    expect(tape.requests.filter((r) => r.method === "session/resume")).toHaveLength(3);
  } finally {
    await runtime.close();
  }
});

function forkDatabase(layout: AgyReplay["layout"]) {
  mkdirSync(layout.acpConversationsDir, { recursive: true });
  mkdirSync(layout.acpProfileDir, { recursive: true });
  const db = new DatabaseSync(join(layout.acpConversationsDir, `${child}.db`));
  db.exec("CREATE TABLE steps(idx INTEGER); CREATE TABLE gen_metadata(idx INTEGER)");
  for (const step of snap.storage.steps) db.prepare("INSERT INTO steps VALUES (?)").run(step);
  for (const idx of snap.storage.gen_metadata)
    db.prepare("INSERT INTO gen_metadata VALUES (?)").run(idx);
  return db;
}

it("keeps edited history out of forks across later turns and restore", async () => {
  const tape = new AgyReplay();
  const store = new AcpSessionStore();
  const runtime = new AntigravityRuntime(tape.connect, "yolo", store);
  const messages: Message[] = [user];
  const send = () => runtime.stream(model, { messages }, { sessionId: author }).stream.result();
  try {
    runtime.setSessionCwd(author, cwd);
    const first = await send();
    messages.push({ ...first, content: [{ type: "text", text: "edited" }] }, question);
    const answer = await send();
    expect(answer.stopReason).toBe("stop");
    messages.push(answer, user);
    await runtime.closeSession(author);
    runtime.setSessionCwd(author, cwd);
    const next = await send();
    expect(next.stopReason).toBe("stop");
    runtime.settleForkAnchor(author, "leaf", next);
    expect(tape.sessions).toHaveLength(1);
    expect(store.get(author)?.anchors).toBeUndefined();
  } finally {
    await runtime.close();
  }
});

it.each(["error", "stop"])(
  "forks three Asides from the first clean turn after %s",
  async (reason) => {
    const tape = new AgyReplay();
    using _db = forkDatabase(tape.layout);
    const store = new AcpSessionStore();
    const runtime = new AntigravityRuntime(tape.connect, "yolo", store);
    const messages: Message[] = [user];
    const send = (signal?: AbortSignal) =>
      runtime
        .stream(
          model,
          { messages, tools: [createReadTool(tape.root)] },
          { sessionId: author, signal },
        )
        .stream.result();
    try {
      runtime.setSessionCwd(author, cwd);
      if (reason === "error") tape.replies = { "session/prompt": ["turn", "error"] };
      const first = await send();
      expect(first.stopReason).toBe("stop");
      messages.push(first, question);
      if (reason === "stop") tape.readFiles(["fact.txt"]);
      const controller = new AbortController();
      const interrupted = await send(controller.signal);
      expect(interrupted.stopReason).toBe(reason === "error" ? "error" : "toolUse");
      if (reason === "stop") controller.abort();
      messages.push(interrupted, { ...user, content: "resume" });
      const answer = await send();
      expect(answer.stopReason, answer.errorMessage).toBe("stop");
      runtime.settleForkAnchor(author, "leaf", answer);
      expect(store.get(author)?.anchors).toMatchObject([{ entryId: "leaf", messageId: "step-1" }]);
      messages.push(answer);
      expect(
        await runtime.summarizeWarmSession(
          model,
          author,
          messages,
          1,
          "checkpoint",
          AbortSignal.timeout(5000),
        ),
      ).toBeUndefined();
      vi.stubEnv("YAAT_READ_ONLY", "1");
      for (let i = 0; i < 3; i++) {
        const sessionId = advisor + i;
        runtime.setSessionCwd(sessionId, cwd, {
          sourceId: author,
          entryId: "leaf",
          timestamp: answer.timestamp,
        });
        const reply = await runtime
          .stream(model, { messages: [...messages, question] }, { sessionId })
          .stream.result();
        expect(reply.stopReason, reply.errorMessage).toBe("stop");
        expect(store.get(sessionId)?.inheritedThrough).toBe(0);
        expect(tape.prompts.at(-1)).not.toContain("resume");
        if (i === 0)
          expect(
            await runtime.summarizeWarmSession(
              model,
              sessionId,
              [...messages, question, reply],
              1,
              "checkpoint",
              AbortSignal.timeout(5000),
            ),
          ).toBeUndefined();
        await runtime.closeSession(sessionId);
      }
      expect(tape.sessions).toHaveLength(1);
      expect(tape.requests.filter((r) => r.method === "session/fork")).toHaveLength(3);
      // The recording repeats step-1. It cannot identify a later Pi entry.
      vi.stubEnv("YAAT_READ_ONLY", undefined);
      messages.push(question);
      const stale = await send();
      expect(stale.stopReason).toBe("stop");
      runtime.settleForkAnchor(author, "later", stale);
      expect(store.get(author)?.anchors).toMatchObject([{ entryId: "leaf", messageId: "step-1" }]);
    } finally {
      await runtime.close();
    }
  },
);

it.each([
  "warm",
  "fork auth",
  "restore auth",
  "checkpoint auth",
  "rejected",
  "unsupported",
  "credential",
  "model",
  "cwd",
  "missing",
  "ambiguous",
  "duplicate step",
  "edited",
  "unsettled",
  "writable",
  "wrong cut",
  "prompt error",
])("Aside fork: %s", async (which) => {
  const tape = new AgyReplay();
  const { layout } = tape;
  if (which === "warm" || which === "rejected") vi.stubEnv("PI_ANTIGRAVITY_ACP_DEBUG", "1");
  using db = forkDatabase(layout);
  if (which === "wrong cut") db.exec("INSERT INTO steps VALUES (2)");
  const store = new AcpSessionStore();
  if (which === "checkpoint auth") tape.replies = { "session/prompt": ["turn", "auth"] };
  const runtime = new AntigravityRuntime(tape.connect, "yolo", store);
  try {
    runtime.setSessionCwd(author, cwd);
    const answer = await runtime
      .stream(model, { messages: [user], tools: [piTool("write")] }, { sessionId: author })
      .stream.result();
    expect(answer.stopReason, answer.errorMessage).toBe("stop");
    if (which === "restore auth") tape.replies = { "session/resume": ["auth"] };
    if (which === "fork auth") tape.replies = { "session/fork": ["auth"] };
    if (which === "rejected") tape.replies = { "session/fork": ["error"] };
    if (which === "unsupported") tape.replies = { initialize: ["withoutFork"] };
    if (which === "restore auth") {
      await runtime.closeSession(author);
      runtime.setSessionCwd(author, cwd);
      const next = await runtime
        .stream(
          model,
          { messages: [user, answer, question], tools: [piTool("write")] },
          { sessionId: author },
        )
        .stream.result();
      expect(next.diagnostics?.[0].error?.code).toBe("auth");
      expect(tape.requests.at(-1)?.method).toBe("session/resume");
      return;
    }
    if (which === "checkpoint auth") {
      await expect(
        runtime.summarizeWarmSession(
          model,
          author,
          [user, answer],
          1,
          "checkpoint",
          AbortSignal.timeout(5000),
        ),
      ).rejects.toMatchObject({ code: "auth" });
      expect(tape.requests.filter((r) => r.method === "session/prompt")).toHaveLength(2);
      expect(tape.flags).toHaveLength(1);
      return;
    }
    if (which !== "unsettled") runtime.settleForkAnchor(author, "leaf", answer);
    const saved = store.get(author)!;
    if (which !== "unsettled")
      expect(saved.anchors?.[0]).toMatchObject({ entryId: "leaf", messageId: "step-1" });
    if (which === "credential") saved.credentialId = "agy-cli:other";
    if (which === "model") saved.acpModelId = "other";
    if (which === "cwd") saved.cwd = "/elsewhere";
    if (which === "missing") delete saved.anchors;
    if (which === "ambiguous") saved.anchors!.push(saved.anchors![0]);
    if (which === "duplicate step") saved.anchors!.push({ ...saved.anchors![0], entryId: "other" });
    store.save(saved);
    if (which !== "writable") vi.stubEnv("YAAT_READ_ONLY", "1");
    const header = {
      type: "session",
      version: 3,
      id: advisor,
      cwd,
      timestamp: "",
      yaatForkSourceId: author,
      yaatInheritedEndId: "label",
    } satisfies SessionHeader & Record<string, unknown>;
    const branch: SessionEntry[] = [
      { type: "message", id: "leaf", parentId: null, timestamp: "", message: answer },
      {
        type: "label",
        id: "label",
        parentId: "leaf",
        targetId: "leaf",
        label: "tag",
        timestamp: "",
      },
    ];
    runtime.setSessionCwd(
      advisor,
      cwd,
      forkOrigin({ getHeader: () => header, getBranch: () => branch }),
    );
    const send = () =>
      runtime
        .stream(
          model,
          {
            systemPrompt: "advisor instructions",
            tools: which === "writable" ? [piTool("edit")] : [],
            messages: [
              which === "edited" ? { ...user, content: "edited question" } : user,
              answer,
              question,
            ],
          },
          { sessionId: advisor },
        )
        .stream.result();
    if (which === "prompt error") {
      tape.replies = { "session/prompt": ["error"] };
      expect((await send()).stopReason).toBe("error");
      expect(JSON.stringify(tape.requests.at(-1)?.params.prompt)).not.toContain("author question");
    }
    const result = await send();
    if (which === "fork auth") {
      expect(result.diagnostics?.[0].error?.code).toBe("auth");
      expect(tape.requests.at(-1)?.method).toBe("session/fork");
      return;
    }
    expect(result.stopReason, result.errorMessage).toBe("stop");
    const forks = tape.requests.filter((r) => r.method === "session/fork");
    expect(forks).toHaveLength(
      ["warm", "rejected", "wrong cut", "prompt error"].includes(which) ? 1 : 0,
    );
    if (forks.length) expect(forks[0].params).toMatchObject(snap.request.params);
    expect(tape.sessions).toHaveLength(which === "warm" ? 1 : 2);
    const prompt = JSON.stringify(tape.requests.at(-1)?.params.prompt);
    expect(prompt).toContain("advisor instructions");
    expect(prompt).toContain("advisor question");
    expect(prompt.includes(which === "edited" ? "edited question" : "author question")).toBe(
      which !== "warm",
    );
    expect(tape.flags[0]).toBeUndefined();
    expect(tape.flags.slice(1)).toEqual(
      Array(tape.flags.length - 1).fill(which === "writable" ? undefined : "1"),
    );
    if (which === "warm")
      expect(bindingReasons(layout.acpProfileDir)).toEqual(["fork:ok", "new:ok"]);
    if (which === "rejected")
      expect(bindingReasons(layout.acpProfileDir)).toEqual(["fork:error", "new:ok", "new:ok"]);
    expect(store.get(advisor)?.inheritedThrough).toBe(which === "warm" ? 0 : undefined);
  } finally {
    await runtime.close();
  }
});

it.each([
  "warm",
  "switch",
  "closed switch",
  "logout",
  "malformed",
  "authentication",
  "missing CLI",
])("ACP credential boundary: %s", async (which) => {
  const tape = new AgyReplay();
  const { root, layout, binary: YAAT_AGY_BIN } = tape;
  const launches = YAAT_AGY_BIN + ".log";
  vi.stubEnv("HOME", root);
  vi.stubEnv("USERPROFILE", root);
  vi.stubEnv("YAAT_AGY_BIN", which === "missing CLI" ? join(root, "missing") : YAAT_AGY_BIN);
  vi.stubEnv("GEMINI_API_KEY", undefined);
  const host = hostAgyOauthTokenPath();
  mkdirSync(join(root, ".gemini", "antigravity-cli"), { recursive: true });
  const token = (email: string, access: string) =>
    JSON.stringify({
      id_token_email: email,
      token: { refresh_token: "fixture", access_token: access },
    });
  writeFileSync(host, token("a@example.test", "old"));
  if (which === "authentication") tape.replies = { "session/new": ["auth"] };
  const read = createReadTool(root);
  for (const name of ["first", "second"]) writeFileSync(join(root, name), name);
  tape.readFiles(["first", "second"]);
  const { runtime, provider } = createAntigravityProvider(
    new AntigravityRuntime(tape.connect, "yolo", new AcpSessionStore()),
  );
  const models = createModels({ credentials: new InMemoryCredentialStore() });
  models.setProvider(provider);
  const messages: Message[] = [user];
  const send = () =>
    models.completeSimple(
      model,
      {
        messages,
        tools: [read],
      },
      { sessionId: author },
    );
  const failure = (message: Awaited<ReturnType<typeof send>>, code: string) => {
    expect(message).toMatchObject({
      stopReason: "error",
      diagnostics: [{ type: "antigravity-acp:error", error: { code } }],
    });
    expect(isRetryableAssistantError(message)).toBe(false);
    expect(
      classifyNetworkFailure({
        backend: "pi",
        errorMessage: message.errorMessage,
        diagnostics: message.diagnostics,
      }),
    ).toBe("not-transient");
  };
  try {
    const first = await send();
    if (which === "authentication" || which === "missing CLI") {
      failure(first, which === "authentication" ? "auth" : "spawn");
      if (which === "authentication") {
        const diagnosis = new PiProviderAdapter().diagnose(first.errorMessage!, first.diagnostics);
        expect(diagnosis.content).toContain("Authentication required");
        expect(diagnosis.content).toContain("network");
      }
      return;
    }
    expect(first.stopReason, first.errorMessage).toBe("toolUse");
    const copy = join(layout.acpGeminiDir, "antigravity-acp", "antigravity-oauth-token");
    const refreshed = token("a@example.test", "refreshed");
    writeFileSync(copy, refreshed);
    const before = statSync(copy);
    if (which === "closed switch") await runtime.closeSession(author);
    if (which.endsWith("switch")) writeFileSync(host, token("b@example.test", "new"));
    if (which === "logout") unlinkSync(host);
    if (which === "malformed") writeFileSync(host, "{");
    if (process.platform !== "win32") appendFileSync(YAAT_AGY_BIN, "# changed\n");
    const resume = async (slice: typeof first, file: string) => {
      const call = slice.content.find((block) => block.type === "toolCall")!;
      expect(call.arguments).toEqual({ path: file });
      const output = await read.execute(call.id, { path: file });
      messages.push(slice, {
        role: "toolResult",
        toolCallId: call.id,
        toolName: read.name,
        content: output.content,
        isError: false,
        timestamp: 2,
      });
      if (which.endsWith("switch")) {
        expect(() => runtime.continuationIdentity(author, messages)).toThrow("account changed");
        await expect(
          runtime.summarizeWarmSession(
            model,
            author,
            messages,
            1,
            "checkpoint",
            AbortSignal.timeout(5000),
          ),
        ).rejects.toThrow("account changed");
      }
      return send();
    };
    const second = await resume(first, "first");
    if (which === "warm") {
      expect(second.stopReason, second.errorMessage).toBe("toolUse");
      const last = await resume(second, "second");
      expect(last.stopReason, last.errorMessage).toBe("stop");
      messages.push(last, question);
      expect((await send()).stopReason).toBe("stop");
      expect(tape.results).toMatchObject(
        ["first", "second"].map((text) => ({ content: [{ text }] })),
      );
    } else {
      failure(second, "auth");
      expect(second.errorMessage).toContain(
        which.endsWith("switch") ? "account changed" : "Run agy login",
      );
      // The supervisor can terminate before the HTTP error reaches the
      // caller. No successful result may cross the credential boundary.
      expect(tape.connections[0].process.alive).toBe(false);
      for (const result of tape.results) expect(result).toMatchObject({ isError: true });
      if (which !== "closed switch") expect(runtime.getActiveAcpSessionId(author)).toBeUndefined();
      expect(tape.requests.filter((r) => r.method === "session/prompt")).toHaveLength(1);
    }
    expect(tape.flags).toHaveLength(1);
    expect(readFileSync(copy, "utf8")).toBe(refreshed);
    expect(statSync(copy)).toMatchObject({ ino: before.ino, mtimeMs: before.mtimeMs });
    if (process.platform !== "win32") expect(readFileSync(launches, "utf8")).toBe("--version\n");
  } finally {
    await runtime.close();
  }
});

it("preserves the saved cursor on overflow and can still send a warm delta", async () => {
  const tape = new AgyReplay();
  const store = new AcpSessionStore();
  const runtime = new AntigravityRuntime(tape.connect, "yolo", store);
  const messages: Message[] = [];
  const send = (systemPrompt = "original") =>
    runtime.stream(model, { systemPrompt, messages }, { sessionId: author }).stream.result();
  try {
    for (const prefix of ["first", "second"]) {
      messages.push({ ...user, content: prefix + "a".repeat(100_000) });
      messages.push(await send());
    }
    const cursor = store.get(author)!;
    expect(cursor.cursor?.count).toBeGreaterThan(0);
    messages.push(question);
    expect((await send("changed")).diagnostics?.[0].error?.code).toBe("overflow");
    expect(store.get(author)).toEqual(cursor);
    expect(tape.connections).toHaveLength(1);
    const result = await send();
    expect(result.stopReason).toBe("stop");
    expect(tape.prompts.at(-1)).toBe(question.content);
  } finally {
    await runtime.close();
  }
});

it("resumes a changed bridge on the same ID and preserves the cursor on transport failure", async () => {
  const tape = new AgyReplay();
  const store = new AcpSessionStore();
  const runtime = new AntigravityRuntime(tape.connect, "yolo", store);
  const messages: Message[] = [user];
  const send = (description: string) =>
    runtime
      .stream(
        model,
        { messages, tools: [{ ...piTool("read"), description }] },
        { sessionId: author },
      )
      .stream.result();
  try {
    messages.push(await send("original"), question);
    const before = store.get(author);
    tape.replies = { "session/resume": ["exit"] };
    expect((await send("edited")).stopReason).toBe("error");
    expect(store.get(author)).toEqual(before);
    messages.push(await send("edited"), user);
    tape.replies = { "session/resume": ["error"] };
    expect((await send("changed again")).stopReason).toBe("stop");
    expect(tape.sessions).toHaveLength(1);
    expect(
      tape.requests.filter((r) => r.method === "session/resume").map((r) => r.params.sessionId),
    ).toEqual([parent, parent, parent]);
    expect(tape.requests.find((r) => r.method === "session/load")?.params.sessionId).toBe(parent);
    expect(tape.prompts).toEqual([user.content, question.content, user.content]);
    expect(
      tape.connections
        .at(-1)
        ?.getSessionState(parent)
        .configOptions?.map((o) => [o.id, o.currentValue]),
    ).toEqual(snap.fork.result.configOptions.map((o) => [o.id, o.currentValue]));
  } finally {
    await runtime.close();
  }
});

it("retains ownership without trusting an unversioned cursor", async () => {
  const tape = new AgyReplay(),
    store = new AcpSessionStore();
  const runtime = new AntigravityRuntime(tape.connect, "yolo", store);
  const send = (messages: Message[]) =>
    runtime.stream(model, { messages }, { sessionId: author }).stream.result();
  try {
    const answer = await send([user]);
    runtime.settleForkAnchor(author, "leaf", answer);
    await runtime.closeSession(author);
    const legacy = store.get(author)!;
    delete legacy.cursorVersion;
    legacy.inheritedThrough = 7;
    store.save(legacy);
    store.save({ ...legacy, piSessionId: advisor, acpSessionId: child, cursorVersion: 2 });
    store.remove(advisor, child);
    expect(store.get(author)).toEqual(legacy);
    expect(store.forkParent(author)).toBeUndefined();
    expect(
      await runtime.summarizeWarmSession(
        model,
        author,
        [user, answer],
        1,
        "checkpoint",
        AbortSignal.timeout(5000),
      ),
    ).toBeUndefined();
    expect((await send([user, answer, question])).stopReason).toBe("stop");
    expect(tape.sessions).toHaveLength(2);
    expect(store.get(author)?.cursorVersion).toBe(2);
  } finally {
    await runtime.close();
  }
});

it("defers section changes through a parked call and acknowledges the checkpoint only after dispatch", async () => {
  const tape = new AgyReplay(),
    store = new AcpSessionStore();
  const runtime = new AntigravityRuntime(tape.connect, "yolo", store);
  const messages: Message[] = [
    { role: "system", timestamp: 0, content: "", sections: { agent_team_panel: "panel amber" } },
    user,
  ];
  const read = createReadTool(tape.root);
  const send = () =>
    runtime.stream(model, { messages, tools: [read] }, { sessionId: author }).stream.result();
  try {
    writeFileSync(join(tape.root, "fact.txt"), "violet");
    tape.readFiles(["fact.txt"]);
    const pending = await send();
    const call = pending.content.find((c) => c.type === "toolCall")!;
    const result = await read.execute(call.id, { path: "fact.txt" });
    messages.push(
      pending,
      { role: "system", timestamp: 1, content: "", sections: { skills: "one" } },
      {
        role: "toolResult",
        toolCallId: call.id,
        toolName: call.name,
        content: result.content,
        isError: false,
        timestamp: 2,
      },
    );
    read.description += " (updated)";
    const answer = await send();
    expect(answer.stopReason, answer.errorMessage).toBe("stop");
    expect(tape.prompts).toHaveLength(1);
    const file = tape.layout.acpTranscriptFile(parent);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '{"type":"CHECKPOINT"}\n');
    messages.push(
      answer,
      { role: "system", timestamp: 3, content: "", sections: { project_context: "two" } },
      { ...question, content: "界".repeat(60000) },
    );
    expect((await send()).diagnostics?.[0].error?.code).toBe("invalid_input");
    messages.pop();
    messages.push(question);
    const reply = await send();
    expect(reply.stopReason, reply.errorMessage).toBe("stop");
    const prompt = tape.prompts.at(-1)!;
    for (const text of ["panel amber", "one", "two", question.content])
      expect(prompt).toContain(text);
    expect(readFileSync(tape.layout.acpSessionRegistry, "utf8")).not.toContain("panel amber");
    expect(tape.results).toHaveLength(1);
    expect(tape.sessions).toHaveLength(1);
    expect(tape.requests.filter((r) => r.method === "session/resume")).toHaveLength(1);
    await runtime.closeSession(author);
    messages.push(reply, user);
    expect((await send()).stopReason).toBe("stop");
    expect(tape.prompts.at(-1)).toBe(user.content);
  } finally {
    await runtime.close();
  }
});

it("reasserts reverted sections after an interrupted instruction update", async () => {
  const tape = new AgyReplay();
  const runtime = new AntigravityRuntime(tape.connect, "yolo", new AcpSessionStore());
  const section = (value: string): Message => ({
    role: "system",
    timestamp: 0,
    content: "",
    sections: { skills: value },
  });
  const messages: Message[] = [section("original"), user];
  const send = () => runtime.stream(model, { messages }, { sessionId: author }).stream.result();
  try {
    tape.replies = { "session/prompt": ["turn", "error", "turn"] };
    messages.push(await send(), section("changed"), question);
    const failed = await send();
    expect(failed.stopReason).toBe("error");
    messages.push(failed, section("original"), user);
    expect((await send()).stopReason).toBe("stop");
    expect(tape.prompts.at(-1)).toContain("original");
    expect(tape.sessions).toHaveLength(1);
  } finally {
    await runtime.close();
  }
});

it.each([true, false])(
  "restores a parked prefix without certifying an unfinished turn (first=%s)",
  async (first) => {
    const tape = new AgyReplay(),
      store = new AcpSessionStore();
    const runtime = new AntigravityRuntime(tape.connect, "yolo", store);
    const read = createReadTool(tape.root);
    const messages: Message[] = [user];
    const send = () =>
      runtime.stream(model, { messages, tools: [read] }, { sessionId: author }).stream.result();
    try {
      if (!first) messages.push(await send(), question);
      writeFileSync(join(tape.root, "fact.txt"), "violet");
      tape.readFiles(["fact.txt", "fact.txt"]);
      const pending = await send();
      const call = pending.content.find((c) => c.type === "toolCall")!;
      const result = await read.execute(call.id, { path: "fact.txt" });
      messages.push(pending, {
        role: "toolResult",
        toolCallId: call.id,
        toolName: call.name,
        content: result.content,
        isError: false,
        timestamp: 2,
      });
      const next = await send();
      expect(next.stopReason).toBe("toolUse");
      const interrupted = store.get(author)!;
      await runtime.closeSession(author);
      // Recover the file as it stood while the second native call was parked.
      store.save(interrupted);
      messages.push(next, { ...question, content: "resume after interruption" });
      const answer = await send();
      expect(answer.stopReason, answer.errorMessage).toBe("stop");
      expect(tape.sessions).toHaveLength(1);
      expect(tape.prompts.at(-1)).not.toContain(user.content);
      expect(
        await runtime.summarizeWarmSession(
          model,
          author,
          [...messages, answer],
          1,
          "checkpoint",
          AbortSignal.timeout(5000),
        ),
      ).toBeUndefined();
    } finally {
      await runtime.close();
    }
  },
);
