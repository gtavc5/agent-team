import { act, fireEvent, render, screen } from "@testing-library/react";
import { useLayoutEffect, useState, type ComponentType } from "react";
import { expect, it } from "vitest";
import { BoardPage } from "../src/project/BoardPage";
import { boardProject, boardProps } from "./helpers/board";
import { PageFallback } from "../src/shell/PageFallback";
import { LazyOverlay } from "../src/workspace/LazyOverlay";
import { deferred } from "./helpers/deferred";

type Loaded = { default: ComponentType<{ close: () => void }> };

function Host({ loader }: { loader: () => Promise<Loaded> }) {
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  const fallback = (retry?: () => void) => (
    <PageFallback subject="objectives" projectName="Demo" onClose={close} retry={retry} />
  );
  return (
    <>
      <button onClick={() => setOpen(true)}>Open</button>
      {open && (
        <LazyOverlay loader={loader} properties={{ close }} loading={fallback()} error={fallback} />
      )}
    </>
  );
}

it("traps Tab before passive effects and returns to the board opener", async () => {
  let focusAfterEarlyTab: Element | null = null;
  function LoadedBoard({ close }: { close: () => void }) {
    useLayoutEffect(() => {
      const board = screen.getByRole("dialog", { name: "clice objectives" });
      expect(board.getAttribute("aria-modal")).toBe("true");
      expect(document.activeElement).toBe(board);
      const last = screen.getByRole("button", { name: /^Dropped/ });
      last.focus();
      fireEvent.keyDown(last, { key: "Tab" });
      focusAfterEarlyTab = document.activeElement;
      screen.getByPlaceholderText("Search objectives…").focus();
    }, []);
    return <BoardPage project={boardProject([])} {...boardProps({ onClose: close })} />;
  }
  const load = deferred<Loaded>();
  render(<Host loader={() => load.promise} />);
  const opener = screen.getByRole("button", { name: "Open" });
  opener.focus();
  fireEvent.click(opener);
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Close" }));
  load.resolve({ default: LoadedBoard });
  await act(() => load.promise);
  expect(focusAfterEarlyTab).toBe(screen.getByTitle("Rename"));
  const search = screen.getByPlaceholderText("Search objectives…");
  expect(document.activeElement).toBe(search);
  fireEvent.keyDown(search, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(opener);
});
