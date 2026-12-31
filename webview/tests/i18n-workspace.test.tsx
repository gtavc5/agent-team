import { agent, quotaReading, workspace, systemStatusFixture } from "./helpers/fixtures";
import { sidebarProps } from "./helpers/sidebar";
import { cliceProject, cliceSessions } from "./helpers/projectApp";
import { cleanup, act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resetLocaleForTests, setLocaleOverride, setServerLanguage } from "../src/ui/i18n";
import { tWorkspace, workspaceMessages } from "../src/ui/i18n/workspace";
import { paletteMessages, tPalette } from "../src/ui/i18n/palette";
import type { QuotaRow } from "../../shared/quota";
import { QuotaPanel } from "../src/sidebar/QuotaPanel";
import { detailWindowLabel, quotaRowLabels, shortWindowLabel } from "../src/sidebar/quota";
import { Sidebar, type SidebarProps } from "../src/sidebar/Sidebar";
import type { CodexAuthState, ModelOption, UiDialogRequest } from "../src/domain/client";
import {
  AddAgentDialog,
  CODEX_LOGIN_COMMAND,
  CodexSetupDialog,
  ConfirmDialog,
  CreateProjectDialog,
  CreateWorkspaceDialog,
} from "../src/workspace/dialogs";
import { ExtensionNotices, ExtensionUi } from "../src/workspace/ExtensionUi";
import { GitBar } from "../src/workspace/GitBar";
import { ReportSwitch } from "../src/workspace/ReportSwitch";
import { RoleTag } from "../src/workspace/RoleTag";
import { UiDialogModal } from "../src/workspace/UiDialogModal";

const NOW = 1_800_000_000_000;

afterEach(() => {
  cleanup();
  resetLocaleForTests();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
  history.replaceState(null, "", location.pathname);
});

describe("workspace i18n catalog", () => {
  it("has non-empty en and zh-CN strings and matching placeholders for every key", () => {
    const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
    for (const [key, entry] of Object.entries(workspaceMessages)) {
      expect(entry.en.trim().length, `${key}.en`).toBeGreaterThan(0);
      expect(entry["zh-CN"].trim().length, `${key}.zh-CN`).toBeGreaterThan(0);
      expect(placeholders(entry["zh-CN"]), `${key} placeholders`).toEqual(placeholders(entry.en));
    }
    for (const [key, entry] of Object.entries(paletteMessages)) {
      expect(entry.en.trim().length, `palette.${key}.en`).toBeGreaterThan(0);
      expect(entry["zh-CN"].trim().length, `palette.${key}.zh-CN`).toBeGreaterThan(0);
      expect(placeholders(entry["zh-CN"]), `palette.${key} placeholders`).toEqual(
        placeholders(entry.en),
      );
    }
    expect(tPalette("actionChat", undefined, "en")).toBe("New Chat");
    expect(tPalette("actionChat", undefined, "zh-CN")).toBe("新建聊天");
    expect(tWorkspace("deleteSessionTitle", { name: "demo" }, "en")).toBe("Delete demo?");
    expect(tWorkspace("deleteSessionTitle", { name: "demo" }, "zh-CN")).toBe("删除 demo？");
  });
});

describe("Sidebar and groups localization", () => {
  const project = cliceProject(NOW);
  const base = cliceSessions(NOW);
  const lead = { ...base.lead, git: { branch: "feat/i18n", dirty: 2, ahead: 1, behind: 0 } };
  const worker = {
    ...base.worker,
    name: "worker-one",
    awaitsUser: true,
    projectLink: { ...base.worker.projectLink!, isolated: true },
  };
  const looseArchived = workspace("loose-arch", {
    name: "loose-old",
    cwd: "",
    archivedAt: NOW - 500,
  });
  const archivedWorker = { ...worker, id: "w-arch", name: "old-worker", archivedAt: NOW - 1000 };
  const baseProps = (over: Partial<SidebarProps> = {}) =>
    sidebarProps({
      workspaces: [lead, worker, archivedWorker, looseArchived],
      projects: [project],
      activeWsId: "lead",
      connected: false,
      systemStatus: systemStatusFixture,
      now: NOW,
      onCreateProject: vi.fn(),
      onDeleteProject: vi.fn(),
      onArchiveProject: vi.fn(),
      onRestoreProject: vi.fn(),
      onRenameProject: vi.fn(),
      ...over,
    });
  it("returns from an explicit language to the current configured language", () => {
    render(<Sidebar {...baseProps()} />);
    fireEvent.click(screen.getByRole("button", { name: /Debug tools/ }));
    const select = screen.getByRole<HTMLSelectElement>("combobox", { name: "Display language" });
    fireEvent.change(select, { target: { value: "en" } });
    act(() => setServerLanguage("zh-CN"));
    expect(select.value).toBe("en");
    expect(screen.getByTitle("New chat (⌘N)")).toBeTruthy();
    fireEvent.change(select, { target: { value: "" } });
    expect(screen.getByRole("combobox", { name: "显示语言" })).toBe(select);
    expect(screen.getByTitle("新建聊天（⌘N）")).toBeTruthy();
  });
});

