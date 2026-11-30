import { render } from "@testing-library/react";
import type { CSSProperties, ReactNode } from "react";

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

export const get = (root: ParentNode, selector: string) =>
  root.querySelector<HTMLElement>(selector)!;
export const rect = (element: Element | Range) => element.getBoundingClientRect();
