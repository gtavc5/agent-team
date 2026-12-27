import { relative, resolve, sep } from "node:path";

// A file DAG can still contain cycles between whole packages. Project each
// edge at the nearest common directory, grouping its loose files under ".".
type Graph = Map<string, Set<string>>;

function addPackageEdge(graphs: Map<string, Graph>, from: string, to: string) {
  const left = from.split("/");
  const right = to.split("/");
  let depth = 0;
  while (depth < Math.min(left.length, right.length) - 1 && left[depth] === right[depth]) depth++;
  const source = depth === left.length - 1 ? "." : left[depth];
  const target = depth === right.length - 1 ? "." : right[depth];
  if (source === target) return;
  const scope = left.slice(0, depth).join("/");
  let graph = graphs.get(scope);
  if (!graph) graphs.set(scope, (graph = new Map()));
  let edges = graph.get(source);
  if (!edges) graph.set(source, (edges = new Set()));
  edges.add(target);
}

function assertAcyclicPackages(scope: string, graph: Graph) {
  const indices = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const active = new Set<string>();
  function visit(node: string) {
    const index = indices.size;
    indices.set(node, index);
    low.set(node, index);
    stack.push(node);
    active.add(node);
    for (const next of graph.get(node) ?? []) {
      if (!indices.has(next)) {
        visit(next);
        low.set(node, Math.min(low.get(node)!, low.get(next)!));
      } else if (active.has(next)) low.set(node, Math.min(low.get(node)!, indices.get(next)!));
    }
    if (low.get(node) !== index) return;
    const component: string[] = [];
    for (;;) {
      const member = stack.pop()!;
      active.delete(member);
      component.push(member);
      if (member === node) break;
    }
    if (component.length > 1)
      throw Error(`Package cycle in ${scope}: ${component.sort().join(", ")}`);
  }
  for (const node of graph.keys()) if (!indices.has(node)) visit(node);
}

const acpSeams = new Map([
  [
    "acp-provider",
    new Set([
      "session/acp/adapter.ts",
      "session/acp/capabilities.ts",
      "session/acp/failure.ts",
      "session/acp/process-exit.ts",
      "server/acp-quota-source.ts",
      "server/diagnostics.ts",
      "server/quota-service.ts",
      "usage/context-acp.ts",
    ]),
  ],
  [
    "acp-proxy",
    new Set([
      "session/acp/adapter.ts",
      "session/acp/failure.ts",
      "server/server.ts",
      "server/diagnostics.ts",
    ]),
  ],
]);

const portable = (root: string, file: string) => relative(root, file).split(sep).join("/");

export class ImportBoundaries {
  private readonly graphs = new Map<string, Graph>();
  private readonly service: string;
  private readonly root: string;
  private crossRootImport?: string;

  constructor(repo: string) {
    this.service = resolve(repo, "service/src");
    this.root = repo;
  }
  add(file: string, dep: string) {
    const target = portable(this.service, dep).split("/")[0];
    const allowed = acpSeams.get(target);
    if (allowed) {
      const source = portable(this.service, file);
      if (!source.startsWith(target + "/") && !allowed.has(source))
        throw Error(`ACP quarantine: ${source} imports ${portable(this.service, dep)}`);
    }
    const to = portable(this.root, dep);
    if (to.startsWith("../")) return;
    const from = portable(this.root, file);
    const app = to.split("/", 1)[0];
    if ((app === "service" || app === "webview") && !from.startsWith(app + "/"))
      this.crossRootImport ??= `${from} imports ${to}`;
    addPackageEdge(this.graphs, from, to);
  }
  check() {
    for (const [scope, graph] of this.graphs)
      assertAcyclicPackages(resolve(this.root, scope), graph);
    if (this.crossRootImport) throw Error(`Cross-root import: ${this.crossRootImport}`);
  }
}