describe("QuotaPanel and quota helper localization", () => {
  it("renders quota headers, short/detail labels, status text, and reset timestamps in zh-CN", () => {
    setServerLanguage("zh-CN");
    const codex = quotaReading(NOW - 120_000).rows[0];
    expect(quotaRowLabels([{ ...codex, provider: "native-codex" }, codex])).toEqual([
      "Codex（原生）",
      "Codex (𝝿)",
    ]);
    const unavailable = (provider: string, name: string, reason: QuotaRow["reason"]): QuotaRow => ({
      provider,
      name,
      reason,
      availability: "unavailable",
      observedAt: 0,
      windows: [],
    });

    expect(shortWindowLabel("weekly")).toBe("周");
    expect(shortWindowLabel("daily")).toBe("日");
    expect(shortWindowLabel("monthly total")).toBe("月");
    expect(shortWindowLabel("monthly code")).toBe("代码");
    expect(shortWindowLabel("primary")).toBe("主");
    expect(shortWindowLabel("secondary")).toBe("次");
    expect(detailWindowLabel("weekly")).toBe("每周");
    expect(detailWindowLabel("5h")).toBe("5小时");
    expect(detailWindowLabel("monthly code")).toBe("月度代码");

    render(
      <QuotaPanel
        now={NOW}
        connected
        sidebarOpen={false}
        refresh={vi.fn()}
        quota={{
          refreshing: false,
          rows: [
            {
              provider: "antigravity-acp",
              name: "Gemini",
              availability: "available",
              observedAt: NOW - 16 * 60_000,
              windows: [{ label: "weekly", usedPct: 34, resetsAt: NOW + 3_600_000 }],
            },
            unavailable("native-codex", "Codex", "usage unavailable"),
            unavailable("acp-2", "Setup", "waiting for provider setup"),
          ],
        }}
      />,
    );

    expect(screen.getByRole("button", { name: "配额" })).toBeTruthy();
    const popover = document.querySelector<HTMLElement>(".quota-popover")!;
    expect(popover.querySelector<HTMLButtonElement>('button[aria-label="刷新配额"]')!.title).toBe(
      "刷新配额",
    );
    expect(popover.querySelector("table.quota-details")!.getAttribute("aria-label")).toBe(
      "剩余配额与重置时间",
    );

    const agyGauge = screen.getByTitle("Agy: Gemini · 剩余 66%");
    expect(agyGauge.textContent).toContain("66");
    expect(agyGauge.textContent).not.toContain("已过期");
    expect(popover.querySelector("small[title]")!.getAttribute("title")).toMatch(/^已过期，更新于/);
    const text = popover.textContent ?? "";
    expect(text).toContain("已过期");
    expect(text).toContain("用量不可用");
    expect(text).toContain("等待提供商配置");
  });
});

