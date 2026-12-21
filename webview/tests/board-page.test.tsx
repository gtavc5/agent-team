import { describe, it, expect } from "vitest";
import { fireEvent, within } from "@testing-library/react";
import type { SessionInfo } from "../src/project/BoardPage";
import { layout, primaryObjectiveId } from "../src/project/board";
import data from "./fixtures/board-objectives.json";
import type { Objective } from "../src/domain/client";
import { boardProject, renderBoard } from "./helpers/board";
import { objective as o } from "./helpers/fixtures";

// A slice of a real board: prerequisites across areas, work in progress,
// things put off and dropped, open and settled decisions.
const objectives = data.map(({ id, ...fields }) => o(id, fields as Partial<Objective>));
const project = boardProject([
  ...objectives,
  { id: "infra/broken", error: "Unexpected character at row 2" },
]);

const sessions = new Map<string, SessionInfo>([["w1", { name: "identity", state: "working" }]]);

const page = (p = project) => renderBoard(p, { sessions });

describe("board relations", () => {
  it("opens the linked doing task ahead of session links, with archived tasks as fallback", () => {
    const doing = objectives.find((x) =>
      x.tasks.some((t) => t.session === "w1" && t.state === "doing"),
    )!;
    const archive = { ...doing, id: "old", archived: true, sessions: [] };
    const dropped = {
      ...doing,
      id: "other",
      sessions: [],
      tasks: doing.tasks.map((t) => ({ ...t, state: "dropped" as const })),
    };
    expect(primaryObjectiveId("w1", [dropped, archive])).toBe("old");
    expect(primaryObjectiveId("w1", [dropped])).toBeNull();
    const linked = o("linked", { sessions: ["w1"] });
    expect(primaryObjectiveId("w1", [archive, linked, doing])).toBe(doing.id);
  });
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
    const { getByText, container, onOpenSession } = page();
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
    expect(detail().getByRole("heading", { name: "Tasks 1/2" })).toBeTruthy();
    expect(detail().getByText("Needed by")).toBeTruthy();
    expect(detail().getByText("hash width?")).toBeTruthy();
    expect(detail().getByText("64 bits")).toBeTruthy();
    expect(container.querySelector(".bp-detail strong")!.textContent).toBe("index");
    fireEvent.click(container.querySelector(".bp-detail .bp-session")!);
    expect(onOpenSession).toHaveBeenCalledWith("w1");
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
