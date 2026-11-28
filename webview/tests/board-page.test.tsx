import { describe, it, expect, vi } from "vitest";
import { render, fireEvent, within } from "@testing-library/react";
import { BoardPage, type SessionInfo } from "../src/project/BoardPage";
import { layout } from "../src/project/board";
import type { Objective } from "../src/state/useServer";
import { boardProject, boardProps, renderBoard } from "./helpers/board";
import { objective as o } from "./helpers/fixtures";

// A slice of a real board: prerequisites across areas, work in progress,
// things put off and dropped, open and settled decisions.
const objectives: Objective[] = [
  o("foundation/identity", {
    title: "Declaration identity",
    priority: "high",
    tasks: [
      { id: "t1", text: "entity hash", state: "done" },
      { id: "t2", text: "content closure", state: "doing", session: "w1" },
      { id: "t3", text: "old USR path", state: "dropped" },
    ],
    decisions: [{ id: "d1", question: "hash width?", outcome: "64 bits" }],
    sessions: ["w1"],
    context: "Half of the **index** uses it.",
  }),
  o("index/name-ranges", {
    title: "Multi-token name ranges",
    dependsOn: ["foundation/identity"],
    decisions: [{ id: "d1", question: "store ranges or recompute?" }],
  }),
  o("cli/refactor", {
    title: "Rename across the project",
    dependsOn: ["index/name-ranges", "foundation/identity", "cli/edits"],
  }),
  o("infra/lto", {
    title: "LTO build",
    status: "later",
    priority: "low",
    reason: "after the toolchain bump",
  }),
  o("infra/codec", { title: "Drop codec", status: "dropped", reason: "not worth it" }),
  o("foundation/paths", { title: "Canonical paths", status: "done" }),
];

const project = boardProject([
  ...objectives,
  { id: "infra/broken", error: "Unexpected character at row 2" },
]);

const sessions = new Map<string, SessionInfo>([["w1", { name: "identity", state: "working" }]]);

const page = (p = project) => renderBoard(p, { sessions });

describe("board relations", () => {
  it("lay out a hand-made cycle without hanging", () => {
    const loop = [o("a/x", { dependsOn: ["a/y"] }), o("a/y", { dependsOn: ["a/x"] })];
    expect(layout(loop).columns.flat()).toHaveLength(2);
  });
});

describe("BoardPage", () => {
  it("puts the state of each card on its face", () => {
    const { container } = page();
    const card = (title: string) =>
      [...container.querySelectorAll(".bp-card")].find(
        (c) => c.querySelector(".bp-card-title")!.textContent === title,
      )!;
    const identity = within(card("Declaration identity") as HTMLElement);
    expect(identity.getByText("in progress")).toBeTruthy();
    expect(identity.getByTitle("1 of 2 tasks done")).toBeTruthy();
    expect(identity.getByText("high")).toBeTruthy();
    expect(
      within(card("Multi-token name ranges") as HTMLElement).getByText("1 to decide"),
    ).toBeTruthy();
    expect(
      within(card("Rename across the project") as HTMLElement).getByText("blocked by 2"),
    ).toBeTruthy();
    expect(
      within(card("LTO build") as HTMLElement).getByText("after the toolchain bump"),
    ).toBeTruthy();
  });

  it("opens an objective in full and walks its dependencies", () => {
    const { getByText, container, onOpenSession, onAskLead } = page();
    fireEvent.click(getByText("Rename across the project"));
    const detail = () => within(container.querySelector(".bp-detail") as HTMLElement);
    expect(detail().getByRole("heading", { name: "Rename across the project" })).toBeTruthy();
    // Prerequisites: two blocking, one that is not an objective.
    const refs = [...container.querySelectorAll(".bp-detail .bp-ref")];
    expect(refs.map((r) => [r.textContent, r.className.includes("blocking")])).toEqual([
      ["Multi-token name ranges", true],
      ["Declaration identity", true],
      ["cli/edits", false],
    ]);
    fireEvent.click(detail().getByText("Declaration identity"));
    expect(detail().getByText("Tasks · 1/2")).toBeTruthy();
    expect(detail().getByText("Needed by")).toBeTruthy();
    expect(detail().getByText("hash width?")).toBeTruthy();
    expect(detail().getByText("64 bits")).toBeTruthy();
    expect(container.querySelector(".bp-detail strong")!.textContent).toBe("index");
    fireEvent.click(container.querySelector(".bp-detail .bp-session")!);
    expect(onOpenSession).toHaveBeenCalledWith("w1");
    fireEvent.click(detail().getByText("Ask the lead"));
    expect(onAskLead).toHaveBeenCalledWith("foundation/identity");
  });

  it("draws the dependency graph in columns with an edge per prerequisite", () => {
    const { getByRole, container } = page();
    fireEvent.click(getByRole("button", { name: "Dependencies" }));
    const columns = [...container.querySelectorAll(".bp-column")].map((c) =>
      [...c.querySelectorAll(".bp-node-title")].map((n) => n.textContent),
    );
    expect(columns).toEqual([
      ["Declaration identity"],
      ["Multi-token name ranges"],
      ["Rename across the project"],
      ["LTO build"],
    ]);
    expect(container.querySelector(".bp-independent .bp-node-title")!.textContent).toBe(
      "LTO build",
    );
    expect(container.querySelectorAll(".bp-edges path")).toHaveLength(3);
    const nodeOf = (id: string) =>
      [...container.querySelectorAll<HTMLElement>(".bp-node")].find(
        (n) => n.dataset.objective === id,
      )!;
    fireEvent.click(nodeOf("index/name-ranges"));
    const cls = (id: string) => nodeOf(id).className;
    expect(cls("foundation/identity")).toContain(" up");
    expect(cls("cli/refactor")).toContain(" down");
    expect(cls("infra/lto")).toContain(" dim");

    const nav = within(container.querySelector(".bp-nav") as HTMLElement);
    fireEvent.click(nav.getByRole("button", { name: /^cli/ }));
    const refactor = nodeOf("cli/refactor");
    expect(refactor.className).not.toContain(" dim");
    expect(refactor.textContent).toContain("blocked");
    expect(refactor.querySelector(".bp-hidden")?.getAttribute("title")).toContain(
      "index/name-ranges",
    );
  });
});

describe("BoardPage header", () => {
  it("renames on Enter, keeps the name on Escape and ignores an IME Enter", () => {
    const { getByTitle, getByLabelText, onRename, onClose } = page();
    fireEvent.click(getByTitle("Rename"));
    fireEvent.keyDown(getByLabelText("Project name"), { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(getByTitle("Rename"));
    const input = getByLabelText("Project name");
    fireEvent.change(input, { target: { value: "新名字" } });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(onRename).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: " clice next " } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onRename).toHaveBeenCalledWith("clice next");
  });
});

describe("archiving the project from its board", () => {
  it("files it away, or brings an archived one back", () => {
    const onArchive = vi.fn();
    const p = {
      id: "p1",
      name: "clice",
      root: "/r",
      leadWorkspaceId: null,
      createdAt: 0,
      objectives: [],
    };
    const props = boardProps({ onAskLead: null, onArchive });
    const { getByText, rerender } = render(<BoardPage project={p} {...props} />);
    fireEvent.click(getByText("Archive project"));
    expect(onArchive).toHaveBeenCalledWith(true);
    rerender(<BoardPage project={{ ...p, archivedAt: 1 }} {...props} />);
    fireEvent.click(getByText("Restore project"));
    expect(onArchive).toHaveBeenLastCalledWith(false);
  });
});
