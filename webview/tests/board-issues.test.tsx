// The board page's issues: the view by module and group, its filters, and
// the links between issues and objectives both ways.
import { describe, it, expect } from "vitest";
import { render, fireEvent, within, screen } from "@testing-library/react";
import { MdBlock } from "../src/chat/markdown";
import issueFixture from "./fixtures/board-issues.json";
import type { IssueModules } from "../src/domain/client";
import { boardProject, issue, issueModule as mod, renderBoard } from "./helpers/board";
import { objective as o } from "./helpers/fixtures";

const project = boardProject([
  o("service/release-fixes", {
    title: "Release fixes",
    context: "Fix 10-06#1 first, then `10-06#1` stays code; 10-06#14 is no issue.",
    tasks: [{ id: "t1", text: "修10-06#1：CUDA headers", state: "todo" }],
  }),
  o("index/hosts", { title: "Hosts" }),
]);

const issues = (issueFixture as IssueModules).map((module) => {
  if (!("groups" in module)) return module;
  // Fixture timestamps are relative day offsets so age labels age with the test.
  const groups = module.groups.map((group) => ({
    ...group,
    issues: group.issues.map((entry) =>
      entry.written === undefined
        ? entry
        : { ...entry, written: Date.now() + entry.written * 86_400_000 },
    ),
  }));
  return { ...module, groups };
});

const rows = () => [...document.querySelectorAll(".bi-row .bp-id")].map((e) => e.textContent);
const toIssues = () => fireEvent.click(screen.getByRole("button", { name: /^Issues/ }));
const nav = () => within(screen.getByRole("navigation", { name: "Issue filters" }));
const page = (p = project, modules = issues) => renderBoard(p, { issues: modules });
const issuePage = (p = project, modules = issues) => {
  const view = page(p, modules);
  toIssues();
  return view;
};

