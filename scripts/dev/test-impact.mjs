import { execFileSync } from "node:child_process";
import { globSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { REPO_ROOT } from "./script-paths.mjs";
import { importSpecifiers, resolveSource } from "./source-syntax.ts";
import { fastFiles, offlinePiJourneys } from "./test-tiers.mjs";

const browser = (name) => `webview/tests/browser/${name}.browser.test.tsx`;
const e2e = (name) => `service/tests/e2e/${name}.test.ts`;
const panels = e2e("journey-panels-agents");
const realistic = e2e("journey-realistic-usage");
const demo = e2e("demo-browser");
const annotations = e2e("journey-annotations");
const sidebar = browser("sidebar");
const workbench = browser("workbench");

// Black-box coverage across bundles, HTTP, sockets and the global CSS entry.
// Match every applicable row. Keep file names explicit so renames fail the contract test.
export const domains = {
  sidebar: [
    /\/sidebar\/|SidebarPane|\/quota\//,
    sidebar,
    browser("appearance"),
    browser("glass-shell"),
    panels,
    realistic,
    demo,
    e2e("telemetry-browser"),
  ],
  archive: [/archive|project\/(manager|store)|workspace\/state/i, sidebar, panels, demo, realistic],
  workspace: [
    /\/workspace\/|workspace-hub/,
    browser("glass-shell"),
    workbench,
    panels,
    realistic,
    demo,
  ],
  composer: [
    /\/composer\//,
    browser("draft-selection"),
    browser("glass-shell"),
    browser("reader"),
    browser("visual-contract"),
    browser("voice-input"),
    workbench,
    annotations,
    realistic,
  ],
  voice: [
    /voice/i,
    browser("voice-input"),
    "webview/tests/voice-input.test.tsx",
    "service/tests/unit/voice.test.ts",
  ],
  selection: [
    /selection|select|annotation|region|capture|penTools|textInk/i,
    browser("aside-ink"),
    browser("draft-selection"),
    browser("region-capture"),
    browser("reader"),
    annotations,
  ],
  board: [
    /\/project\//,
    browser("region-capture"),
    panels,
    demo,
    e2e("journey-document-reader"),
    e2e("journey-markdown-images"),
  ],
  usage: [/usage|session-?context/i, browser("usage"), browser("region-capture"), panels],
  reader: [
    /\/(chat|viewport|documents|media)\/|history|transcript/i,
    browser("reader"),
    browser("raw-viewer"),
    browser("visual-contract"),
    workbench,
    e2e("journey-history"),
    e2e("journey-document-reader"),
    e2e("journey-markdown-images"),
    e2e("journey-mermaid"),
    e2e("journey-pilot-subagent"),
    realistic,
    e2e("telemetry-browser"),
  ],
  diff: [
    /\/(panels|repo)\//,
    workbench,
    browser("glass-shell"),
    browser("region-capture"),
    panels,
    demo,
    e2e("journey-document-reader"),
    e2e("journey-markdown-images"),
  ],
  push: [
    /push/i,
    sidebar,
    "webview/tests/sidebar-diagnostics.test.tsx",
    "webview/tests/push-worker.test.ts",
    "service/tests/unit/web-push.test.ts",
    panels,
  ],
  acp: [
    /acp[-/]/,
    "service/tests/unit/acp-provider.test.ts",
    "service/tests/unit/agy-bridge.test.ts",
    e2e("pi-extension"),
  ],
  pi: [/session\/pi[.-]|subagent/i, e2e("pi-extension"), e2e("journey-pilot-subagent")],
  codex: [/codex/i, browser("codex-setup"), "service/tests/unit/codex-session.test.ts"],
  deploy: [
    /deploy|preview|builds/i,
    browser("ui-builds"),
    e2e("journey-ui-preview"),
    "service/tests/unit/deploy.test.ts",
  ],
  http: [
    /server\/(http|auth|browser-bridge)/,
    e2e("browser-bridge"),
    e2e("telemetry-browser"),
    demo,
    e2e("journey-ui-preview"),
    e2e("journey-markdown-images"),
  ],
  queue: [
    /queue|delivery|dispatcher|stopControl/i,
    realistic,
    demo,
    "webview/tests/queue-journey.test.tsx",
  ],
  aside: [/aside/i, browser("aside"), browser("aside-ink"), sidebar, panels],
};

const slash = (file) => file.replaceAll("\\", "/");
const local = (file) => slash(relative(REPO_ROOT, file));
const glob = (patterns) => globSync(patterns, { cwd: REPO_ROOT }).map(slash).sort();
const offline = new Set(offlinePiJourneys.map((file) => "service/" + file));

export function suite(file) {
  if (/^scripts\/dev\/[^/]+\.test\.(ts|mjs)$/.test(file)) return "tooling";
  if (/^service\/tests\/e2e\/.*\.test\.ts$/.test(file)) return "e2e";
  if (/^service\/tests\/(?!e2e\/).*\.test\.(ts|mjs)$/.test(file)) return "service";
  if (/^webview\/tests\/browser\/.*\.browser\.test\.tsx?$/.test(file)) return "browser";
  if (/^webview\/tests\/(?!browser\/).*\.test\.tsx?$/.test(file)) return "webview";
}

const roots =
  /^(service\/src\/(server\/server|index)\.ts|webview\/src\/(App\.tsx|main\.tsx|shell\/WorkspaceView\.tsx|styles\.css|shell\.css|ui\/(base|controls)\.css))$/;
const source = /^(service|webview)\/src\/[^/]+\//;
const wire =
  /\/(server\/(ws-router|ws-hub|transcript-wire)|state\/(clientStore|serverClient|wsTransport))\.ts$/;

function reverseImports() {
  const graph = new Map();
  for (const file of glob([
    "{service,webview}/{src,tests}/**/*.{ts,tsx,js,mjs}",
    "shared/**/*.ts",
    "scripts/dev/**/*.{ts,mjs}",
  ])) {
    const absolute = resolve(REPO_ROOT, file);
    for (const spec of importSpecifiers(absolute, readFileSync(absolute, "utf8"))) {
      const name = spec.split("?")[0];
      const dep = name.endsWith(".css")
        ? resolve(dirname(absolute), name)
        : resolveSource(absolute, name);
      if (!dep) continue;
      const key = local(dep);
      if (!graph.has(key)) graph.set(key, new Set());
      graph.get(key).add(file);
    }
  }
  return graph;
}

function consumers(graph, file, stopAtShell) {
  const seen = new Set([file]);
  for (const dep of seen) {
    if (stopAtShell && roots.test(dep)) continue;
    for (const parent of graph.get(dep) ?? []) seen.add(parent);
  }
  return seen;
}

// Units have one primary tag. Explicit domain mappings can add secondary tags.
const owners = {
  sidebar: /^(sidebar-|quota|oauth-quota|gemini-|pwa|debugSnapshot)/,
  archive: /^(history|server-history|workspace-backup|summary)/,
  workspace:
    /^(workspace-(?!backup)|server$|state|ws-router|client-store|recovery-|context-clear|lifecycle-|task|session-tasks|schedule|app$|components|dialog-|lazy-|ui$|agents-|add-agent|panel-actions|worker-report|network-)/,
  composer: /^(composer-|ime|attachment-)/,
  voice: /^voice/,
  selection: /^(multi-select|copy)/,
  board: /^(board-|issues|objectives|notes-|projects|project-|cross-project|lead-|server-projects)/,
  usage: /^(usage|session-context|telemetry)/,
  reader: /^(chat-|markdown|diagram-|message-|viewport|view-image|replayFixture)/,
  diff: /^(diff|git|dirs|files-panel|filesystem-)/,
  push: /^(push-|web-push)/,
  acp: /^(acp-|agy-|ccpa-)/,
  pi: /^(pi-(?!delivery)|local-pi|subagent-|panel-bridge|sentinel)/,
  codex: /^(codex-|presets|model-discovery)/,
  deploy: /^(deploy|web-build|previews|instance-|system|runtime-|apfs-|config|compatibility)/,
  http: /^(http|html-preview)/,
  queue: /^(queue-|pi-delivery)/,
  aside: /^aside/,
  tooling: /^(capture-|import-boundaries|test-|corpus-|export-anon-)/,
};

export const slowTags = Object.keys(owners);

function testFiles() {
  return glob([
    "{service,webview}/tests/**/*.test.{ts,tsx,mjs}",
    "scripts/dev/*.test.{ts,mjs}",
  ]).filter(suite);
}

export function planSlow(tags) {
  if (!tags.length || tags.some((tag) => !slowTags.includes(tag)))
    throw Error(`Specify Slow tags explicitly. Available tags: ${slowTags.join(", ")}`);
  const fast = new Set(
    glob(
      Object.entries(fastFiles).flatMap(([workspace, patterns]) =>
        patterns.map((pattern) => workspace + "/" + pattern),
      ),
    ),
  );
  const selected = [];
  let skipped = 0;
  for (const file of testFiles()) {
    if (offline.has(file)) continue;
    if (fast.has(file)) {
      skipped++;
      continue;
    }
    const name = file.split("/").at(-1).split(".test.")[0];
    const journey = ["browser", "e2e"].includes(suite(file));
    const primary = journey ? [] : slowTags.filter((tag) => owners[tag].test(name));
    const matches = slowTags.filter((tag) => primary.includes(tag) || domains[tag]?.includes(file));
    if (!matches.length || (!journey && primary.length !== 1))
      throw Error(`Expected Slow ownership for ${file}, got [${matches}]`);
    const reasons = matches.filter((tag) => tags.includes(tag));
    if (reasons.length) selected.push({ file, suite: suite(file), reasons });
    else skipped++;
  }
  return { mode: "slow", tags, selected, skipped, reasons: [] };
}

export const isIgnoredDoc = (file) => /^(docs\/|\.agents\/.*\.md$|[^/]+\.md$)/.test(file);

export function planImpact(changed) {
  const files = [...new Set(changed)].sort();
  const tests = testFiles();
  const selected = new Map();
  const reasons = [];
  const removed = [];
  const add = (test, reason) => {
    if (!selected.has(test)) selected.set(test, []);
    selected.get(test).push(reason);
  };
  const production = [];
  for (const file of files) {
    if (suite(file)) {
      if (tests.includes(file)) add(file, "changed test");
      else removed.push(file);
    } else if (isIgnoredDoc(file)) continue;
    else if (
      !source.test(file) ||
      roots.test(file) ||
      wire.test(file) ||
      !statSync(resolve(REPO_ROOT, file), { throwIfNoEntry: false })?.isFile()
    )
      reasons.push(`full: global, unsupported or missing input: ${file}`);
    else production.push(file);
  }
  if (new Set(production.map((file) => file.split("/").slice(0, 3).join("/"))).size >= 4)
    reasons.push(`full: four or more subsystems: ${production.join(", ")}`);
  if (production.length && !reasons.length) {
    const graph = reverseImports();
    for (const file of production) {
      const direct = consumers(graph, file, true);
      const sources = [...direct].filter((dep) => source.test(dep));
      const tags = Object.entries(domains).filter(([, [pattern]]) =>
        sources.some((dep) => pattern.test(dep)),
      );
      for (const [tag, [, ...targets]] of tags)
        for (const target of targets) {
          if (!tests.includes(target)) throw Error(`Missing ${tag} test: ${target}`);
          add(target, `${tag}: ${file}`);
        }
      const all = consumers(graph, file, false);
      // A journey booting Server or App does not exercise every route or panel.
      // For mapped modules only, tags own that edge. Keep all unit dependencies.
      const journeys = tags.length ? direct : all;
      let covered = tags.length > 0;
      for (const test of tests) {
        if (offline.has(test)) continue;
        const imports = ["browser", "e2e"].includes(suite(test)) ? journeys : all;
        if (imports.has(test)) {
          add(test, `imports: ${file}`);
          covered = true;
        }
      }
      if (!covered) reasons.push(`full: no known coverage: ${file}`);
    }
  }
  const notes = [...reasons, ...removed.map((file) => `removed test: ${file}`)];
  if (reasons.length) return { ...planSlow(slowTags), mode: "full", files, reasons: notes };
  return {
    mode: "targeted",
    files,
    reasons: notes,
    selected: tests
      .filter((file) => selected.has(file))
      .map((file) => ({ file, suite: suite(file), reasons: selected.get(file) })),
    skipped: tests.filter((file) => !selected.has(file) && !offline.has(file)).length,
  };
}

export function impactArgs(args, slow = false) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      files: { type: "boolean" },
      "dry-run": { type: "boolean" },
      json: { type: "boolean" },
    },
  });
  const git = (...flags) =>
    execFileSync("git", flags, { cwd: REPO_ROOT, encoding: "utf8" }).split("\0").filter(Boolean);
  const dryRun = values.json || values["dry-run"];
  if (slow) {
    if (values.files) throw Error("Use test:impact for exact files.");
    return { plan: planSlow([...new Set(positionals)]), json: values.json, dryRun };
  }
  let files;
  if (values.files) {
    if (!positionals.length) throw Error("--files needs at least one file");
    files = positionals.map((arg) => {
      const file = local(resolve(REPO_ROOT, slash(arg)));
      if (
        isAbsolute(file) ||
        file === ".." ||
        file.startsWith("../") ||
        (!dryRun && !statSync(resolve(REPO_ROOT, file), { throwIfNoEntry: false })?.isFile())
      )
        throw Error(`Expected a repository file: ${arg}`);
      return file;
    });
  } else {
    if (positionals.length > 1) throw Error("Use one Git base or --files <paths>");
    files = [
      ...git(
        "diff",
        "--name-only",
        "--no-renames",
        "-z",
        "--end-of-options",
        positionals[0] ?? "HEAD",
        "--",
      ),
      ...git("ls-files", "--others", "--exclude-standard", "-z"),
    ];
  }
  return { plan: planImpact(files), json: values.json, dryRun };
}
