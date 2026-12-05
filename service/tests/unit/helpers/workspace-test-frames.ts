import { expect } from "vitest";
import type { Message } from "../../../src/workspace/types";
import type { Workspace } from "../../../src/workspace/workspace";

export type Frame = Record<string, unknown>;

export const frameOfType = (type: string) => (frame: Frame) => frame.type === type;
export const workspaceFrame = (type: string, workspaceId: string) => (frame: Frame) =>
  frame.type === type && frame.workspaceId === workspaceId;

export const initialFrame = (frames: Frame[]) => frames.find(frameOfType("init"))!;

export function initialWorkspace(frames: Frame[], id: string) {
  const workspaces = initialFrame(frames).workspaces as ReturnType<Workspace["getInfo"]>[];
  return workspaces.find((workspace) => workspace.id === id)!;
}

export function newMessageFrames(frames: Frame[]) {
  return frames.filter(frameOfType("new_message")).map((frame) => frame.message as Message);
}

export function expectNoContext(agent: { context?: unknown }) {
  expect(agent).not.toHaveProperty("context");
}
