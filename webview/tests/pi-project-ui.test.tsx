import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render } from "@testing-library/react";
import { MessageItem, StepGroup } from "../src/chat/messages";
import { reachable } from "../src/project/NotesView";
import {
  type AgentInfo,
  type CommandInfo,
  type Message,
  type ModelOption,
  type UiDialogMethod,
  type UiDialogRequest,
  type Workspace,
} from "../src/state/useServer";
import { CreateProjectDialog } from "../src/workspace/dialogs";
import { UiDialogModal } from "../src/workspace/UiDialogModal";
import { QuotaPanel } from "../src/sidebar/QuotaPanel";
import { QUOTA_STALE_AFTER, type QuotaRow } from "../../shared/quota";
import { type FakeSocket, initFrame as makeInit, messagePage } from "./fakeSocket";
import { renderBoard } from "./helpers/board";
import {
  agent as makeAgent,
  message,
  messageDoneFrame,
  newMessageFrame,
  project as makeProject,
  workspace as makeWorkspace,
} from "./helpers/fixtures";
import { stubAppSocket } from "./helpers/projectApp";
import {
  advanceTime,
  latestSocket,
  mountServerHook,
  mountStateApp,
  openSocket,
  receive,
  setVisibility,
} from "./helpers/stateTestKit";

const NOW = 1_800_000_000_000;
const agent = makeAgent("a1", {
  name: "Alice",
  model: "pi/model-one",
  color: "#fff",
  effortLevels: ["low", "high"],
});
const workspace = (id: string, agents: AgentInfo[] = [agent]) =>
  makeWorkspace(id, { cwd: `/${id}`, agents, createdAt: NOW });
const twoWorkspaces = () => [workspace("w1"), workspace("w2")];
const command = (name: string, source: CommandInfo["source"] = "pi"): CommandInfo => ({
  name,
  description: `${name} description`,
  argumentHint: "",
  source,
});
const dialog = (method: UiDialogMethod, over: Partial<UiDialogRequest> = {}): UiDialogRequest => ({
  requestId: "request-1",
  workspaceId: "w1",
  agentId: "a1",
  processGeneration: 3,
  method,
  title: `${method} title`,
  message: `${method} message`,
  timeoutMs: 60_000,
  createdAt: NOW,
  expiresAt: Date.now() + 60_000,
  ...over,
});

const initFrame = (workspaces: Workspace[] = [workspace("w1")], fields?: Record<string, unknown>) =>
  makeInit(workspaces, fields);

const quotaRow = (
  provider: string,
  name: string,
  observedAt: number,
  windows: QuotaRow["windows"],
  fields: Partial<QuotaRow> = {},
): QuotaRow => ({ provider, name, observedAt, windows, availability: "available", ...fields });
const quotaState = (rows: QuotaRow[]) => ({ refreshing: false, rows });