describe("Workspace dialogs localization", () => {
  const models: ModelOption[] = [
    {
      id: "google/gemini-4",
      label: "Gemini 4",
      backend: "pi",
      effortLevels: ["low", "medium", "high"],
      defaultEffort: "medium",
    },
  ];
  const unauthedCodex: CodexAuthState = {
    cliAvailable: true,
    authenticated: false,
    status: "unauthenticated",
    accountType: null,
    checkedAt: 1,
  };

  it("localizes ConfirmDialog, AddAgentDialog, CodexSetupDialog, CreateProjectDialog, and CreateWorkspaceDialog", async () => {
    setServerLanguage("zh-CN");

    const c = render(
      <ConfirmDialog title="确认操作" body="确定继续？" onConfirm={() => {}} onClose={() => {}} />,
    );
    expect(c.getByRole("button", { name: "取消" })).toBeTruthy();
    expect(c.getByRole("button", { name: "确认" })).toBeTruthy();
    c.unmount();

    const add = render(
      <AddAgentDialog
        presets={[{ name: "Kisara", avatar: "K", color: "#fff" }]}
        models={models}
        codexAuth={unauthedCodex}
        onOpenCodexSetup={() => {}}
        onClose={() => {}}
        onAdd={() => {}}
      />,
    );
    expect(add.getByRole("dialog", { name: "添加代理" })).toBeTruthy();
    expect(add.getByText("名称（或使用预设）")).toBeTruthy();
    expect(add.getByLabelText("模型")).toBeTruthy();
    expect(add.getByText("Codex（未登录）")).toBeTruthy();
    expect(add.getByRole("button", { name: "登录 Codex…" })).toBeTruthy();
    const effortSelect = add.getByLabelText("推理强度") as HTMLSelectElement;
    expect([...effortSelect.options].map((o) => o.textContent)).toEqual([
      "默认（中）",
      "低",
      "中",
      "高",
    ]);
    expect(add.getByRole("button", { name: "添加" })).toBeTruthy();
    add.unmount();

    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn().mockResolvedValue(true) },
      configurable: true,
    });
    const setup = render(
      <CodexSetupDialog
        codexAuth={unauthedCodex}
        rechecking={false}
        onRecheck={() => {}}
        onClose={() => {}}
      />,
    );
    expect(setup.getByRole("dialog", { name: "登录 Codex" })).toBeTruthy();
    expect(setup.getByText(CODEX_LOGIN_COMMAND)).toBeTruthy();
    await act(async () => {
      fireEvent.click(setup.getByRole("button", { name: "复制" }));
      await Promise.resolve();
    });
    expect(setup.getByRole("button", { name: "已复制" })).toBeTruthy();
    fireEvent.click(setup.getByRole("button", { name: "重新检查" }));
    expect(setup.getByRole("status").textContent).toContain("仍未登录");
    expect(setup.getByRole("button", { name: "关闭" })).toBeTruthy();
    setup.unmount();

    const proj = render(<CreateProjectDialog onClose={() => {}} onCreate={() => {}} />);
    expect(proj.getByRole("dialog", { name: "新建项目" })).toBeTruthy();
    expect(proj.getByPlaceholderText("项目名称…")).toBeTruthy();
    expect(proj.getByLabelText("仓库路径")).toBeTruthy();
    fireEvent.click(proj.getByLabelText("不使用 Git 仓库创建"));
    expect(proj.getByPlaceholderText("无仓库")).toBeTruthy();
    expect(proj.getByRole("button", { name: "创建项目" })).toBeTruthy();
    proj.unmount();

    const wsDialog = render(
      <CreateWorkspaceDialog
        hosts={[
          { id: "local", label: "Local", type: "local", connected: true },
          { id: "local-2", label: "Local 2", type: "local", connected: true },
        ]}
        onClose={() => {}}
        onCreate={() => {}}
        onListDirs={() => {}}
        dirSuggestions={{ prefix: "", dirs: [] }}
      />,
    );
    expect(wsDialog.getByRole("dialog", { name: "新建会话" })).toBeTruthy();
    expect(wsDialog.getByLabelText("目录路径")).toBeTruthy();
    fireEvent.change(wsDialog.getByLabelText("目录路径"), { target: { value: "/repo/new" } });
    expect(wsDialog.getByLabelText("项目")).toBeTruthy();
    expect(wsDialog.getByLabelText("主机")).toBeTruthy();
    expect(wsDialog.getByRole("button", { name: "创建会话" })).toBeTruthy();
  });
});

