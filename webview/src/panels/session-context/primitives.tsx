import { useMemo } from "react";
import type { ReactNode, SVGProps } from "react";
import { toJsxRuntime } from "hast-util-to-jsx-runtime";
import { Fragment, jsx, jsxs } from "react/jsx-runtime";
import type { ContextPreviewKind } from "../../../../shared/session-context";
import { highlightTree } from "../../ui/highlight";
import {
  diffLineClassName,
  HIGHLIGHT_LANGUAGE_ALIASES,
  MAX_HIGHLIGHT_CHARS,
  MAX_HIGHLIGHT_LINES,
} from "./helpers";

export function CenteredSvgText(props: SVGProps<SVGTextElement>) {
  return <text dominantBaseline="central" textAnchor="middle" {...props} />;
}

export type SvgBarRectProps = {
  width: number;
  height: number;
  fill?: string;
  opacity?: number;
  className?: string;
} & SVGProps<SVGRectElement>;

export function SvgBarRect({ width, height, fill, opacity, className, ...rest }: SvgBarRectProps) {
  return (
    <rect
      width={width}
      height={height}
      fill={fill}
      opacity={opacity}
      className={className}
      {...rest}
    />
  );
}

export function DonutArcCircle(props: SVGProps<SVGCircleElement>) {
  return (
    <circle
      cx={46}
      cy={46}
      r={38}
      fill="none"
      strokeWidth={8.5}
      transform="rotate(-90 46 46)"
      {...props}
    />
  );
}

export interface SectionHeaderProps {
  title: string;
  subtitle?: ReactNode;
  subtitleClassName?: string;
  trailing?: ReactNode;
}

export function SectionHeader({
  title,
  subtitle,
  subtitleClassName,
  trailing,
}: SectionHeaderProps) {
  const titleElement = <span className="ctx-sec-title">{title}</span>;
  return (
    <div className="ctx-sec-head">
      {subtitle ? (
        <div className="ctx-sec-title-group">
          {titleElement}
          <span className={subtitleClassName ?? "ctx-sec-sub ctx-tnum"}>{subtitle}</span>
        </div>
      ) : (
        titleElement
      )}
      {trailing}
    </div>
  );
}

export interface PanelButtonProps {
  children: ReactNode;
  onClick: () => void;
  disabled?: boolean;
  className?: string;
}

export function PanelButton({ children, onClick, disabled, className }: PanelButtonProps) {
  return (
    <button
      type="button"
      className={className ?? "panel-btn"}
      disabled={disabled}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

export function BrowserNote({
  role,
  children,
}: {
  role?: "alert" | "status";
  children: ReactNode;
}) {
  return (
    <div className="ctx-browser-note" role={role}>
      {children}
    </div>
  );
}

export interface ErrorBannerProps {
  message: string;
  actionLabel: string;
  onAction: () => void;
  className?: string;
}

export function ErrorBanner({ message, actionLabel, onAction, className }: ErrorBannerProps) {
  return (
    <div className={className ?? "ctx-browser-note"} role="alert">
      <span>{message}</span>
      <PanelButton onClick={onAction}>{actionLabel}</PanelButton>
    </div>
  );
}

export function CodePreviewBox({
  text,
  kind,
  language,
}: {
  text: string;
  kind: ContextPreviewKind;
  language?: string;
}) {
  const rawLines = useMemo(() => (text ? text.split("\n", MAX_HIGHLIGHT_LINES + 1) : []), [text]);
  const exceedsLineLimit = rawLines.length > MAX_HIGHLIGHT_LINES;
  const highlightedLines = useMemo((): ReactNode[] | null => {
    if (exceedsLineLimit || text.length > MAX_HIGHLIGHT_CHARS) return null;
    const rawLanguage = kind === "diff" ? "diff" : language;
    const normalizedLanguage = rawLanguage
      ? (HIGHLIGHT_LANGUAGE_ALIASES.get(rawLanguage) ?? rawLanguage)
      : undefined;
    if (!normalizedLanguage) return null;
    return rawLines.map((line) => {
      const tree = highlightTree(normalizedLanguage, line);
      return tree ? (toJsxRuntime(tree, { Fragment, jsx, jsxs }) as ReactNode) : line;
    });
  }, [text, kind, language, rawLines, exceedsLineLimit]);

  if (exceedsLineLimit) return <pre className="ctx-code-box ctx-code-plain">{text}</pre>;
  return (
    <div className="ctx-code-box hljs">
      {rawLines.map((line, index) => (
        <div
          key={index}
          className={`ctx-code-line${kind === "diff" ? diffLineClassName(line) : ""}`}
        >
          <span className="ctx-code-ln">{index + 1}</span>
          <span className="ctx-code-text">
            {highlightedLines ? highlightedLines[index] : line || " "}
          </span>
        </div>
      ))}
    </div>
  );
}
