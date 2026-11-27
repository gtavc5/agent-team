import { render } from "@testing-library/react";
import type { CSSProperties, ReactNode } from "react";
import { expect } from "vitest";
import { cdp } from "vitest/browser";
import { SubAgentItem } from "../../src/chat/messages";
import type { SubAgentInfo } from "../../src/state/useServer";

export function Transcript({ children, style }: { children: ReactNode; style?: CSSProperties }) {
  return (
    <div className="messages" style={style}>
      {children}
    </div>
  );
}

export function renderTranscript(children: ReactNode, style?: CSSProperties) {
  return render(<Transcript style={style}>{children}</Transcript>);
}

export function subagentEvent<T extends SubAgentInfo>(
  kind: "subagent_start" | "subagent_done" | "subagent_enrichment",
  subagent: T,
) {
  return { kind, content: "", subagent };
}

export function traceCard(subagent: SubAgentInfo, onCancel?: (taskId: string) => void) {
  return <SubAgentItem ev={subagentEvent("subagent_start", subagent)} onCancel={onCancel} />;
}

export const get = (root: ParentNode, selector: string) =>
  root.querySelector<HTMLElement>(selector)!;
export const rect = (element: Element | Range) => element.getBoundingClientRect();
export const style = (element: Element) => getComputedStyle(element);

export function textRange(element: Element) {
  const range = document.createRange();
  range.selectNodeContents(element);
  return range;
}

export function lines(element: Element) {
  return new Set([...textRange(element).getClientRects()].map((line) => line.top)).size;
}

export function expectNoHorizontalOverflow(element: HTMLElement, slack: number) {
  expect(element.scrollWidth).toBeLessThanOrEqual(element.clientWidth + slack);
}

export function expectEllipsis(element: HTMLElement) {
  expect(element.scrollWidth).toBeGreaterThan(element.clientWidth);
  expect(style(element).textOverflow).toBe("ellipsis");
}

export function expectBalancedInsets(box: Element, first: Element, last: Element, label?: string) {
  const { top, bottom } = rect(box);
  const topInset = rect(first).top - top;
  const bottomInset = bottom - rect(last).bottom;
  expect(
    Math.abs(topInset - bottomInset),
    label && `${label}: ${topInset}px top, ${bottomInset}px bottom`,
  ).toBeLessThanOrEqual(1);
}

export function resolveColor(root: HTMLElement, color: string) {
  const probe = document.createElement("span");
  probe.style.color = color;
  root.append(probe);
  try {
    return style(probe).color;
  } finally {
    probe.remove();
  }
}

const themes = ["light", "dark"] as const;
export const themedWidths = (widths: readonly number[]) =>
  widths.flatMap((width) => themes.map((theme) => ({ width, theme })));

export function reducedMotion(value?: "reduce" | "no-preference") {
  return cdp().send("Emulation.setEmulatedMedia", {
    features: value === undefined ? [] : [{ name: "prefers-reduced-motion", value }],
  });
}
