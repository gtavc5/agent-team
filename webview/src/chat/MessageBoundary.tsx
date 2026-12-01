import { Component, type ReactNode } from "react";

export class MessageBoundary extends Component<
  { children: ReactNode; messageId: string },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }
  componentDidCatch(err: unknown): void {
    console.error("[render] message", this.props.messageId, err);
  }
  render(): ReactNode {
    if (this.state.failed) {
      return (
        <div id={`msg-${this.props.messageId}`} className="message-render-error" tabIndex={-1}>
          This message could not be rendered.
        </div>
      );
    }
    return this.props.children;
  }
}
