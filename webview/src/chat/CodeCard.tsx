import { useState, type ComponentProps, type ReactNode } from "react";
import { CopyButton } from "../ui/CopyButton";
import { SegmentedControl } from "../ui/SegmentedControl";

const modes = [
  { value: "preview", label: "Preview" },
  { value: "source", label: "Source" },
] as const;

export interface CodeCardProps {
  lang: string;
  source: string;
  preProps: ComponentProps<"pre">;
  children: ReactNode;
}

export function CodeCard({
  lang,
  source,
  children,
  preProps,
  label,
  preview,
  actions,
  notice,
}: CodeCardProps & {
  label: string;
  preview?: ReactNode;
  actions?: ReactNode;
  notice?: string;
}) {
  const [mode, setMode] = useState<"preview" | "source">("preview");
  const showingPreview = preview && mode === "preview";
  return (
    <div className="code-card" data-code-lang={lang} data-code-source={source}>
      <div className="code-card-bar">
        <span className="code-card-label">
          {lang.toLowerCase()}
          {notice && (!preview || showingPreview) && ` · ${notice}`}
        </span>
        {showingPreview && actions}
        {preview && (
          <SegmentedControl
            label={`${label} view mode`}
            value={mode}
            options={modes}
            onChange={setMode}
          />
        )}
        <CopyButton text={() => source} source={source} />
      </div>
      {showingPreview ? preview : <pre {...preProps}>{children}</pre>}
    </div>
  );
}
