import { useEffect, useRef, useState } from "react";
import { copyText } from "./clipboard";
import { Icon } from "./Icon";
import { useT } from "./i18n/chat";

type CopyProps = {
  label?: string;
  icon?: "copy" | "copyPath" | "copyImage";
  className?: string;
  disabled?: boolean;
  // A viewer can replace the source without remounting the toolbar.
  source?: unknown;
} & ({ text: () => string } | { copy: (signal: AbortSignal) => Promise<void> });

export function CopyButton(props: CopyProps) {
  const tr = useT();
  const { label = tr("copy"), icon = "copy", className, disabled, source } = props;
  const [feedback, setFeedback] = useState<"" | "copied" | "failed">("");
  const pending = useRef<AbortController | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => {
    setFeedback("");
    return () => {
      pending.current?.abort();
      pending.current = null;
      clearTimeout(timer.current);
    };
  }, [source]);

  async function copy() {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    clearTimeout(timer.current);
    setFeedback("");
    let ok = false;
    try {
      if ("text" in props) ok = await copyText(props.text());
      else {
        await props.copy(controller.signal);
        ok = true;
      }
    } catch {
      // The platform can reject a clipboard write even after activation.
    }
    if (controller.signal.aborted) return;
    pending.current = null;
    setFeedback(ok ? "copied" : "failed");
    timer.current = setTimeout(() => setFeedback(""), 1500);
  }

  const shown =
    feedback === "copied" ? tr("copied") : feedback === "failed" ? tr("copyFailed") : label;
  return (
    <button
      type="button"
      className={className ? `copy-btn ${className}` : "copy-btn"}
      aria-label={shown}
      title={shown}
      disabled={disabled}
      onClick={() => void copy()}
    >
      <Icon name={!feedback ? icon : feedback === "copied" ? "check" : "alert"} />
    </button>
  );
}
