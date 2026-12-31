import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import {
  globSync,
  readFileSync,
  statSync,
  mkdtempDisposableSync,
  mkdirSync,
  writeFileSync,
  unlinkSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { REPO_ROOT } from "./script-paths.mjs";
import { ciOnlyFiles, fastFiles, mixedFiles, offlinePiJourneys } from "./test-tiers.mjs";
import {
  domains,
  impactArgs,
  planImpact,
  planSlow,
  sharedShell,
  slowTags,
  suite,
} from "./test-impact.mjs";

test("exact test paths override harness fallback, even across runners", () => {
  const files = [
    "scripts/dev/test-impact.test.mjs",
    "service/tests/e2e/journey-markdown-images.test.ts",
    "service/tests/unit/web-push.test.ts",
    "webview/tests/browser/voice-input.browser.test.tsx",
    "webview/tests/voice-input.test.tsx",
  ];
  const { plan, dryRun } = impactArgs(["--json", "--files", ...files, files[0]]);
  assert.ok(dryRun);
  assert.equal(plan.mode, "targeted");
  assert.deepEqual(
    plan.selected.map((test) => test.file),
    files,
  );
  assert.deepEqual(
    plan.selected.map((test) => test.suite),
    ["tooling", "e2e", "service", "browser", "webview"],
  );
});

test("real import chains and overlapping journey tags select only affected files", () => {
  const sidebar = "webview/src/sidebar/Sidebar.tsx";
  const voice = "webview/src/composer/useVoiceRecorder.ts";
  const push = "service/src/push/transport.ts";
  const plan = planImpact([voice, push, sidebar]);
  assert.equal(plan.mode, "targeted");
  const selected = new Map(plan.selected.map((test) => [test.file, test.reasons]));
  const expectReason = (file, reason) =>
    assert.ok(selected.get(file)?.includes(reason), file + " " + reason);
  const actions = "webview/tests/browser/sidebar-project-actions.browser.test.tsx";
  expectReason(actions, `sidebar: ${sidebar}`);
  expectReason("webview/tests/pi-project-ui.test.tsx", `imports: ${sidebar}`);
  assert.ok(!selected.has("service/tests/e2e/demo-browser.test.ts"));
  expectReason("service/tests/unit/server-projects.test.ts", `imports: ${push}`);
  expectReason("service/tests/unit/web-push.test.ts", `push: ${push}`);
  expectReason(actions, `push: ${push}`);
  expectReason("webview/tests/voice-input.test.tsx", `imports: ${voice}`);
  expectReason("webview/tests/browser/voice-input.browser.test.tsx", `voice: ${voice}`);
  assert.ok(!selected.has("service/tests/e2e/journey-mermaid.test.ts"));
  assert.ok(!selected.has("service/tests/e2e/pi-deterministic.test.ts"));
});

test("composer geometry and shared Markdown navigation survive the shell boundary", () => {
  const stop = "webview/src/composer/StopControl.tsx";
  const css = "webview/src/composer/composer.css";
  const markdown = "webview/src/chat/markdown.tsx";
  const { selected } = planImpact([stop, css, markdown]);
  const affected = (target, source) =>
    selected.some(
      ({ file, reasons }) => file === target && reasons.some((reason) => reason.endsWith(source)),
    );
  assert.equal(new Set(selected.map((test) => test.file)).size, selected.length);
  for (const source of [stop, css])
    assert.ok(affected("webview/tests/browser/voice-input.browser.test.tsx", source));
  assert.ok(affected("service/tests/e2e/journey-mermaid.test.ts", markdown));
  assert.ok(affected("service/tests/e2e/journey-markdown-images.test.ts", markdown));
  assert.ok(!selected.some(({ file }) => file === "service/tests/e2e/demo-browser.test.ts"));
});

test("shared shells reach their browser consumers without widening isolated panel leaves", () => {
  const panel = "webview/src/panels/SidePanel.tsx";
  const codex = "webview/tests/browser/codex-setup.browser.test.tsx";
  const images = "service/tests/e2e/journey-markdown-images.test.ts";
  const voice = "webview/tests/browser/voice-input.browser.test.tsx";
  const preview = "service/tests/e2e/journey-ui-preview.test.ts";
  const scenarios = [
    [panel, [codex, images]],
    ["webview/src/panels/panel-shell.css", [codex, images]],
    ["webview/src/panels/Rail.tsx", [codex, images]],
    ["webview/src/panels/useWorkspacePanels.ts", [codex, images]],
    ["webview/src/workspace/dialogs.css", [codex, images]],
    ["webview/src/workspace/DialogFrame.tsx", [codex]],
    ["webview/src/ui/selectionOverlay.ts", [codex, voice, preview]],
    ["webview/src/ui/useExitMotion.ts", [codex, voice, preview]],
  ];
  const plan = planImpact(scenarios.map(([input]) => input));
  assert.equal(plan.mode, "targeted");
  for (const [input, expected] of scenarios)
    for (const file of expected)
      assert.ok(
        plan.selected.some(
          (item) =>
            item.file === file && item.reasons.some((reason) => reason.endsWith(`: ${input}`)),
        ),
        `${input} -> ${file}`,
      );
  const leaf = planImpact(["webview/src/panels/FilesPanel.tsx"]);
  assert.equal(leaf.mode, "targeted");
  assert.ok(!leaf.selected.some(({ file }) => file === codex));
});

test("CI-only files stay out of Slow and automatic impact but run by exact or changed path", () => {
  const file = "webview/tests/browser/codex-setup.browser.test.tsx";
  const tiers = { ciOnly: [file] };
  assert.ok(planSlow(["codex"]).selected.some((item) => item.file === file));
  assert.ok(!planSlow(slowTags, tiers).selected.some((item) => item.file === file));
  const panel = "webview/src/panels/SidePanel.tsx";
  assert.ok(!planImpact([panel], tiers).selected.some((item) => item.file === file));
  const changed = planImpact([panel, file], tiers).selected.find((item) => item.file === file);
  assert.deepEqual(changed, { file, suite: "browser", reasons: ["changed test"] });
  assert.deepEqual(impactArgs(["--files", file], false, tiers).plan.selected, [changed]);
  const full = planImpact([file, "package.json"], tiers);
  assert.equal(full.mode, "full");
  assert.deepEqual(full.explicit, [changed]);
  assert.equal(full.selected.filter((item) => item.file === file).length, 1);
  for (const ciFile of ciOnlyFiles) {
    assert.ok(!planSlow(slowTags).selected.some((item) => item.file === ciFile), ciFile);
    assert.deepEqual(
      impactArgs(["--files", ciFile]).plan.selected.map((item) => item.file),
      [ciFile],
    );
  }
});

test("verify-ci is owned by the tooling Slow tag", () => {
  const file = "scripts/dev/verify-ci.test.ts";
  assert.deepEqual(
    planSlow(["tooling"]).selected.find((item) => item.file === file),
    {
      file,
      suite: "tooling",
      reasons: ["tooling"],
    },
  );
});

test("global edits explain full Slow and preserve its Fast and CI exclusions", () => {
  for (const file of [
    "scripts/dev/run-tests.mjs",
    "package-lock.json",
    "shared/protocol.ts",
    "shared/ws-protocol.ts",
    "webview/src/ui/base.css",
    "webview/src/shell/WorkspaceView.tsx",
    "service/src/server/server.ts",
  ]) {
    const plan = planImpact([file]);
    assert.equal(plan.mode, "full");
    assert.ok(plan.reasons.some((reason) => reason.includes(file)));
    const files = plan.selected.map((test) => test.file);
    assert.ok(files.includes("service/tests/unit/server-projects.test.ts"));
    assert.ok(files.includes("webview/tests/pi-project-ui.test.tsx"));
    assert.ok(!files.includes("webview/tests/liveness.test.tsx"));
    assert.ok(!files.includes("webview/tests/aside.test.tsx"));
    for (const file of offlinePiJourneys) assert.ok(!files.includes(`service/${file}`));
  }
});

test("global changes keep removed tests visible in the preview", () => {
  const removed = "service/tests/unit/deleted.test.ts";
  const plan = planImpact([removed, "package.json"]);
  assert.ok(plan.reasons.some((reason) => reason.includes(removed)));
});

test("every domain target exists and belongs to a test runner", () => {
  for (const [, ...files] of [...Object.values(domains), ...Object.values(sharedShell)])
    for (const file of files) {
      assert.ok(suite(file), file);
      assert.ok(statSync(join(REPO_ROOT, file)).isFile(), file);
    }
});

test("Slow requires explicit tags and merges overlapping journeys once", () => {
  for (const tags of [[], ["all"], ["*"], ["voice", "unknown"]])
    assert.throws(() => planSlow(tags), /explicitly/);
  const { plan } = impactArgs(["--dry-run", "composer", "voice", "voice"], true);
  const files = plan.selected.map((test) => test.file);
  assert.equal(files.filter((file) => file.endsWith("voice-input.browser.test.tsx")).length, 1);
  assert.ok(files.includes("webview/tests/voice-input.test.tsx"));
  assert.ok(!files.includes("service/tests/unit/deploy.test.ts"));
  assert.ok(
    planSlow(["diff"]).selected.some(
      ({ file }) => file === "webview/tests/browser/webshell.browser.test.tsx",
    ),
  );
  const complete = planSlow(slowTags).selected;
  for (const [tag, [, ...targets]] of Object.entries(domains))
    for (const test of complete.filter((test) => targets.includes(test.file)))
      assert.ok(test.reasons.includes(tag), test.file);
  for (const tag of slowTags)
    assert.ok(
      complete.some((test) => test.reasons.length === 1 && test.reasons[0] === tag),
      tag,
    );
});

test("Slow covers the local inventory exactly once outside Fast, with every journey mapped", () => {
  const inventory = (patterns) =>
    globSync(patterns, { cwd: REPO_ROOT }).map((file) => file.replaceAll("\\", "/"));
  const slow = planSlow(slowTags).selected.map((test) => test.file);
  const mapped = new Set(Object.values(domains).flatMap(([, ...files]) => files));
  const ciOnly = new Set(ciOnlyFiles);
  assert.equal(ciOnly.size, ciOnlyFiles.length, "duplicate CI-only test paths");
  const expected = inventory("scripts/dev/*.test.{ts,mjs}").filter((file) => !ciOnly.delete(file));
  for (const workspace of ["service", "webview"]) {
    const expand = (patterns) => inventory(patterns.map((pattern) => workspace + "/" + pattern));
    const fast = expand(fastFiles[workspace]);
    const mixed = expand(mixedFiles[workspace]);
    for (const file of expand(["tests/**/*.test.{ts,mjs,tsx}"])) {
      if (offlinePiJourneys.some((path) => file === "service/" + path)) continue;
      assert.ok(suite(file), file);
      if (["browser", "e2e"].includes(suite(file))) assert.ok(mapped.has(file), file);
      const split = readFileSync(join(REPO_ROOT, file), "utf8").includes("@module-tag mixed-tier");
      assert.equal(mixed.includes(file), split, file);
      if (ciOnly.delete(file)) assert.ok(!fast.includes(file) && !split, file);
      else if (fast.includes(file)) assert.ok(!split, file);
      else expected.push(file);
    }
  }
  assert.deepEqual([...ciOnly], [], "CI-only tests must belong to an unfiltered CI suite");
  assert.deepEqual(slow, expected.sort());
});

test("impact execution rejects an empty diff or removed tests and permits documentation alone", () => {
  using repo = mkdtempDisposableSync(join(tmpdir(), "yaat-impact-"));
  // A caller inside a Git hook may have exported its own index or object directory.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)),
  );
  env.GIT_DIR = join(repo.path, ".git");
  env.GIT_WORK_TREE = repo.path;
  const git = (...args) => execFileSync("git", args, { cwd: repo.path, env });
  const run = (...args) =>
    spawnSync(process.execPath, ["scripts/dev/run-tests.mjs", "root", "impact", ...args], {
      cwd: REPO_ROOT,
      env,
      encoding: "utf8",
    });
  git("init", "-q");
  const file = join(repo.path, "scripts/dev/removed.test.mjs");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "");
  git("add", ".");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "baseline",
  );
  const empty = run();
  assert.equal(empty.status, 1, empty.stderr);
  assert.match(empty.stderr, /base SHA.*--files/);
  assert.equal(run("--dry-run").status, 0);
  assert.deepEqual(JSON.parse(run("--json").stdout).files, []);
  writeFileSync(join(repo.path, "README.md"), "# Notes");
  const docs = run();
  assert.equal(docs.status, 0, docs.stderr);
  assert.match(docs.stdout, /Documentation changes only/);
  unlinkSync(file);
  const removed = run();
  assert.equal(removed.status, 1, removed.stderr);
  assert.match(removed.stderr, /No runnable tests/);
});