describe("the issues view", () => {
  it("lands on a module or its group without putting an ID in the search field", () => {
    const { update } = renderBoard(project, {
      issues,
      target: { kind: "module", id: "14-features" },
    });
    expect(rows()).toEqual(["10-06#1"]);
    update(project, { target: { kind: "group", moduleId: "02-hosting", id: "chain" } });
    expect(screen.getByRole<HTMLInputElement>("searchbox").value).toBe("");
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Host chains" }));
    expect(rows()).toContain("09-23#12");
    expect(rows()).not.toContain("10-06#1");
  });

  it("orders modules, groups and rows by their best match and counts filtered issues", () => {
    issuePage(project, [
      mod("other", {
        issues: [
          issue("report", { text: "mentions F7" }),
          issue("obsolete", { text: "F7 obsolete" }),
        ],
      }),
      mod("ui", {
        groups: [
          {
            id: "labels",
            title: "Labels",
            issues: [issue("label", { text: "also mentions F7" })],
            objectives: [],
          },
          {
            id: "drawer",
            title: "Drawer",
            issues: [issue("badge", { text: "F7" }), issue("F7")],
            objectives: [],
          },
        ],
      }),
    ]);
    const search = screen.getByRole("searchbox");
    fireEvent.change(search, { target: { value: "F7 -obsolete" } });
    expect(rows()).toEqual(["F7", "badge", "label", "report"]);
    expect(nav().getByRole("button", { name: /All modules\s*4$/ })).toBeTruthy();
    fireEvent.change(search, { target: { value: 'drawer AND "F7" OR "also mentions"' } });
    expect(rows().sort()).toEqual(["F7", "badge", "label"]);
  });

  it("exposes the full tag in the issue list and detail", () => {
    const longTag = "cross-platform-".repeat(6);
    const { container } = issuePage(project, [
      mod("m", { issues: [issue("a", { tags: [longTag] })] }),
    ]);
    const tag = container.querySelector<HTMLElement>(".bi-tag")!;
    expect(tag.title).toBe(longTag);
    fireEvent.click(tag);
    expect(within(screen.getByRole("complementary")).getByText(longTag).title).toBe(longTag);
  });

  it("lists readable issues alongside a broken issue file warning", () => {
    const { container } = issuePage();
    expect(rows()).toContain("09-23#12");
    expect(container.querySelector(".bp-broken")!.textContent).toContain("03-paths.toml");
  });

  it("opens an issue in full, and goes from it to the objectives it is linked to", () => {
    const { container } = issuePage();
    fireEvent.click(container.querySelector('[data-issue="09-23#12"]')!);
    const detail = within(screen.getByRole("complementary", { name: "Issue 09-23#12" }));
    expect(detail.getByText("R: Reproduced by a script")).toBeTruthy();
    expect(detail.getByText("written 2d ago at a75797dc1")).toBeTruthy();
    expect(container.querySelector(".bi-where")!.textContent).toBe(
      "宿主选择与依赖图（hosting.cpp、dependency_graph.cpp） › Host chains",
    );
    expect(container.querySelector(".bp-detail .bp-md")!.textContent).toContain(
      "where: dependency_graph.cpp:175",
    );
    // Linked through its group.
    expect(detail.getByRole("button", { name: "Hosts" }).title).toBe("goal of index/hosts");
    fireEvent.click(detail.getByRole("button", { name: "Hosts" }));
    expect(screen.getByRole("complementary", { name: "Hosts" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Objectives" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
  });

  it("steps back with Escape: the search, then the issue, then the page", () => {
    const { container, onClose } = issuePage();
    const search = screen.getByPlaceholderText("Search issues…");
    fireEvent.change(search, { target: { value: "cuda" } });
    fireEvent.keyDown(search, { key: "Escape" });
    expect((search as HTMLInputElement).value).toBe("");
    fireEvent.click(container.querySelector('[data-issue="10-06#1"]')!);
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(container.querySelector(".bp-detail")).toBeNull();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
  });
});

describe("issues on the objectives' side", () => {
  it("links the issue ids named in an objective's text, not in code nor in a longer id", () => {
    const { container } = page();
    fireEvent.click(container.querySelector('[data-objective="service/release-fixes"]')!);
    const detail = screen.getByRole("complementary", { name: "Release fixes" });
    const links = [...detail.querySelectorAll(".issue-ref")].map((e) => e.textContent);
    // Once in the context, once in the task, right after Chinese.
    expect(links).toEqual(["10-06#1", "10-06#1"]);
    expect(detail.querySelector(".bp-md code")!.textContent).toBe("10-06#1");
    fireEvent.click(detail.querySelector(".issue-ref")!);
    expect(screen.getByRole("complementary", { name: "Issue 10-06#1" })).toBeTruthy();
  });

  it("shows an issue the filter hides when it is opened from an objective", () => {
    const { container } = issuePage();
    fireEvent.click(nav().getByRole("button", { name: /^Features/ }));
    fireEvent.click(screen.getByRole("button", { name: "Objectives" }));
    fireEvent.click(container.querySelector('[data-objective="index/hosts"]')!);
    const detail = within(screen.getByRole("complementary", { name: "Hosts" }));
    expect(detail.getByRole("heading", { name: "Issues 2 open" })).toBeTruthy();
    expect(detail.getByText("1 accepted, not to be fixed.")).toBeTruthy();
    fireEvent.click(detail.getByRole("button", { name: /^h3r2#1/ }));
    expect(container.querySelector('[data-issue="h3r2#1"]')!.classList).toContain("selected");
  });
});

describe("issue filter and link boundaries", () => {
  it("keeps a picked tag on show, to be cleared, once no issue has it", () => {
    const one = [mod("m", { issues: [issue("a", { tags: ["崩溃"] }), issue("b")] })];
    const { update } = page(project, one);
    fireEvent.click(screen.getByRole("button", { name: /^Issues/ }));
    fireEvent.click(nav().getByRole("button", { name: /^崩溃/ }));
    expect(rows()).toEqual(["a"]);
    update(project, { issues: [mod("m", { issues: [issue("b")] })], sessions: new Map() });
    const chip = nav().getByRole("button", { name: /^崩溃/ });
    expect(chip.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(chip);
    expect(rows()).toEqual(["b"]);
  });

  it("shows an id that is in two modules once, and says so", () => {
    const m = [
      mod("one", { issues: [issue("F7")] }),
      mod("two", { issues: [issue("F7", { text: "other" })] }),
    ];
    const { container } = issuePage(project, m);
    expect(rows()).toEqual(["F7"]);
    expect(container.querySelector(".bp-broken")!.textContent).toContain("F7");
  });

  it("links the issues an issue's text names", () => {
    const m = [mod("m", { issues: [issue("a", { text: "Same root as b#1." }), issue("b#1")] })];
    const { container } = issuePage(project, m);
    fireEvent.click(container.querySelector('[data-issue="a"]')!);
    fireEvent.click(
      screen.getByRole("complementary", { name: "Issue a" }).querySelector(".issue-ref")!,
    );
    expect(screen.getByRole("complementary", { name: "Issue b#1" })).toBeTruthy();
  });
});

describe("issue links outside the board", () => {
  it("never breaks markdown over a bad issue link, nor makes one outside the board", () => {
    const { container } = render(<MdBlock>{"[x](#issue:%E0) and [y](#issue:F7)"}</MdBlock>);
    expect(container.querySelector(".issue-ref")).toBeNull();
    expect(container.textContent).toContain("x and y");
  });
});
