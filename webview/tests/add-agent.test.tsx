import { it, expect, vi, afterEach } from "vitest";
import { act, fireEvent, render, renderHook, within } from "@testing-library/react";
import { AddAgentDialog, CodexSetupDialog, CODEX_LOGIN_COMMAND } from "../src/workspace/dialogs";
import type { ComponentProps } from "react";
import type { CodexAuthState, ModelOption } from "../src/domain/client";
import { WorkspaceModals } from "../src/workspace/WorkspaceModals";
import { useWorkspaceDialogs } from "../src/workspace/useWorkspaceDialogs";
import { project, workspace } from "./helpers/fixtures";

const opus = "anthropic/claude-opus-5-5";
const gemini = "google/gemini-4-carbon";
const codex = "gpt-6-astra";
const models: ModelOption[] = [
  { id: opus, label: "Claude Opus 5.5", backend: "pi", effortLevels: ["low", "max"] },
  {
    id: gemini,
    label: "Gemini 4 Carbon",
    backend: "pi",
    effortLevels: ["low", "high"],
    defaultEffort: "high",
  },
  { id: codex, label: "GPT-6 Astra", backend: "codex" },
];
const signedOut: CodexAuthState = {
  cliAvailable: true,
  authenticated: false,
  status: "unauthenticated",
  checkedAt: 1,
};
const signedIn = { ...signedOut, authenticated: true, status: "authenticated" } as const;
const noop = () => {};
const preset = { name: "Kisara", avatar: "k", color: "#fff" };
const add = (props: Partial<ComponentProps<typeof AddAgentDialog>> = {}) => (
  <AddAgentDialog presets={[preset]} models={models} onClose={noop} onAdd={noop} {...props} />
);
const setup = (props: Partial<ComponentProps<typeof CodexSetupDialog>> = {}) => (
  <CodexSetupDialog
    codexAuth={signedOut}
    rechecking={false}
    onRecheck={noop}
    onClose={noop}
    {...props}
  />
);

function openModelList(view: ReturnType<typeof render>) {
  const trigger = view.getByRole("combobox", { name: "Model" });
  if (trigger.getAttribute("aria-expanded") !== "true") fireEvent.click(trigger);
  return { trigger, listbox: view.getByRole("listbox") };
}

function chooseModelOption(view: ReturnType<typeof render>, name: string | RegExp) {
  const { listbox } = openModelList(view);
  fireEvent.click(within(listbox).getByRole("option", { name }));
}

afterEach(() => {
  vi.unstubAllGlobals();
  Reflect.deleteProperty(document, "execCommand");
});

it("adds with the chosen preset and drops an unsupported effort on a model change", () => {
  const onAdd = vi.fn();
  const view = render(
    add({
      onAdd,
      presets: [
        { ...preset, model: gemini, effort: "high" },
        { ...preset, name: "A", model: opus, effort: "max" },
      ],
    }),
  );
  const trigger = view.getByRole("combobox", { name: "Model" });
  const effort = view.getByLabelText("Reasoning effort") as HTMLSelectElement;
  expect(trigger.textContent).toContain("Gemini 4 Carbon");
  expect(effort.value).toBe("high");
  fireEvent.click(view.getByText("A"));
  expect(trigger.textContent).toContain("Claude Opus 5.5");
  expect(effort.value).toBe("max");
  chooseModelOption(view, "Carbon");
  expect(trigger.textContent).toContain("Gemini 4 Carbon");
  expect([...effort.options].map((o) => o.textContent)).toEqual(["default (high)", "low", "high"]);
  fireEvent.click(view.getByRole("button", { name: "Add" }));
  expect(onAdd).toHaveBeenCalledExactlyOnceWith("A", gemini, "k", "#fff", undefined);
});

it("selects the matching Gemini slug for a preset even if Pi only advertises the other pool", () => {
  const onAdd = vi.fn();
  const id = "google-ai-ultra/gemini-4-neon";
  const view = render(
    add({
      onAdd,
      presets: [{ ...preset, model: "antigravity-acp/gemini-4-neon", effort: "high" }],
      models: [...models, { id, label: "Gemini 4 Neon", backend: "pi", effortLevels: ["high"] }],
    }),
  );
  expect(view.getByRole("combobox", { name: "Model" }).textContent).toContain("Gemini 4 Neon");
  expect((view.getByLabelText("Reasoning effort") as HTMLSelectElement).value).toBe("high");
  fireEvent.click(view.getByRole("button", { name: "Add" }));
  expect(onAdd).toHaveBeenCalledExactlyOnceWith("Kisara", id, "k", "#fff", "high");
});