test("the test skill lists every Slow tag exactly once", () => {
  const skill = readFileSync(join(REPO_ROOT, ".agents/skills/test/SKILL.md"), "utf8");
  const listed = [...skill.matchAll(/^- [^:\n]+: `([^`\n]+)`\s*$/gm)].flatMap(([, tags]) =>
    tags.split(/\s+/),
  );
  assert.deepEqual(listed.sort(), slowTags.toSorted());
});

test("impact previews reject paths outside the checkout", () => {
  const outside = ["..", "../README.md"];
  if (process.platform === "win32")
    outside.push(/^D:/i.test(REPO_ROOT) ? "C:/README.md" : "D:/README.md");
  for (const file of outside)
    assert.throws(() => impactArgs(["--dry-run", "--files", file]), /Expected a repository file/);
});

test("explicit file aliases select the actual repository test only on matching volumes", () => {
  const file = "service/tests/unit/dirs.test.ts";
  const alias = join(REPO_ROOT, "SERVICE/tests/unit/dirs.test.ts");
  if (!statSync(alias, { throwIfNoEntry: false })) {
    assert.throws(() => impactArgs(["--files", alias]), /Expected a repository file/);
    return;
  }
  const { plan } = impactArgs(["--json", "--files", alias]);
  assert.deepEqual(
    plan.selected.map((test) => test.file),
    [file],
  );
});
