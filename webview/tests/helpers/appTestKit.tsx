import type { ComponentProps } from "react";
import { act } from "@testing-library/react";
import { vi } from "vitest";
import { MessageItem } from "../../src/chat/messages";
import type { Message } from "../../src/domain/client";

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

export function messageView(agents: ComponentProps<typeof MessageItem>["agents"]) {
  return (msg: Message, props: Omit<ComponentProps<typeof MessageItem>, "msg" | "agents"> = {}) => (
    <MessageItem msg={msg} agents={agents} {...props} />
  );
}
