export interface MdNode {
  type: string;
  value?: string;
  url?: string;
  position?: { start?: { offset?: number }; end?: { offset?: number } };
  children?: MdNode[];
  data?: { hName?: string; hProperties?: Record<string, unknown> };
}

const ALERT_LABELS: Record<string, string> = {
  note: "Note",
  tip: "Tip",
  important: "Important",
  warning: "Warning",
  caution: "Caution",
};
const ALERT_MARKER = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(?:\r?\n|$)/i;

function formatAlert(node: MdNode, source: string) {
  const paragraph = node.children?.[0];
  const head = paragraph?.children?.[0];
  if (paragraph?.type !== "paragraph" || head?.type !== "text" || !head.value) return;
  const marker = ALERT_MARKER.exec(head.value);
  const start = head.position?.start?.offset;
  if (!marker || (start !== undefined && source[start] === "\\")) return;

  const kind = marker[1].toLowerCase();
  head.value = head.value.slice(marker[0].length);
  if (!head.value) {
    paragraph.children!.shift();
    if (paragraph.children![0]?.type === "break") paragraph.children!.shift();
    if (!paragraph.children!.length) node.children!.shift();
  }
  node.data = {
    hProperties: { className: ["md-alert", `md-alert-${kind}`], "data-alert-type": kind },
  };
  node.children!.unshift({
    type: "alertTitle",
    data: { hName: "p", hProperties: { className: ["md-alert-title"] } },
    children: [{ type: "text", value: ALERT_LABELS[kind] }],
  });
}

export function remarkAlerts() {
  return (tree: MdNode, file: { value: unknown }) => {
    const source = typeof file.value === "string" ? file.value : "";
    const walk = (node: MdNode) => {
      if (node.type === "blockquote") formatAlert(node, source);
      node.children?.forEach(walk);
    };
    walk(tree);
  };
}
