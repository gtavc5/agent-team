import { AgentAvatar } from "../workspace/avatar";
import { useServerSelector } from "../state/serverContext";
import type { Root, ElementContent } from "hast";
import { parseQueryClauses } from "../../../shared/search-query";
import type { SearchHit } from "../domain/client";
import { formatRelative } from "../ui/format";
import { memo, useEffect, useState } from "react";
import Markdown from "react-markdown";
import { prepareSource } from "../chat/mdSource";

// A result is a single navigation target. Don't fetch embedded media or nest
// clickable links, file references and code-card actions inside an option.
const Snippet = memo(function Snippet({ text, term }: { text: string; term: string }) {
  const source = prepareSource(text);
  const [math, setMath] = useState<typeof import("../chat/mathPlugins")>();
  useEffect(() => {
    if (source.hasMath && !math) void import("../chat/mathPlugins").then(setMath, () => {});
  }, [source.hasMath, math]);
  if (source.hasMath && !math) return text;
  return (
    <Markdown
      disallowedElements={["a", "img"]}
      unwrapDisallowed
      remarkPlugins={source.hasMath && math ? [[...math.mathRemark]] : []}
      rehypePlugins={source.hasMath && math ? [[...math.mathRehype]] : [markTerms(term)]}
    >
      {source.text}
    </Markdown>
  );
});

// Mark rendered words, keeping Markdown syntax and KaTeX input intact.
function markTerms(query: string) {
  const terms = parseQueryClauses(query)
    .flat()
    .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const pattern = new RegExp("(" + terms.join("|") + ")", "iu");
  const mark = (node: ElementContent): ElementContent | ElementContent[] => {
    if (node.type === "element") node.children = node.children.flatMap(mark);
    if (node.type !== "text") return node;
    return node.value.split(pattern).map((value, i) => {
      const text = { type: "text" as const, value };
      return i % 2 ? { type: "element", tagName: "mark", properties: {}, children: [text] } : text;
    });
  };
  return () => (tree: Root) => {
    if (!terms.length) return;
    for (const node of tree.children) if (node.type === "element") mark(node);
  };
}

const labels = {
  file: "File",
  code: "Code",
  note: "Note",
  board: "Board",
  said: "Message",
  aside: "Aside",
  subagent: "Subagent",
  tool_call: "Tool",
  thinking: "Thinking",
  tool_output: "Output",
};

export default function Hit({
  hit,
  term,
  scoped,
}: {
  hit: SearchHit;
  term: string;
  scoped: boolean;
}) {
  const { kind = "said", path, line, workspaceName, snippet, timestamp } = hit;
  const location = path && `${path}${line ? `:${line}` : ""}`;
  const title = location || hit.targetId || workspaceName;
  const agent = useServerSelector((s) => {
    if (!hit.agentId) return;
    const list = kind === "aside" ? s.asides : s.workspaces;
    return list.find((w) => w.id === hit.workspaceId)?.agents.find((a) => a.id === hit.agentId);
  });
  const code = kind === "code";
  const at = code ? snippet.toLowerCase().indexOf(term.toLowerCase()) : -1;
  return (
    <>
      {agent ? (
        <span className="palette-author">
          <AgentAvatar agent={agent} size={22} inline />
        </span>
      ) : (
        <span className="palette-type" data-kind={kind}>
          {labels[kind]}
        </span>
      )}
      <div className="palette-main">
        <strong title={title}>
          {title !== workspaceName && <span className="palette-project clip">{workspaceName}</span>}
          {agent && <span className="clip palette-author-name">{agent.name}</span>}
          {!(scoped && agent) && (
            <span className={agent ? "palette-origin clip" : "clip"}>{title}</span>
          )}
        </strong>
        {kind !== "file" && (
          <div className="palette-hit">
            {code ? (
              <code>
                {at < 0 ? (
                  snippet
                ) : (
                  <>
                    {snippet.slice(0, at)}
                    <mark>{snippet.slice(at, at + term.length)}</mark>
                    {snippet.slice(at + term.length)}
                  </>
                )}
              </code>
            ) : (
              <Snippet text={snippet} term={term} />
            )}
          </div>
        )}
      </div>
      <span className="tnum">
        {location || hit.targetId ? "Open" : timestamp > 0 && formatRelative(timestamp)}
      </span>
    </>
  );
}
