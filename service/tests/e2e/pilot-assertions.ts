/// <reference lib="dom" />

import { type ChildProcess } from "node:child_process";
import { type Page } from "playwright";
import { expect } from "vitest";

export async function waitForState<T>(
  label: string,
  read: () => T | Promise<T>,
  ready: (state: T) => boolean,
) {
  let last: T | undefined;
  try {
    await expect
      .poll(
        async () => {
          last = await read();
          return ready(last);
        },
        { timeout: 6_000, interval: 40 },
      )
      .toBe(true);
  } catch (cause) {
    throw new Error(`${label}; last state: ${JSON.stringify(last)}`, { cause });
  }
  return last as T;
}

export function expectProcessExit(child: ChildProcess, expectedCode = 0): Promise<void> {
  return new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    const off = () => {
      clearTimeout(timer);
      child.off("error", failed);
      child.off("close", closed);
    };
    const closed = (code: number | null, signal: NodeJS.Signals | null) => {
      off();
      resolve({ code, signal });
    };
    const failed = (error: Error) => {
      off();
      reject(error);
    };
    const timer = setTimeout(
      () =>
        failed(
          new Error(
            `Child ${child.pid ?? "(not started)"} did not close; exit=${child.exitCode} signal=${child.signalCode}`,
          ),
        ),
      6_000,
    );
    child.once("error", failed);
    child.once("close", closed);
  }).then((exit) => expect(exit).toEqual({ code: expectedCode, signal: null }));
}

export type ExpectedBrowserError = { channel: string; message: string | RegExp };
export function observeBrowserErrors(page: Page) {
  const errors: { channel: string; message: string }[] = [];
  page.on("console", (m) => {
    if (m.type() === "error") errors.push({ channel: "console", message: m.text() });
  });
  page.on("pageerror", (e) => errors.push({ channel: "page", message: e.message }));
  // Opt in to exact occurrences; a broad filter can hide new failures.
  return (expected: ExpectedBrowserError[] = []) =>
    expect(errors).toEqual(
      expected.map(({ channel, message }) => ({
        channel,
        message:
          typeof message === "string" ? message : (expect.stringMatching(message) as unknown),
      })),
    );
}

export function transcriptState(page: Page) {
  return page.locator(".messages").evaluate((messages) => ({
    rows: Array.from(messages.querySelectorAll("[id^=msg-]"), (row) => {
      // Compare the regular transcript, independent of local expansion state.
      const transcript = row.cloneNode(true) as Element;
      transcript
        .querySelectorAll(".subagent-details, .subagent-header .trace-header-toggle")
        .forEach((node) => node.remove());
      return {
        id: row.id,
        text: Array.from(
          transcript.querySelectorAll(".message-content"),
          (body) => body.textContent,
        ),
        queue: row.querySelector(".queued-badge")?.textContent ?? null,
        canRemove: !!row.querySelector(".queued-cancel"),
        subagents: Array.from(transcript.querySelectorAll(".subagent-item"), (card) => ({
          label: card.querySelector(".subagent-desc")?.textContent,
          status: card.className,
        })),
      };
    }),
  }));
}

export async function expectEquivalent(
  page: Page,
  expected: Awaited<ReturnType<typeof transcriptState>>,
) {
  await expect
    .poll(() => transcriptState(page), {
      timeout: 6_000,
      message: "live and newly hydrated transcript/queue/child cards agree",
    })
    .toEqual(expected);
}

export function stableGeometry(page: Page, anchor: string) {
  return page.locator(".messages").evaluate((messages, selector) => {
    const target = messages.querySelector(selector);
    if (!target) throw new Error("Reading anchor is not rendered");
    const bounds = messages.getBoundingClientRect();
    return { width: bounds.width, anchor: target.getBoundingClientRect().top - bounds.top };
  }, anchor);
}
