import { describe, it, expect } from "vitest";
import { fireEvent, within } from "@testing-library/react";
import type { SessionInfo } from "../src/project/BoardPage";
import { primaryObjectiveId } from "../src/project/board";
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
});

describe("BoardPage", () => {
  it("finds objectives by decision, context and task alongside fuzzy title matches", () => {
    const { container, getByRole } = page();
    const search = getByRole("searchbox");
    fireEvent.change(search, {
      target: { value: '"64 bits" AND "index" AND closure OR toolchian' },
    });
    expect(cardIds(container)).toEqual(["foundation/identity"]);
    fireEvent.change(search, { target: { value: "declaraiton -identity OR refactro" } });
    expect(cardIds(container)).toEqual(["cli/refactor"]);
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
});

const card = (c: HTMLElement, id: string) =>
  c.querySelector<HTMLElement>(`.bp-card[data-objective="${id}"]`)!;
const cardIds = (c: HTMLElement) =>
  [...c.querySelectorAll(".bp-card .bp-id")].map((e) => e.textContent);

describe("selection", () => {
  const objs = [
    o("foundation/identity"),
    o("index/name-ranges", { dependsOn: ["foundation/identity"] }),
    o("cli/refactor", { dependsOn: ["index/name-ranges"] }),
  ];

  it("forgets an objective that disappears", () => {
    const { container, update, onClose } = renderBoard(boardProject(objs));
    fireEvent.click(card(container, "cli/refactor"));
    update(boardProject(objs.slice(0, 2)));
    expect(container.querySelector(".bp-detail")).toBeNull();
    update();
    expect(container.querySelector(".bp-detail")).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
  });
});

describe("focus", () => {
  it("ignores IME Escape and pulls dialog or background Tab focus into the dialog", () => {
    const { container, getByTitle, getByPlaceholderText, onClose } = renderBoard(
      boardProject([o("a/x")]),
    );
    fireEvent.keyDown(getByPlaceholderText("Search objectives…"), {
      key: "Escape",
      isComposing: true,
      keyCode: 229,
    });
    expect(onClose).not.toHaveBeenCalled();
    const dialog = container.querySelector<HTMLElement>("[role=dialog]")!;
    const first = getByTitle("Rename");
    const last = container.querySelector<HTMLElement>(".bp-card")!;

    dialog.focus();
    fireEvent.keyDown(dialog, { key: "Tab" });
    expect(document.activeElement).toBe(first);
    const background = document.body.appendChild(document.createElement("button"));
    background.focus();
    fireEvent.keyDown(background, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);
    background.remove();
  });
});

describe("what is left of dropped and done work", () => {
  it("shows a dropped objective kept as its title and the reason, and nothing it no longer has", () => {
    const { container } = renderBoard(
      boardProject([
        o("build/cmake", {
          title: "CMake build",
          goal: "",
          status: "dropped",
          reason: "Bazel builds clice",
        }),
      ]),
    );
    fireEvent.click(within(container).getByRole("button", { name: /^Dropped/ }));
    const c = card(container, "build/cmake");
    expect(c.querySelector(".bp-card-goal")).toBeNull();
    expect(within(c).getByText("Bazel builds clice")).toBeTruthy();
    fireEvent.click(c);
    const titles = [...container.querySelectorAll(".bp-detail .bp-section-title")].map(
      (e) => e.textContent,
    );
    expect(titles).toEqual([]);
    expect(container.querySelector(".bp-detail .bp-reason")!.textContent).toBe(
      "Bazel builds clice",
    );
  });
});

describe("the archive", () => {
  const objs = [
    o("foundation/paths", { status: "done", archived: true }),
    o("infra/mingw", { status: "dropped", archived: true, reason: "MSVC only" }),
    o("index/format", { dependsOn: ["foundation/paths"] }),
  ];

  it("keeps archived objectives off the board but lists them on their own", () => {
    const { container, getByRole } = renderBoard(boardProject(objs));
    expect(cardIds(container)).toEqual(["index/format"]);
    expect(within(card(container, "index/format")).getByText("ready")).toBeTruthy();
    fireEvent.click(getByRole("button", { name: /^Archive/ }));
    expect(cardIds(container)).toEqual(["foundation/paths", "infra/mingw"]);
    expect(getByRole("button", { name: /^Active/ })).toHaveProperty("disabled", true);
    expect(within(card(container, "infra/mingw")).getByText("MSVC only")).toBeTruthy();
    fireEvent.click(card(container, "infra/mingw"));
    expect(container.querySelector(".bp-detail")!.textContent).toContain("Archived");
  });

  it("goes back to the board once the last archived objective is deleted", () => {
    const { container, getByRole, queryByRole, update } = renderBoard(boardProject(objs));
    fireEvent.click(getByRole("button", { name: /^Archive/ }));
    update(boardProject([objs[2]]));
    expect(queryByRole("button", { name: /^Archive/ })).toBeNull();
    expect(getByRole("button", { name: /^Active/ })).toHaveProperty("disabled", false);
    expect(cardIds(container)).toEqual(["index/format"]);
  });
});