it("keeps a legacy ACP preset's implied effort when its model becomes canonical", () => {
  const onAdd = vi.fn();
  const canonical = "antigravity-acp/claude-opus-5-5";
  const view = render(
    add({
      onAdd,
      presets: [{ ...preset, model: "antigravity-acp/claude-opus-5-5-high", name: "Perseus" }],
      models: [
        {
          id: canonical,
          label: "Claude Opus 5.5",
          backend: "pi",
          effortLevels: ["low", "medium", "high"],
        },
      ],
    }),
  );
  expect(view.getByRole("combobox", { name: "Model" }).textContent).toContain("Claude Opus 5.5");
  expect((view.getByLabelText("Reasoning effort") as HTMLSelectElement).value).toBe("high");
  fireEvent.click(view.getByRole("button", { name: "Add" }));
  expect(onAdd).toHaveBeenCalledExactlyOnceWith("Perseus", canonical, "k", "#fff", "high");
});

it("opens setup without adding an agent, unlocks after sign-in, and falls back on sign-out", () => {
  const onAdd = vi.fn();
  const onOpenCodexSetup = vi.fn();
  const form = (codexAuth: CodexAuthState) => add({ codexAuth, onAdd, onOpenCodexSetup });
  const view = render(form(signedOut));
  const { trigger, listbox } = openModelList(view);
  expect(within(listbox).queryByRole("option", { name: /GPT-6 Astra/ })).toBeNull();
  const codexGroup = within(listbox).getByRole("group", { name: "Codex" });
  fireEvent.click(within(codexGroup).getByRole("option", { name: "Codex (not signed in)" }));
  expect(onOpenCodexSetup).toHaveBeenCalledOnce();
  expect(onAdd).not.toHaveBeenCalled();
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(trigger.textContent).toContain("Claude Opus 5.5");

  view.rerender(form(signedIn));
  chooseModelOption(view, "GPT-6 Astra");
  expect(trigger.textContent).toContain("GPT-6 Astra");

  view.rerender(form(signedOut));
  expect(trigger.textContent).toContain("Claude Opus 5.5");
});

it("disables Add and model picker when there is no usable model and no CLI for setup", () => {
  const view = render(
    add({
      models: models.filter((m) => m.backend === "codex"),
      codexAuth: { ...signedOut, cliAvailable: false, status: "unavailable" },
    }),
  );
  expect((view.getByRole("button", { name: "Add" }) as HTMLButtonElement).disabled).toBe(true);
  const trigger = view.getByRole("combobox", { name: "Model" }) as HTMLButtonElement;
  expect(trigger.disabled).toBe(true);
  expect(trigger.textContent).toContain("No models available");
  expect(view.queryByText("Codex (not signed in)")).toBeNull();
});

it("keeps setup open after failed Re-check and closes after successful retry", () => {
  const onRecheck = vi.fn();
  const onClose = vi.fn();
  const dialog = (props: Parameters<typeof setup>[0] = {}) =>
    setup({ onRecheck, onClose, ...props });
  const view = render(dialog());
  fireEvent.click(view.getByRole("button", { name: "Re-check" }));
  view.rerender(dialog({ rechecking: true }));
  expect((view.getByRole("button", { name: "Checking…" }) as HTMLButtonElement).disabled).toBe(
    true,
  );
  view.rerender(dialog({ codexAuth: { ...signedOut, status: "error", error: "daemon busy" } }));
  expect(view.getByRole("status").textContent).toContain("Check failed: daemon busy");
  expect(onClose).not.toHaveBeenCalled();
  fireEvent.click(view.getByRole("button", { name: "Re-check" }));
  view.rerender(dialog({ rechecking: true }));
  view.rerender(dialog({ codexAuth: signedIn }));
  expect(onRecheck).toHaveBeenCalledTimes(2);
  expect(onClose).toHaveBeenCalledOnce();
});

it("reports copy failure when clipboard access and fallback are blocked", async () => {
  const writeText = vi.fn(() => Promise.reject(new Error("blocked")));
  vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
  document.execCommand = vi.fn().mockReturnValue(false);
  const view = render(setup());
  fireEvent.click(view.getByRole("button", { name: "Copy" }));
  await view.findByRole("button", { name: "Copy failed" });
  expect(writeText).toHaveBeenCalledExactlyOnceWith(CODEX_LOGIN_COMMAND);
});

