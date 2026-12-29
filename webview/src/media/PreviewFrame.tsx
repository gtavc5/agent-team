import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import {
  buildSnippetSrcdoc,
  previewToken,
  type HtmlPreviewMode,
  type HtmlViewportPreset,
} from "./htmlPreviewPolicy";
import { bindPreview, setPreviewViewport } from "./previewSelection";

export function PreviewFrame({
  documentId,
  url,
  source,
  title,
  label = title,
  mode,
  style,
  viewport = "responsive",
}: {
  documentId?: string;
  url?: string;
  source?: string;
  title: string;
  label?: string;
  mode: HtmlPreviewMode;
  style?: CSSProperties;
  viewport?: HtmlViewportPreset;
}) {
  const ref = useRef<HTMLIFrameElement>(null);
  const [snippetId] = useState(previewToken);
  const id = documentId ?? snippetId;
  const binding = useMemo(() => {
    const token = previewToken();
    return {
      token,
      src: url ? `${url}?embed=${token}` : undefined,
      srcDoc: source === undefined ? undefined : buildSnippetSrcdoc(source, mode, token),
    };
  }, [url, source, mode]);
  useLayoutEffect(() => bindPreview(ref.current!, binding.token, id, label), [binding, id, label]);
  useLayoutEffect(() => setPreviewViewport(ref.current!, viewport), [viewport, binding]);
  return (
    <iframe
      key={binding.token}
      ref={ref}
      title={title}
      className="html-preview-frame"
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      src={binding.src}
      srcDoc={binding.srcDoc}
      style={style}
    />
  );
}
