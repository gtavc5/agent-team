import { detectHtmlFeatures } from "../../../shared/html-features";
import { useState } from "react";
import { buildSnippetSrcdoc, sandboxAttrFor } from "../media/htmlPreviewPolicy";
import { CodeCard, type CodeCardProps } from "./CodeCard";

export function HtmlCodeBlock({ streaming, ...props }: CodeCardProps & { streaming: boolean }) {
  const [enabled, setEnabled] = useState(false);
  const mode = enabled ? "interactive" : "static";
  const { hasScripts, hasExternalRefs } = detectHtmlFeatures(props.source);

  return (
    <CodeCard
      {...props}
      label="HTML"
      notice={
        streaming ? "Incomplete fence" : hasExternalRefs ? "External resources blocked" : undefined
      }
      actions={
        hasScripts && (
          <button
            type="button"
            className="btn-ghost"
            aria-pressed={enabled}
            title={enabled ? "Disable JavaScript" : "Run JavaScript in sandbox"}
            onClick={() => setEnabled(!enabled)}
          >
            {enabled ? "JS On" : "Run JS"}
          </button>
        )
      }
      preview={
        !streaming && (
          <div className="html-preview is-compact">
            <iframe
              key={mode}
              title="HTML snippet preview"
              className="html-preview-frame"
              sandbox={sandboxAttrFor(mode)}
              referrerPolicy="no-referrer"
              srcDoc={buildSnippetSrcdoc(props.source, mode)}
            />
          </div>
        )
      }
    />
  );
}
