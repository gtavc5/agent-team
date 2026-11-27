import type { ComponentProps } from "react";
import { act, fireEvent, render } from "@testing-library/react";
import { expect, vi } from "vitest";
import { MessageItem, StepGroup } from "../../src/chat/messages";
import type { Message, StreamEvent } from "../../src/state/useServer";
import { CreateWorkspaceDialog } from "../../src/workspace/dialogs";

export const event = (kind: string, fields: Partial<StreamEvent> = {}): StreamEvent => ({
  kind,
  content: "",
  ...fields,
});

export const advanceTime = (ms: number) =>
  act(() => {
    vi.advanceTimersByTime(ms);
  });

export function messageView(agents: ComponentProps<typeof MessageItem>["agents"]) {
  return (msg: Message, props: Omit<ComponentProps<typeof MessageItem>, "msg" | "agents"> = {}) => (
    <MessageItem msg={msg} agents={agents} {...props} />
  );
}

export function renderStep(
  events: StreamEvent[],
  props: Pick<ComponentProps<typeof StepGroup>, "defaultOpen"> = {},
) {
  return render(<StepGroup group={{ step: 0, events }} {...props} />);
}

export function expectStaticStep(
  { container, queryByRole }: ReturnType<typeof render>,
  text: string,
) {
  const header = container.querySelector<HTMLElement>(".step-header")!;
  expect(header.textContent).toBe(text);
  expect(header.classList.contains("step-header-static")).toBe(true);
  expect(queryByRole("button", { name: "Expand steps" })).toBeNull();
  expect(container.querySelector(".events-list")).toBeNull();
  expect(container.querySelector(".trace-collapse")).toBeNull();
  fireEvent.click(header);
  expect(container.querySelector(".events-list")).toBeNull();
}

type CreateDialogOptions = Partial<
  Pick<ComponentProps<typeof CreateWorkspaceDialog>, "hosts" | "initialPath" | "projectFolders">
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