it("shows Add Agent only for its owning workspace when another project is sealed", () => {
  const projects = [
    project("sealed", { status: "sealed" }),
    project("active", { status: "active" }),
  ];
  const workspaces = projects.map(({ id }) =>
    workspace(id, { projectLink: { projectId: id, role: "lead" } }),
  );
  const { result } = renderHook(() =>
    useWorkspaceDialogs({ activeWsId: "sealed", projects, pendingDialogs: [] }),
  );
  const connection = {
    presets: [preset],
    models,
    codexAuth: signedIn,
    recheckingCodexAuth: false,
    recheckCodexAuth: noop,
    hosts: [],
    dirSuggestions: { prefix: "", dirs: [] },
    listDirs: noop,
    createWorkspace: noop,
    createProject: noop,
    purgeArchived: noop,
    sealProject: noop,
    deleteProject: noop,
    addAgent: vi.fn(),
    interrupt: noop,
    setUiDialogDraft: noop,
    respondUiDialog: () => false,
  };
  const modal = () => (
    <WorkspaceModals
      dialogs={result.current}
      projects={projects}
      workspaces={workspaces}
      connection={connection}
    />
  );
  act(() => result.current.openAddAgent("sealed"));
  const view = render(modal());
  expect(view.queryByRole("dialog", { name: "Add Agent" })).toBeNull();

  act(() => result.current.openAddAgent("active"));
  view.rerender(modal());
  expect(view.getByRole("dialog", { name: "Add Agent" })).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Add" }));
  expect(connection.addAgent).toHaveBeenCalledExactlyOnceWith(
    "active",
    "Kisara",
    opus,
    "k",
    "#fff",
    undefined,
  );
});

it("groups by harness and family, collapses Gemini 4 and Helium dual pools, and omits single-harness band", () => {
  const catalog: ModelOption[] = [
    {
      id: "antigravity-acp/claude-opus-5-5",
      label: "Claude Opus 5.5",
      backend: "pi",
      effortLevels: ["low", "medium", "high"],
    },
    {
      id: "antigravity-acp/claude-sonnet-5-5",
      label: "Claude Sonnet 5.5",
      backend: "pi",
      effortLevels: ["low", "medium", "high"],
    },
    {
      id: "antigravity-acp/gemini-4-carbon",
      label: "Gemini 4 Carbon",
      backend: "pi",
      effortLevels: ["low", "medium", "high"],
    },
    {
      id: "google-ai-ultra/gemini-4-carbon",
      label: "Gemini 4 Carbon",
      backend: "pi",
      effortLevels: ["low", "medium", "high"],
    },
    {
      id: "antigravity-acp/gemini-4-hydrogen",
      label: "Gemini 4 Hydrogen",
      backend: "pi",
      effortLevels: ["low", "medium", "high", "xhigh"],
    },
    {
      id: "google-ai-ultra/gemini-4-hydrogen",
      label: "Gemini 4 Hydrogen",
      backend: "pi",
      effortLevels: ["low", "medium", "high", "xhigh"],
    },
    {
      id: "antigravity-acp/gemini-4-neon",
      label: "Gemini 4 Neon",
      backend: "pi",
      effortLevels: ["low", "medium", "high", "xhigh"],
    },
    {
      id: "google-ai-ultra/gemini-4-neon",
      label: "Gemini 4 Neon",
      backend: "pi",
      effortLevels: ["low", "medium", "high", "xhigh"],
    },
    {
      id: "antigravity-acp/gemini-helium",
      label: "Gemini Helium",
      backend: "pi",
      effortLevels: ["low", "medium", "high", "xhigh"],
    },
    {
      id: "google-ai-ultra/gemini-helium",
      label: "Gemini Helium",
      backend: "pi",
      effortLevels: ["low", "medium", "high", "xhigh"],
    },
    { id: "deepseek/deepseek-v4.1-flash", label: "DeepSeek V4.1 Flash", backend: "pi" },
    { id: "deepseek/deepseek-v4-pro", label: "DeepSeek V4 Pro", backend: "pi" },
    { id: "google-ai-ultra/gemini-3.5-flash-lite", label: "Gemini 3.5 Flash-Lite", backend: "pi" },
    { id: "kimi-coding/k3.1-pro", label: "Kimi K3.1 Pro", backend: "pi" },
    { id: "kimi-coding/k3.1-pro-highspeed", label: "Kimi K3.1 Pro Highspeed", backend: "pi" },
    { id: "openai-codex/gpt-6.2-sol", label: "GPT-6.2-Sol", backend: "pi" },
    { id: "cursor/composer-2.5", label: "Composer 2.5", backend: "pi" },
    { id: "gpt-6.2-sol[1m]", label: "GPT-6.2-Sol (1M)", backend: "codex" },
    { id: "gpt-6.1-terra[1m]", label: "GPT-6.1 Terra (1M)", backend: "codex" },
  ];
  const onAdd = vi.fn();
  const view = render(add({ models: catalog, codexAuth: signedIn, onAdd }));
  const { trigger, listbox } = openModelList(view);

  // Closed/trigger text keeps full unambiguous model name.
  expect(trigger.textContent).toContain("Claude Opus 5.5");

  // Both harnesses render when Pi and Codex are present.
  const piGroup = within(listbox).getByRole("group", { name: "𝝿" });
  const codexGroup = within(listbox).getByRole("group", { name: "Codex" });
  expect(
    within(piGroup)
      .getAllByRole("option")
      .map((el) => el.textContent),
  ).toEqual([
    "Opus 5.5",
    "Sonnet 5.5",
    "Carbon",
    "Hydrogen",
    "Neon",
    "Helium",
    "3.5 Flash-Lite",
    "V4.1 Flash",
    "V4 Pro",
    "K3.1 Pro",
    "K3.1 Pro Highspeed",
    "GPT-6.2-Sol",
    "Composer 2.5",
  ]);
  // Unknown family (Cursor) falls back to text-only bookmark with no broken icon.
  const cursorGroup = within(piGroup).getByRole("group", { name: "Cursor" });
  expect(cursorGroup.querySelector(".ms-family-icon")).toBeNull();

  // Codex keeps GPT- prefix and renders 1M micro-tag cleanly.
  expect(
    within(codexGroup)
      .getAllByRole("option")
      .map((el) => el.textContent),
  ).toEqual(["GPT-6.2-Sol1M", "GPT-6.1 Terra1M"]);

  // Selecting deduplicated Helium preserves xhigh effort and submits the priority pool ID.
  fireEvent.click(within(piGroup).getByRole("option", { name: "Helium" }));
  expect(trigger.textContent).toContain("Gemini Helium");
  const effort = view.getByLabelText("Reasoning effort") as HTMLSelectElement;
  expect([...effort.options].map((o) => o.value)).toEqual(["", "low", "medium", "high", "xhigh"]);
  fireEvent.change(effort, { target: { value: "xhigh" } });
  fireEvent.click(view.getByRole("button", { name: "Add" }));
  expect(onAdd).toHaveBeenCalledExactlyOnceWith(
    "Kisara",
    "antigravity-acp/gemini-helium",
    "k",
    "#fff",
    "xhigh",
  );

  // Reversed pool priority puts google-ai-ultra first, and single-backend catalog omits harness bands.
  const ultraFirst = [
    catalog[9], // google-ai-ultra/gemini-helium
    catalog[8], // antigravity-acp/gemini-helium
  ];
  view.rerender(add({ models: ultraFirst, codexAuth: signedIn, onAdd }));
  const { listbox: singleListbox } = openModelList(view);
  expect(within(singleListbox).queryByRole("group", { name: "𝝿" })).toBeNull();
  expect(
    within(singleListbox)
      .getAllByRole("option")
      .map((el) => el.textContent),
  ).toEqual(["Helium"]);
});

