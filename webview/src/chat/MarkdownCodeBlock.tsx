import { createContext, useContext, type ReactNode } from "react";
import { CodeCard, type CodeCardProps } from "./CodeCard";

const InMarkdownPreview = createContext(false);

export function MarkdownCodeBlock({ preview, ...props }: CodeCardProps & { preview: ReactNode }) {
  const nested = useContext(InMarkdownPreview);
  return (
    <CodeCard
      {...props}
      label="Markdown"
      preview={
        !nested && (
          <InMarkdownPreview.Provider value={true}>
            <div className="md-card-preview">{preview}</div>
          </InMarkdownPreview.Provider>
        )
      }
    />
  );
}
