import { describe, it, expect } from "vitest";
import { fireEvent, within } from "@testing-library/react";
import { BoardPage } from "../src/project/BoardPage";
import { boardProject as project, boardProps, renderBoard as page } from "./helpers/board";
import { objective as o } from "./helpers/fixtures";

const card = (c: HTMLElement, id: string) =>
  [...c.querySelectorAll(".bp-card")].find((x) => x.querySelector(".bp-id")!.textContent === id)!;

describe("selection", () => {
  const objs = [
    o("foundation/identity"),
    o("index/name-ranges", { dependsOn: ["foundation/identity"] }),
    o("cli/refactor", { dependsOn: ["index/name-ranges"] }),
  ];

  it("forgets an objective that disappears", () => {
    const { container, rerender, onClose } = page(project(objs));
    fireEvent.click(card(container, "cli/refactor"));
    const props = boardProps({ onClose });
    rerender(<BoardPage project={project(objs.slice(0, 2))} {...props} />);
    expect(container.querySelector(".bp-detail")).toBeNull();
    rerender(<BoardPage project={project(objs)} {...props} />);
    expect(container.querySelector(".bp-detail")).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
  });
});

it("renders a 60-objective dependency graph without treating linked objectives as independent", () => {
  const objectives = Array.from({ length: 60 }, (_, i) =>
    o(`engine/item-${i}`, {
      title: `全项目${i}号目标：跨 TU 的声明身份与索引键稳定化`,
      dependsOn: i > 0 && i < 40 ? ["engine/item-0"] : [],
    }),
  );
  const { container, getByRole } = page(project(objectives));
  expect(container.querySelectorAll(".bp-card")).toHaveLength(60);
  fireEvent.click(getByRole("button", { name: "Dependencies" }));
  expect(container.querySelectorAll(".bp-node")).toHaveLength(60);
  const independent = [...container.querySelectorAll<HTMLElement>(".bp-independent .bp-node")];
  expect(independent.map((node) => node.dataset.objective).sort()).toEqual(
    objectives
      .slice(40)
      .map((o) => o.id)
      .sort(),
  );
});

describe("focus", () => {
  it("cycles Tab and Shift+Tab inside the dialog, even from background focus", () => {
    const { container, getByTitle, getByPlaceholderText, onClose } = page(project([o("a/x")]));
    fireEvent.keyDown(getByPlaceholderText("Search objectives…"), {
      key: "Escape",
      isComposing: true,
      keyCode: 229,
    });
    expect(onClose).not.toHaveBeenCalled();
    const dialog = container.querySelector<HTMLElement>("[role=dialog]")!;
    const first = getByTitle("Rename");
    const last = container.querySelector<HTMLElement>(".bp-card")!;

    first.focus();
    fireEvent.keyDown(first, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);
    fireEvent.keyDown(last, { key: "Tab" });
    expect(document.activeElement).toBe(first);

    dialog.focus();
    fireEvent.keyDown(dialog, { key: "Tab" });
    expect(document.activeElement).toBe(first);
    const background = document.body.appendChild(document.createElement("button"));
    background.focus();
    fireEvent.keyDown(background, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);
    background.remove();
  });

  it("moves into the dialog on open and back to the opener on close", () => {
    const opener = document.createElement("button");
    document.body.appendChild(opener);
    opener.focus();
    const { container, unmount } = page(project([o("a/x")]));
    const dialog = container.querySelector("[role=dialog]")!;
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.contains(document.activeElement)).toBe(true);
    unmount();
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });
});

describe("broken files", () => {
  it("shows only the broken files when nothing else can be read", () => {
    const { container } = page(project([{ id: "a/x", error: "bad toml" }]));
    expect(container.querySelector(".bp-broken")).not.toBeNull();
    expect(container.querySelector(".bp-empty")).toBeNull();
  });
});

describe("what is left of dropped and done work", () => {
  it("shows a dropped objective kept as its title and the reason, and nothing it no longer has", () => {
    const { container } = page(
      project([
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
    expect(within(c as HTMLElement).getByText("Bazel builds clice")).toBeTruthy();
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
    const { container, getByRole } = page(project(objs));
    expect([...container.querySelectorAll(".bp-card .bp-id")].map((e) => e.textContent)).toEqual([
      "index/format",
    ]);
    expect(within(card(container, "index/format") as HTMLElement).getByText("ready")).toBeTruthy();
    fireEvent.click(getByRole("button", { name: /^Archive/ }));
    expect([...container.querySelectorAll(".bp-card .bp-id")].map((e) => e.textContent)).toEqual([
      "foundation/paths",
      "infra/mingw",
    ]);
    expect(getByRole("button", { name: /^Active/ })).toHaveProperty("disabled", true);
    expect(
      within(card(container, "infra/mingw") as HTMLElement).getByText("MSVC only"),
    ).toBeTruthy();
    fireEvent.click(card(container, "infra/mingw"));
    expect(container.querySelector(".bp-detail")!.textContent).toContain("Archived");
  });

  it("goes back to the board once the last archived objective is deleted", () => {
    const { container, getByRole, queryByRole, rerender, onClose, onOpenSession, onAskLead } = page(
      project(objs),
    );
    fireEvent.click(getByRole("button", { name: /^Archive/ }));
    rerender(
      <BoardPage
        project={project([objs[2]])}
        {...boardProps({ onClose, onOpenSession, onAskLead })}
      />,
    );
    expect(queryByRole("button", { name: /^Archive/ })).toBeNull();
    expect(getByRole("button", { name: /^Active/ })).toHaveProperty("disabled", false);
    expect([...container.querySelectorAll(".bp-card .bp-id")].map((e) => e.textContent)).toEqual([
      "index/format",
    ]);
  });
});
