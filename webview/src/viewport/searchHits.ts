import { parseQueryClauses } from "../../../shared/search-query";

// A rendered term can span inline Markdown or several syntax tokens.
function matches(target: HTMLElement, query: string) {
  const clauses = parseQueryClauses(query);
  const ranges: Range[] = [];
  for (const body of target.querySelectorAll(".message-content,.system-message-body")) {
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    let text = "";
    const nodes: { node: Node; start: number }[] = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement!;
      if (
        !node.nodeValue ||
        parent.closest(
          '.step-group,.subagent-item,button:not(.issue-ref),[aria-hidden="true"],[hidden],script,style',
        )
      )
        continue;
      nodes.push({ node, start: text.length });
      text += node.nodeValue;
    }
    const lower = text.toLowerCase();
    const matched = clauses.filter((c) => c.every((t) => lower.includes(t.toLowerCase())));
    const terms = [...new Set((matched.length ? matched : clauses).flat())].sort(
      (a, b) => b.length - a.length,
    );
    if (!terms.length) continue;
    const pattern = new RegExp(
      terms.map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"),
      "giu",
    );
    let i = 0;
    for (const hit of text.matchAll(pattern)) {
      const end = hit.index + hit[0].length;
      while (nodes[i + 1]?.start <= hit.index) i++;
      const range = document.createRange();
      range.setStart(nodes[i].node, hit.index - nodes[i].start);
      while (nodes[i + 1]?.start < end) i++;
      range.setEnd(nodes[i].node, end - nodes[i].start);
      ranges.push(range);
    }
  }
  return ranges;
}

export class SearchHits {
  private ranges: Range[] = [];
  private index = 0;
  private observer: MutationObserver;
  private resize?: ResizeObserver;
  private overlay?: HTMLElement;
  constructor(
    readonly target: HTMLElement,
    query: string,
    private update: (index: number, count: number) => void,
    dismiss: () => void,
  ) {
    const collect = () => {
      this.ranges = matches(target, query);
      this.index = Math.min(this.index, Math.max(0, this.ranges.length - 1));
      this.paint();
    };
    this.observer = new MutationObserver((records) => {
      if (!target.isConnected) return dismiss();
      if (records.some((record) => target.contains(record.target))) collect();
    });
    this.observer.observe(target.closest("[data-transcript-row]") ?? target, {
      subtree: true,
      childList: true,
      characterData: true,
    });
    target.dataset.searchTarget = "";
    if (!globalThis.CSS?.highlights && typeof ResizeObserver !== "undefined") {
      this.resize = new ResizeObserver(() => this.paint());
      this.resize.observe(target);
    }
    collect();
  }
  private paint() {
    const current = this.ranges[this.index];
    if (globalThis.CSS?.highlights && typeof Highlight !== "undefined") {
      const all = new Highlight();
      for (const range of this.ranges) all.add(range);
      CSS.highlights.set("search-hits", all);
      CSS.highlights.set("search-current", current ? new Highlight(current) : new Highlight());
    } else if (this.target.getClientRects().length) {
      // Keep the fallback outside React's text nodes and the observed subtree.
      this.overlay?.remove();
      const layer = document.createElement("div");
      layer.className = "search-marks";
      layer.setAttribute("aria-hidden", "true");
      this.target.after(layer);
      const box = layer.getBoundingClientRect();
      for (const range of this.ranges)
        for (const rect of range.getClientRects()) {
          const mark = document.createElement("span");
          Object.assign(mark.style, {
            left: rect.left - box.left + "px",
            top: rect.top - box.top + "px",
            width: rect.width + "px",
            height: rect.height + "px",
          });
          if (current === range) mark.className = "current";
          layer.append(mark);
        }
      this.overlay = layer;
    }
    this.update(this.index, this.ranges.length);
  }
  center(host: HTMLElement, delta = 0) {
    if (!this.ranges.length) return false;
    if (delta) {
      this.index = (this.index + delta + this.ranges.length) % this.ranges.length;
      this.paint();
    }
    const range = this.ranges[this.index];
    for (
      let fold = range.startContainer.parentElement?.closest("details");
      fold;
      fold = fold.parentElement?.closest("details")
    )
      fold.open = true;
    const rect = range.getClientRects?.()[0];
    if (!rect) return false;
    // Range has no scrollIntoView. Center its first line within the transcript.
    for (
      let parent = range.startContainer.parentElement;
      parent && parent !== host;
      parent = parent.parentElement
    ) {
      if (parent.scrollWidth <= parent.clientWidth) continue;
      const bounds = parent.getBoundingClientRect();
      const line = range.getClientRects()[0];
      if (line.left < bounds.left || line.right > bounds.right)
        parent.scrollLeft += line.left - bounds.left - parent.clientWidth / 2;
    }
    const box = host.getBoundingClientRect();
    host.scrollTop += rect.top + rect.height / 2 - box.top - host.clientHeight / 2;
    return true;
  }
  dispose() {
    this.observer.disconnect();
    this.resize?.disconnect();
    delete this.target.dataset.searchTarget;
    this.overlay?.remove();
    globalThis.CSS?.highlights?.delete("search-hits");
    globalThis.CSS?.highlights?.delete("search-current");
  }
}
