import { Component, type ReactNode } from "react";

function MessageRenderError({ id }: { id: string }) {
  const tr = useT();
  return (
    <div id={id} className="message-render-error" tabIndex={-1}>
      {tr("renderError")}
    </div>
  );
}

import { useT } from "../ui/i18n/chat";
// One broken message (an old persisted event missing a field, an unexpected
// shape) must not blank the whole transcript.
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
      return <MessageRenderError id={`msg-${this.props.messageId}`} />;
    }
    return this.props.children;
  }
}
