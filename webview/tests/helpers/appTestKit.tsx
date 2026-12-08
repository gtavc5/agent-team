import type { ComponentProps } from "react";
import { act, render } from "@testing-library/react";
import { vi } from "vitest";
import { MessageItem } from "../../src/chat/messages";
import type { Message } from "../../src/domain/client";
import { CreateWorkspaceDialog } from "../../src/workspace/dialogs";

export { streamEvent as event } from "./fixtures";
export const advanceTime = (ms: number) =>
  act(() => {
    vi.advanceTimersByTime(ms);
  });

export const flushEffects = (action?: () => void) =>
  act(() => {
    action?.();
    return Promise.resolve();
  });

export async function flushLazyFilesPanel(action?: () => void) {
  await act(async () => {
    action?.();
    await import("../../src/panels/FilesPanel");
  });
  await flushEffects();
}

export function selectCode(root: ParentNode) {
  act(() => {
    const range = document.createRange();
    range.selectNodeContents(root.querySelector(".code-text")!);
    const selection = document.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
  });
}

export function messageView(agents: ComponentProps<typeof MessageItem>["agents"]) {
  return (msg: Message, props: Omit<ComponentProps<typeof MessageItem>, "msg" | "agents"> = {}) => (
    <MessageItem msg={msg} agents={agents} {...props} />
  );
}

type CreateDialogOptions = Partial<
  Pick<
    ComponentProps<typeof CreateWorkspaceDialog>,
    "hosts" | "initialPath" | "projectFolders" | "onClose"
  >
>;

export function renderCreateDialog(props: CreateDialogOptions = {}) {
  const onCreate = vi.fn();
  const onListDirs = vi.fn();
  const dialog = (dirSuggestions = { prefix: "", dirs: [] as string[] }) => (
    <CreateWorkspaceDialog
      hosts={[{ id: "local", label: "Local", type: "local", connected: true }]}
      onClose={() => {}}
      onCreate={onCreate}
      onListDirs={onListDirs}
      {...props}
      dirSuggestions={dirSuggestions}
    />
  );
  const view = render(dialog());
  const suggest = (prefix: string, ...dirs: string[]) => view.rerender(dialog({ prefix, dirs }));
  return { ...view, onCreate, onListDirs, suggest };
}