describe("Workspace controls localization", () => {
  it("switches the blocking question controls without changing the pending answer", () => {
    setServerLanguage("zh-CN");
    const dialog: UiDialogRequest = {
      method: "questions",
      requestId: "localized-form",
      workspaceId: "workspace",
      agentId: "agent",
      processGeneration: 1,
      title: "Questions",
      createdAt: NOW,
      timeoutMs: 60_000,
      expiresAt: Date.now() + 60_000,
      questions: [{ id: "color", question: "Color?", options: [{ label: "Blue" }], isOther: true }],
    };
    const respond = vi.fn(() => true);
    const stop = vi.fn();
    render(
      <UiDialogModal dialog={dialog} onDraftChange={vi.fn()} onRespond={respond} onStop={stop} />,
    );
    expect(screen.getByRole("dialog", { name: "待答问题" })).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: "其他" }));
    fireEvent.change(screen.getByLabelText("其他回答"), { target: { value: "Green" } });
    fireEvent.click(screen.getByRole("button", { name: "停止本轮" }));
    expect(stop).toHaveBeenCalledOnce();
    expect(screen.getByRole("button", { name: "提交" })).toBeTruthy();
    act(() => setLocaleOverride("en"));
    expect(screen.getByLabelText<HTMLInputElement>("Other response").value).toBe("Green");
    fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    expect(respond).toHaveBeenCalledWith(dialog, {
      answers: [{ id: "color", selected: [], other: "Green" }],
    });
  });

  it("localizes ExtensionUi, GitBar, ReportSwitch, RoleTag, and UiDialogModal in zh-CN", () => {
    setServerLanguage("zh-CN");

    const ws = workspace("w1", { agents: [agent("a1", { name: "Alice" })] });

    const uiState = {
      agents: [
        {
          workspaceId: "w1",
          agentId: "a1",
          processGeneration: 1,
          statuses: [{ key: "s1", text: "ready" }],
          widgets: [],
        },
      ],
      notices: [
        {
          kind: "notify" as const,
          id: "n1",
          workspaceId: "w1",
          agentId: "a1",
          processGeneration: 1,
          level: "info" as const,
          message: "ready",
          expiresAt: NOW + 10_000,
        },
      ],
    };
    const ext = render(<ExtensionUi workspace={ws} placement="aboveEditor" ui={uiState} />);
    expect(ext.getByRole("region", { name: "Alice 扩展界面" })).toBeTruthy();
    ext.unmount();
    const notices = render(<ExtensionNotices workspace={ws} ui={uiState} dismiss={() => {}} />);
    expect(notices.getByRole("button", { name: "关闭通知" })).toBeTruthy();
    notices.unmount();

    const gitBar = render(
      <GitBar
        git={{ branch: "feat/ui", dirty: 2, ahead: 1, behind: 3 }}
        pr={{
          number: 42,
          title: "Add zh-CN",
          url: "https://example.com/pr/42",
          state: "open",
          draft: false,
          checks: "success",
        }}
      />,
    );
    expect(gitBar.getByTitle("2 个已更改文件，领先上游 1 个提交，落后上游 3 个提交")).toBeTruthy();
    const prLink = gitBar.getByRole("link", { name: /#42/ });
    expect(prLink.className).toContain("pr-open");
    expect(prLink.getAttribute("title")).toBe("Add zh-CN（开启，检查通过）");
    expect(gitBar.getByText("开启")).toBeTruthy();
    gitBar.unmount();

    const reportOn = render(
      <ReportSwitch link={{ projectId: "p1", role: "worker" }} onSet={() => {}} />,
    );
    expect(reportOn.getByRole("button", { name: "向 Lead 汇报" }).title).toContain(
      "向项目的 Lead 汇报",
    );
    reportOn.unmount();

    const reportOff = render(
      <ReportSwitch
        link={{ projectId: "p1", role: "worker", unreported: true }}
        onSet={() => {}}
      />,
    );
    expect(reportOff.getByRole("button", { name: "未汇报" }).title).toContain("你的独立会话");
    reportOff.unmount();

    const role = render(
      <>
        <RoleTag link={{ projectId: "p1", role: "lead" }} name="main" />
        <RoleTag link={{ projectId: "p1", role: "worker", isolated: true }} />
      </>,
    );
    expect(role.getByText("Lead")).toBeTruthy();
    expect(role.getByRole("img", { name: /隔离会话/ }).getAttribute("title")).toContain(
      "仅可见自身任务",
    );
    role.unmount();

    const dialogReq: UiDialogRequest = {
      requestId: "req-1",
      workspaceId: "w1",
      agentId: "a1",
      processGeneration: 1,
      method: "input",
      title: "需要输入",
      createdAt: NOW,
      timeoutMs: 60_000,
      expiresAt: Date.now() + 25_000,
    };
    const renderModal = (dialog: UiDialogRequest) => (
      <UiDialogModal dialog={dialog} onDraftChange={vi.fn()} onRespond={respond} />
    );
    const respond = vi.fn(() => true);
    const modal = render(renderModal(dialogReq));
    const modalScope = within(modal.getByRole("dialog", { name: "需要输入" }));
    expect(modalScope.getByLabelText("剩余时间").textContent).toMatch(/^剩余 \d+ 秒$/);
    expect(modalScope.getByLabelText("回复")).toBeTruthy();
    expect(modalScope.getByRole("button", { name: "取消" })).toBeTruthy();
    fireEvent.click(modalScope.getByRole("button", { name: "提交" }));
    expect(respond).toHaveBeenCalledOnce();
    modal.rerender(renderModal({ ...dialogReq, answeredEpoch: 1 }));
    expect(modalScope.getByRole("status").textContent).toBe("回复已发送，正在等待会话处理…");

    // Verify English default when reset
    act(() => {
      resetLocaleForTests();
    });
    expect(modalScope.getByLabelText("Time remaining").textContent).toMatch(/s left$/);
    expect(modalScope.getByRole("button", { name: "Cancel" })).toBeTruthy();
    expect(modalScope.getByRole("status").textContent).toBe(
      "Answer sent; waiting for the session…",
    );
  });
});