it("hydrates sidebar quota on init and reconnect, refreshes without a turn and expands inline details", () => {
  const { view: app, sock } = mountStateApp();
  const now = Date.now();
  const quota = quotaState([
    quotaRow("antigravity-acp", "Gemini", now - 120000, [
      { label: "weekly", usedPct: 34, resetsAt: now + 3600000 },
    ]),
    quotaRow("native-codex", "", 0, [], {
      availability: "unavailable",
      reason: "usage unavailable",
    }),
  ]);
  receive(sock, initFrame([], { quota }));
  expect(app.getByText("Quota used")).toBeTruthy();
  const agyRow = app.getByRole("button", { name: /Agy · Gemini/ });
  expect(agyRow.getAttribute("aria-expanded")).toBe("false");
  expect(agyRow.textContent).not.toContain("stale");
  expect(agyRow.textContent).toContain("wk");
  expect(agyRow.textContent).toContain("34%");
  // Details are folded by default.
  expect(app.queryByText(/Resets /)).toBeNull();
  const codexRow = app.getByRole("button", { name: /Codex/ });
  expect(codexRow.textContent).toContain("unavailable");
  // Expand Agy row inline to inspect full window breakdown, reset time, and updated timestamp.
  fireEvent.click(agyRow);
  expect(agyRow.getAttribute("aria-expanded")).toBe("true");
  expect(app.getByText(/34% used/)).toBeTruthy();
  expect(app.getByText(/Resets /)).toBeTruthy();
  expect(app.getByText(/Updated 2m ago/)).toBeTruthy();
  expect(sock.frames()).toContainEqual({
    type: "refresh_quota",
    force: false,
    providers: ["antigravity-acp"],
  });
  // Collapse back.
  fireEvent.click(agyRow);
  expect(agyRow.getAttribute("aria-expanded")).toBe("false");
  expect(app.queryByText(/Resets /)).toBeNull();
  // Expand unavailable row to see full reason.
  fireEvent.click(codexRow);
  expect(app.getByText("unavailable · usage unavailable")).toBeTruthy();
  expect(sock.frames()).toContainEqual({
    type: "refresh_quota",
    force: false,
    providers: ["native-codex"],
  });

  fireEvent.click(app.getByRole("button", { name: "Refresh" }));
  expect(sock.frames()).toContainEqual({ type: "refresh_quota", force: true });
  receive(sock, { type: "quota_snapshot", quota: { ...quota, refreshing: true } });
  expect((app.getByRole("button", { name: "Refreshing…" }) as HTMLButtonElement).disabled).toBe(
    true,
  );
  receive(sock, initFrame([], { quota: quotaState([]) }));
  expect(app.queryByRole("button", { name: /Agy · Gemini/ })).toBeNull();
});