it("supports keyboard navigation and closes only the popover on Escape without dismissing AddAgentDialog", () => {
  const onClose = vi.fn();
  const onAdd = vi.fn();
  const view = render(add({ onClose, onAdd }));
  const trigger = view.getByRole("combobox", { name: "Model" });
  trigger.focus();

  // ArrowDown opens, End jumps to Codex option, Home returns to first, type-ahead jumps to Carbon.
  fireEvent.keyDown(trigger, { key: "ArrowDown" });
  const listbox = view.getByRole("listbox");
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  fireEvent.keyDown(trigger, { key: "End" });
  expect(document.getElementById(trigger.getAttribute("aria-activedescendant")!)?.textContent).toBe(
    "GPT-6 Astra",
  );
  fireEvent.keyDown(trigger, { key: "Home" });
  expect(document.getElementById(trigger.getAttribute("aria-activedescendant")!)?.textContent).toBe(
    "Opus 5.5",
  );
  fireEvent.keyDown(trigger, { key: "c" });
  expect(document.getElementById(trigger.getAttribute("aria-activedescendant")!)?.textContent).toBe(
    "Carbon",
  );

  // First Escape closes only the ModelSelect popover; AddAgentDialog stays open.
  fireEvent.keyDown(trigger, { key: "Escape" });
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(view.queryByRole("listbox")).toBeNull();
  expect(onClose).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(trigger);

  // Open again, pick GPT-6 Astra with Enter, then Escape closes the dialog.
  fireEvent.keyDown(trigger, { key: " " });
  expect(listbox).toBeTruthy();
  fireEvent.keyDown(trigger, { key: "End" });
  fireEvent.keyDown(trigger, { key: "Enter" });
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(trigger.textContent).toContain("GPT-6 Astra");

  fireEvent.keyDown(trigger, { key: "Escape" });
  expect(onClose).toHaveBeenCalledOnce();
});