it("ages quota without websocket traffic", () => {
  vi.useFakeTimers();
  try {
    const now = Date.now();
    const view = render(
      <QuotaPanel
        now={now}
        connected={false}
        quota={quotaState([quotaRow("acp", "g", now, [{ label: "5h", usedPct: 20 }])])}
      />,
    );
    const row = view.getByRole("button", { name: /acp · g/ });
    expect(row.textContent).not.toContain("stale");
    advanceTime(60_001);
    expect(row.textContent).not.toContain("stale");
    advanceTime(QUOTA_STALE_AFTER - 60_001);
    expect(row.textContent).not.toContain("stale");
    fireEvent.click(row);
    expect(view.getByText(/stale · Updated 15m ago/)).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});

it("sends non-forced quota hints on open and foreground, not on the heartbeat", () => {
  vi.useFakeTimers();
  const visibility = (state: "visible" | "hidden") => act(() => setVisibility(state));
  try {
    visibility("visible");
    const { result, sock } = mountServerHook();
    expect(sock.frames()).toEqual([{ type: "refresh_quota", force: false }]);
    act(() => {
      result.current.refreshQuota(true);
    });
    expect(sock.frames().at(-1)).toEqual({ type: "refresh_quota", force: true });

    sock.sent = [];
    visibility("hidden");
    expect(sock.frames()).toEqual([]);
    visibility("visible");
    expect(sock.frames()).toEqual([{ type: "refresh_quota", force: false }, { type: "ping" }]);
    receive(sock, { type: "pong" });

    const originalSend = sock.send.bind(sock);
    vi.spyOn(sock, "send").mockImplementation((data) => {
      originalSend(data);
      if ((JSON.parse(data) as { type?: string }).type === "ping") sock.receive({ type: "pong" });
    });
    sock.sent = [];
    advanceTime(30_000);
    expect(sock.frames()).toEqual([{ type: "ping" }]);

    act(() => sock.drop());
    advanceTime(2_000);
    const next = latestSocket();
    act(() => openSocket(next));
    expect(next.frames()).toEqual([{ type: "refresh_quota", force: false }]);
  } finally {
    visibility("visible");
    vi.useRealTimers();
  }
});

it("deduplicates short names, prioritizes top-2 windows, and shows threshold tones and error badges", () => {
  const now = 1_800_000_000_000;
  const panel = (rows: QuotaRow[]) => <QuotaPanel now={now} connected quota={quotaState(rows)} />;
  const view = render(
    panel([
      quotaRow("openai-codex", "Codex", now - 10_000, [
        { label: "5h", usedPct: 40, resetsAt: now + 3_600_000 },
        { label: "weekly", usedPct: 55, resetsAt: now + 86_400_000 },
      ]),
      quotaRow("kimi-coding", "Kimi Code", now - 10_000, [
        { label: "5h", usedPct: 12 },
        { label: "monthly total", usedPct: 86 },
        { label: "monthly code", usedPct: 62 },
      ]),
      quotaRow("antigravity-acp", "Pro", now - 10_000, [{ label: "5h", usedPct: 25 }]),
      quotaRow("antigravity-acp", "Flash", now - 120_000, [{ label: "5h", usedPct: 91 }], {
        availability: "unavailable",
        reason: "usage unavailable",
      }),
    ]),
  );

  // Deduplicated short names keep Antigravity bucket labels intact.
  const codex = view.getByRole("button", { name: /^▸?\s*Codex\b/ });
  expect(codex.querySelector(".quota-name")?.textContent).toBe("Codex");
  expect(codex.querySelectorAll(".quota-pct")[0].className).toContain("quota-pct-normal");
  expect(codex.querySelectorAll(".quota-pct")[1].className).toContain("quota-pct-normal");

  const kimi = view.getByRole("button", { name: /Kimi/ });
  expect(kimi.querySelector(".quota-name")?.textContent).toBe("Kimi");
  // >2 windows: summary shows only top 2 highest usedPct (monthly total 86% and monthly code 62%).
  const kimiSummaryPcts = [...kimi.querySelectorAll(".quota-pct")].map((el) => el.textContent);
  expect(kimiSummaryPcts).toEqual(["86%", "62%"]);
  expect(kimi.querySelectorAll(".quota-pct")[0].className).toContain("quota-pct-warn");
  // Expanding Kimi reveals all 3 windows.
  fireEvent.click(kimi);
  expect(view.getByText(/12% used/)).toBeTruthy();
  expect(view.getByText(/86% used/)).toBeTruthy();
  expect(view.getByText(/62% used/)).toBeTruthy();

  const agyPro = view.getByRole("button", { name: /Agy · Pro/ });
  expect(agyPro.querySelector(".quota-name")?.textContent).toBe("Agy · Pro");

  // Unavailable with cached window still shows `!` badge and cached percentage in summary.
  const agyFlash = view.getByRole("button", { name: /Agy · Flash/ });
  expect(agyFlash.querySelector(".quota-badge-error")?.textContent).toBe("!");
  expect(agyFlash.textContent).toContain("91%");
  expect(agyFlash.textContent).not.toContain("stale");
  fireEvent.click(agyFlash);
  expect(view.getByText("unavailable · usage unavailable")).toBeTruthy();
  expect(view.getByText(/Updated 2m ago/)).toBeTruthy();

  // Disambiguates colliding Codex rows from distinct providers.
  view.rerender(
    panel([
      quotaRow("openai-codex", "Codex", now - 5_000, [{ label: "5h", usedPct: 30 }]),
      quotaRow("native-codex", "Codex", now - 5_000, [{ label: "5h", usedPct: 70 }]),
    ]),
  );
  const names = [...view.container.querySelectorAll(".quota-name")].map((el) => el.textContent);
  expect(names).toEqual(["Codex · Pi", "Codex · native"]);
});
beforeEach(stubAppSocket);
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("per-agent commands and dynamic models", () => {
  it("isolates workspaces and agents, applies increments, and cleans removed owners", () => {
    const { result, sock } = mountServerHook();
    receive(
      sock,
      initFrame(twoWorkspaces(), {
        commands: [command("global", "panel")],
        commandsByAgent: {
          w1: { a1: [command("one")], a2: [command("two", "extension")] },
          w2: { a1: [command("other", "skill")] },
        },
      }),
    );
    const select = (workspaceId: string, agentId: string) =>
      act(() => result.current.selectCommandAgent(workspaceId, agentId));

    expect(result.current.commands.map((c) => c.name)).toEqual(["global"]);
    select("w1", "a1");
    expect(result.current.commands.map((c) => c.name)).toEqual(["one"]);
    select("w1", "a2");
    expect(result.current.commands.map((c) => c.name)).toEqual(["two"]);
    select("w2", "a1");
    expect(result.current.commands.map((c) => c.name)).toEqual(["other"]);

    receive(sock, {
      type: "agent_commands_update",
      workspaceId: "w1",
      agentId: "a1",
      commands: [command("updated", "prompt")],
    });
    select("w1", "a1");
    expect(result.current.commands).toMatchObject([{ name: "updated", source: "prompt" }]);
    receive(sock, { type: "agent_removed", workspaceId: "w1", agentId: "a1" });
    expect(result.current.commands.map((c) => c.name)).toEqual(["global"]);
    expect(result.current.commandsByAgent.w1.a1).toBeUndefined();
    expect(result.current.commandsByAgent.w1.a2).toHaveLength(1);

    select("w2", "a1");
    receive(sock, { type: "workspace_deleted", workspaceId: "w2" });
    expect(result.current.commandsByAgent.w2).toBeUndefined();
    expect(result.current.commands.map((c) => c.name)).toEqual(["global"]);

    const models: ModelOption[] = [
      { id: "pi/new-model", label: "New model", backend: "pi", effortLevels: ["minimal"] },
    ];
    receive(sock, { type: "models_update", models });
    expect(result.current.models).toEqual(models);
  });

  it("uses the selected agent's commands in the slash menu and labels their source", () => {
    const { sock } = mountStateApp();
    receive(
      sock,
      initFrame([workspace("w1")], {
        commandsByAgent: {
          w1: { a1: [command("duplicate", "extension"), command("duplicate", "skill")] },
        },
      }),
    );
    const input = document.querySelector<HTMLTextAreaElement>(".chat-input")!;
    fireEvent.change(input, { target: { value: "/", selectionStart: 1 } });
    expect([...document.querySelectorAll(".command-source")].map((el) => el.textContent)).toEqual([
      "extension",
      "skill",
    ]);
    expect(document.querySelectorAll(".command-item")).toHaveLength(2);
  });
});

describe("extension UI", () => {
  const owner = { workspaceId: "w1", agentId: "a1", processGeneration: 7 };
  const snapshot = {
    ...owner,
    statuses: [{ key: "k", text: "ready" }],
    widgets: [{ key: "w", placement: "belowEditor", lines: ["<img src=x>", "**not markdown**"] }],
  };
  const extensionUpdate = (change: object, fields: Partial<typeof owner> = {}) => ({
    type: "extension_ui",
    event: { ...owner, ...fields, change },
  });
  it("hydrates and updates plain text on the requested side of the composer", () => {
    const { view, sock } = mountStateApp(initFrame(undefined, { extensionUi: [snapshot] }));
    const above = () => view.container.querySelector('[data-placement="aboveEditor"]');
    const below = () => view.container.querySelector('[data-placement="belowEditor"]');
    const row = view.container.querySelector(".input-row");
    expect(above()?.nextElementSibling).toBe(row);
    expect(below()?.previousElementSibling).toBe(row);
    expect(above()?.textContent).toContain("ready");
    expect(below()?.textContent).toContain("<img src=x>\n**not markdown**");
    expect(below()?.querySelector("img")).toBeNull();
    const send = (change: object) => receive(sock, extensionUpdate(change));
    send({ kind: "widget", key: "w", placement: "aboveEditor", lines: ["moved"] });
    expect(above()?.textContent).toContain("moved");
    expect(below()).toBeNull();
    send({ kind: "status", key: "k", text: "updated" });
    expect(above()?.textContent).not.toContain("ready");
    expect(above()?.textContent).toContain("updated");
    send({ kind: "widget", key: "w", placement: "aboveEditor" });
    send({ kind: "status", key: "k" });
    const liveRegion = above()?.querySelector('[role="status"]');
    expect(liveRegion?.textContent).toBe("");
    send({ kind: "notify", id: "n", level: "error", message: "transient" });
    expect(above()?.querySelector('[role="status"]')).toBe(liveRegion);
    expect(liveRegion?.querySelector(".extension-notice.error")?.textContent).toContain(
      "transient",
    );
    expect(above()?.querySelector('[role="alert"]')).toBeNull();
    fireEvent.click(view.getByRole("button", { name: "Dismiss notification" }));
    expect(view.queryByText("transient")).toBeNull();
    send({ kind: "notify", id: "n2", level: "warning", message: "not replayed" });
    receive(sock, initFrame(undefined, { extensionUi: [snapshot] }));
    expect(view.queryByText("not replayed")).toBeNull();
    expect(below()).not.toBeNull();
  });
  it("keeps another owner's error visible through a burst of notices until its own expiry", () => {
    vi.useFakeTimers();
    try {
      const { result, sock } = mountServerHook();
      receive(sock, initFrame(twoWorkspaces()));
      const notice = (workspaceId: string, id: string) =>
        receive(
          sock,
          extensionUpdate({ kind: "notify", id, level: "error", message: id }, { workspaceId }),
        );
      notice("w1", "first");
      advanceTime(100);
      for (let i = 0; i < 10; i++) notice("w2", String(i));
      expect(result.current.extensionUi.notices.map((n) => n.id)).toEqual([
        "first",
        "2",
        "3",
        "4",
        "5",
        "6",
        "7",
        "8",
        "9",
      ]);
      advanceTime(7900);
      expect(result.current.extensionUi.notices).toHaveLength(8);
      advanceTime(100);
      expect(result.current.extensionUi.notices).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
  it("isolates snapshots and live state across workspace, agent and retired generations", () => {
    const { result, sock } = mountServerHook();
    const other = { ...snapshot, workspaceId: "w2" };
    receive(sock, initFrame(undefined, { extensionUi: [snapshot, other] }));
    const send = (gen: number, change: object) =>
      receive(sock, extensionUpdate(change, { processGeneration: gen }));
    send(7, { kind: "notify", id: "n", message: "expiring", level: "info" });
    send(8, { kind: "reset" });
    send(7, { kind: "status", key: "late", text: "gone" });
    expect(result.current.extensionUi.notices).toEqual([]);
    expect(result.current.extensionUi.agents).toContainEqual({
      ...owner,
      processGeneration: 8,
      statuses: [],
      widgets: [],
    });
    receive(sock, { ...messagePage("w1", [], { hasMore: false }), extensionUi: [] });
    expect(result.current.extensionUi.agents).toEqual([other]);
    receive(sock, { type: "agent_removed", workspaceId: "w2", agentId: "a1" });
    expect(result.current.extensionUi.agents).toEqual([]);
  });
});

describe("blocking UI dialog protocol", () => {
  const renderDialog = (method: UiDialogMethod, fields?: Partial<UiDialogRequest>) => {
    const onRespond = vi.fn(() => true);
    const view = render(<UiDialogModal dialog={dialog(method, fields)} onRespond={onRespond} />);
    return { ...view, onRespond };
  };

  it("deduplicates identities, resolves exactly one generation, and replaces workspace snapshots", () => {
    const { result, sock } = mountServerHook();
    const first = dialog("select");
    const otherWorkspace = dialog("confirm", { workspaceId: "w2", requestId: "other" });
    receive(sock, initFrame(twoWorkspaces(), { pendingDialogs: [first] }));
    receive(sock, { type: "ui_dialog_request", dialog: first });
    expect(result.current.pendingDialogs).toHaveLength(1);

    const nextGeneration = dialog("select", { processGeneration: 4 });
    receive(sock, { type: "ui_dialog_request", dialog: nextGeneration });
    receive(sock, { type: "ui_dialog_request", dialog: otherWorkspace });
    expect(result.current.pendingDialogs).toHaveLength(3);
    receive(sock, { type: "ui_dialog_resolved", dialog: first });
    expect(result.current.pendingDialogs.map((d) => d.processGeneration)).toEqual([4, 3]);

    const replacement = dialog("editor", { requestId: "replacement" });
    receive(sock, { ...messagePage("w1", [], { hasMore: false }), pendingDialogs: [replacement] });
    expect(result.current.pendingDialogs).toEqual([otherWorkspace, replacement]);

    act(() => {
      result.current.respondUiDialog(replacement, { value: "answer", cancelled: false });
    });
    expect(sock.frames()).toContainEqual({
      type: "ui_dialog_response",
      workspaceId: "w1",
      agentId: "a1",
      processGeneration: 3,
      requestId: "replacement",
      value: "answer",
      cancelled: false,
    });
    receive(sock, { type: "ui_dialog_resolved", dialog: replacement });
    expect(result.current.pendingDialogs).toEqual([otherWorkspace]);
    receive(sock, { type: "agent_removed", workspaceId: "w2", agentId: "a1" });
    expect(result.current.pendingDialogs).toEqual([]);
  });

  it("offers non-current dialogs in the top bar and responds from the mounted modal", () => {
    const { sock } = mountStateApp(initFrame(twoWorkspaces()));
    receive(sock, {
      type: "ui_dialog_request",
      dialog: dialog("select", {
        workspaceId: "w2",
        title: "Permission needed",
        options: ["Allow", "Deny"],
      }),
    });
    expect(document.querySelector(".ui-dialog-alert")!.textContent).toContain(
      "1 other session waiting",
    );
    fireEvent.click(document.querySelector<HTMLButtonElement>(".ui-dialog-alert button")!);
    expect(document.querySelector<HTMLElement>(".ui-dialog")!.textContent).toContain(
      "Permission needed",
    );
    fireEvent.click(document.querySelector<HTMLButtonElement>(".ui-dialog-option")!);
    expect(sock.frames()).toContainEqual(
      expect.objectContaining({
        type: "ui_dialog_response",
        workspaceId: "w2",
        requestId: "request-1",
        value: "Allow",
      }),
    );
    receive(sock, {
      type: "ui_dialog_resolved",
      workspaceId: "w2",
      agentId: "a1",
      processGeneration: 3,
      requestId: "request-1",
    });
    expect(document.querySelector(".ui-dialog")).toBeNull();
  });

  it("renders select and confirm, submits their answers, and allows cancellation", () => {
    const select = renderDialog("select", { options: ["One", "Two"] });
    fireEvent.click(select.getByRole("button", { name: "Two" }));
    expect(select.onRespond).toHaveBeenCalledWith(expect.objectContaining({ method: "select" }), {
      value: "Two",
    });
    expect((select.getByRole("button", { name: "One" }) as HTMLButtonElement).disabled).toBe(true);
    expect(select.getByLabelText("Time remaining").textContent).toMatch(/remaining/);
    select.unmount();

    const confirm = renderDialog("confirm");
    fireEvent.click(confirm.getByRole("button", { name: "Confirm" }));
    expect(confirm.onRespond).toHaveBeenLastCalledWith(expect.anything(), { confirmed: true });
    confirm.unmount();

    const cancelled = renderDialog("confirm");
    fireEvent.click(cancelled.getByRole("button", { name: "Cancel" }));
    expect(cancelled.onRespond).toHaveBeenCalledWith(expect.anything(), { cancelled: true });
  });

  it("renders input and editor with prefill and submits their current values", () => {
    const input = renderDialog("input", { placeholder: "name", prefill: "before" });
    fireEvent.change(input.getByLabelText("Response"), { target: { value: "typed" } });
    fireEvent.click(input.getByRole("button", { name: "Submit" }));
    expect(input.onRespond).toHaveBeenCalledWith(expect.anything(), { value: "typed" });
    input.unmount();

    const editor = renderDialog("editor", { prefill: "first line" });
    const textarea = editor.getByLabelText("Response") as HTMLTextAreaElement;
    expect(textarea.value).toBe("first line");
    fireEvent.change(textarea, { target: { value: "first line\nsecond line" } });
    fireEvent.click(editor.getByRole("button", { name: "Submit" }));
    expect(editor.onRespond).toHaveBeenCalledWith(expect.anything(), {
      value: "first line\nsecond line",
    });
  });
});

describe("Project v2", () => {
  it("completes the repository path before creating a rooted project", () => {
    const onCreate = vi.fn();
    const onClose = vi.fn();
    const onListDirs = vi.fn();
    const view = render(
      <CreateProjectDialog
        onClose={onClose}
        onCreate={onCreate}
        onListDirs={onListDirs}
        dirSuggestions={{ prefix: "/repo/co", dirs: ["/repo/code/"] }}
      />,
    );
    fireEvent.change(view.getByLabelText("Name"), { target: { value: "Code" } });
    const path = view.getByLabelText("Repository path");
    fireEvent.change(path, { target: { value: "/repo/co" } });
    expect(view.getByText("/repo/code/")).toBeTruthy();
    fireEvent.keyDown(path, { key: "ArrowDown" });
    fireEvent.keyDown(path, { key: "Enter" });
    expect(view.queryByRole("listbox")).toBeNull();
    expect(onCreate).not.toHaveBeenCalled();
    fireEvent.click(view.getByRole("button", { name: "Create project" }));
    expect(onCreate).toHaveBeenCalledWith("Code", "/repo/code/");
  });

  it("creates rooted or repository-less projects and sends seal requests", () => {
    const onCreate = vi.fn();
    const view = render(<CreateProjectDialog onClose={() => {}} onCreate={onCreate} />);
    fireEvent.change(view.getByLabelText("Name"), { target: { value: " Research " } });
    fireEvent.click(view.getByLabelText("Create without a Git repository"));
    expect((view.getByLabelText("Repository path") as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(view.getByRole("button", { name: "Create project" }));
    expect(onCreate).toHaveBeenCalledWith("Research", null);
    view.unmount();

    const { result, sock } = mountServerHook();
    act(() => {
      result.current.createProject("Code", "/repo/code");
      result.current.sealProject("p1", "finished");
    });
    expect(sock.frames()).toEqual([
      { type: "refresh_quota", force: false },
      { type: "create_project", name: "Code", root: "/repo/code" },
      { type: "seal_project", projectId: "p1", reason: "finished" },
    ]);
  });

  it("renders root:null sealed projects read-only without assuming a repository", () => {
    const project = makeProject("p1", {
      name: "Research",
      root: null,
      leadWorkspaceId: "w1",
      lead: { hostId: "local", workspaceId: "w1" },
      createdAt: NOW,
      schemaVersion: 2,
      status: "sealed",
      sealedAt: NOW,
      sealedReason: "complete",
    });
    const view = renderBoard(project, { onArchive: vi.fn(), onSeal: vi.fn() });
    expect(view.getByText("Sealed · read-only")).toBeTruthy();
    expect(view.queryByRole("button", { name: "Delete project" })).toBeNull();
    expect(view.queryByRole("button", { name: "Seal project" })).toBeNull();
    expect(view.queryByTitle("Rename")).toBeNull();
    expect(view.getByRole("button", { name: "Notes" })).toBeTruthy();
    expect(reachable("notes/design.md", null)).toBe(true);
    expect(reachable("/repo/design.md", null)).toBe(false);
  });

  it("keeps a sealed project's chat history visible while disabling its composer", () => {
    const project = makeProject("p1", {
      name: "Research",
      root: null,
      leadWorkspaceId: "w1",
      createdAt: NOW,
      status: "sealed",
    });
    const lead = {
      ...workspace("w1"),
      projectLink: { projectId: "p1", role: "lead" as const },
    };
    localStorage.setItem("activeWsId", "w1");
    mountStateApp(initFrame([lead], { projects: [project] }));
    expect(document.querySelector(".sealed-banner")!.textContent).toContain("read-only");
    expect(document.querySelector<HTMLTextAreaElement>(".chat-input")!.disabled).toBe(true);
    expect(document.querySelector(".task-delete")).toBeNull();
  });
});

describe("stream and message rendering", () => {
  it("keeps live and fresh transcripts in sync during cold and warm dispatch", () => {
    const target = { ...agent, id: "a2", name: "Bob", avatar: "B", isDefault: false };
    const liveTarget = { ...target, effort: null, effectiveEffort: "high", fast: true };
    const ws = workspace("w1", [agent, target]);
    const first = message("input-1", {
      kind: "user",
      agentId: null,
      content: "start Bob",
      timestamp: NOW,
      status: "starting",
      queuedFor: target.id,
    });
    const second: Message = {
      ...first,
      id: "input-2",
      content: "start Alice",
      queuedFor: agent.id,
    };
    const reply = message("reply", {
      agentId: target.id,
      timestamp: NOW + 1,
      status: "streaming",
      replyTo: first.id,
    });
    const mount = (messages: Message[], agents = ws.agents) => {
      const { view, sock } = mountStateApp(initFrame([{ ...ws, agents }]));
      receive(sock, messagePage(ws.id, messages, { hasMore: false }));
      const rows = () => [...view.container.querySelectorAll(".message-starting")];
      return { view, sock, rows };
    };
    const add = (sock: FakeSocket, message: Message) =>
      receive(sock, newMessageFrame(ws.id, message));
    const update = (sock: FakeSocket, msg: Message, patch: Partial<Message>) =>
      receive(
        sock,
        messageDoneFrame(ws.id, msg.id, { content: msg.content, queuedFor: null, ...patch }),
      );

    const live = mount([]);
    add(live.sock, first);
    add(live.sock, second);
    expect(live.rows()).toHaveLength(0);
    const opened = {
      status: "starting",
      queuedFor: target.id,
      pendingDelivery: "starting",
    } as const;
    update(live.sock, first, opened);
    const row = live.rows()[0];
    expect(row.previousElementSibling?.id).toBe("msg-input-1");
    expect(row.querySelector(".message-author")?.textContent).toBe("Bob");
    expect(row.querySelector(".message-status")).toBeNull();
    receive(live.sock, { type: "agent_updated", workspaceId: ws.id, agent: liveTarget });
    expect(live.rows()).toEqual([row]);
    expect(row.querySelector(".message-status")?.textContent).toBe("effort high⚡ fast");
    const cold = { ...opened, status: "dispatching" } as const;
    const warm = {
      status: "dispatching",
      queuedFor: agent.id,
      pendingDelivery: "sending",
    } as const;
    update(live.sock, first, cold);
    update(live.sock, second, { status: warm.status, queuedFor: warm.queuedFor });
    expect(live.rows()).toEqual([row]);
    const inline = (root: ParentNode) => root.querySelector('[id="msg-input-2"] .delivery-inline');
    expect(inline(live.view.container)).toBeNull();
    update(live.sock, second, warm);
    const fresh = mount(
      [
        { ...first, ...cold },
        { ...second, ...warm },
      ],
      [agent, liveTarget],
    );
    expect(fresh.rows()[0].outerHTML).toBe(row.outerHTML);
    expect(inline(live.view.container)?.textContent?.trim()).toBe("Sending…");
    expect(inline(fresh.view.container)?.outerHTML).toBe(inline(live.view.container)?.outerHTML);
    fresh.view.unmount();

    // A reply takes over even if it finishes before the delivery receipt does.
    const early = { ...reply, status: "done" as const };
    add(live.sock, early);
    expect(live.rows()).toHaveLength(0);
    const duringReceipt = mount([{ ...first, ...cold }, { ...second, ...warm }, early]);
    expect(duringReceipt.rows()).toHaveLength(0);
    duringReceipt.view.unmount();
    update(live.sock, first, { status: "done" });
    update(live.sock, second, { status: "error" });
    expect(live.rows()).toHaveLength(0);
    expect(
      [...live.view.container.querySelectorAll(".message-agent")].map((row) => row.id),
    ).toEqual(["msg-reply"]);
    live.view.unmount();
  });

  it("warns that a message with an unknown delivery outcome will not be sent again", () => {
    const msg = message("m1", {
      kind: "user",
      agentId: null,
      content: "do the work",
      timestamp: NOW,
      status: "outcome_unknown",
    });
    const unknown = render(<MessageItem msg={msg} agents={[agent]} />);
    expect(unknown.getByRole("alert").textContent).toMatch(/may still process this message/i);
    expect(unknown.getByRole("alert").textContent).toMatch(/will not resend it automatically/i);
    expect(unknown.container.querySelector(".message-outcome-unknown")).not.toBeNull();
  });

  it("keeps Notes tools as ordinary folded chip-panel steps", () => {
    const events = (["list_notes", "read_note", "write_note"] as const).map((toolName) => ({
      kind: "tool_use",
      toolName: `mcp__panel__${toolName}`,
      content: `**${toolName}**`,
    }));
    const view = render(<StepGroup group={{ step: 0, events }} />);
    expect(view.container.querySelectorAll(".step-tools .chip-panel")).toHaveLength(3);
    expect(view.container.querySelector(".banner-action")).toBeNull();
    fireEvent.click(view.container.querySelector(".step-header")!);
    expect(view.container.querySelectorAll(".events-list .chip-panel")).toHaveLength(3);
    expect(view.container.querySelector(".step-group")).not.toBeNull();
  });
});
