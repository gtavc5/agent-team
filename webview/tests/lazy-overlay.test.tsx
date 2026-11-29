import { act, fireEvent, render, screen } from "@testing-library/react";
import { useState, type ComponentType } from "react";
import { expect, it, vi } from "vitest";
import { BoardFallback } from "../src/App";
import { UsageFallback } from "../src/sidebar/Sidebar";
import { LazyOverlay } from "../src/workspace/LazyOverlay";
import { deferred } from "./helpers/deferred";

type Loaded = { default: ComponentType<Record<string, never>> };
const recovered: Loaded = { default: () => <p>Recovered overlay</p> };
const draft = () => screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Draft" });

function Host({ kind, loader }: { kind: "board" | "usage"; loader: () => Promise<Loaded> }) {
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  const fallback = (failed: boolean, retry?: () => void) =>
    kind === "board" ? (
      <BoardFallback projectName="Demo" onClose={close} failed={failed} retry={retry} />
    ) : (
      <UsageFallback onClose={close} failed={failed} retry={retry} />
    );
  return (
    <>
      <button onClick={() => setOpen(true)}>Open</button>
      <textarea aria-label="Draft" defaultValue="Keep this draft" />
      {open && (
        <LazyOverlay
          loader={loader}
          properties={{}}
          loading={fallback(false)}
          error={(retry) => fallback(true, retry)}
        />
      )}
    </>
  );
}

it.each([
  ["board", "Demo objectives"],
  ["usage", "Usage dashboard"],
] as const)(
  "cancels a cold %s chunk without losing focus or accepting a late result",
  async (kind, label) => {
    const load = deferred<Loaded>();
    const view = render(<Host kind={kind} loader={() => load.promise} />);
    const opener = screen.getByRole("button", { name: "Open" });
    opener.focus();
    fireEvent.click(opener);
    expect(screen.getByRole("dialog", { name: label })).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Close" }));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(opener);
    expect(draft().value).toBe("Keep this draft");
    load.resolve(recovered);
    await act(() => load.promise);
    expect(view.queryByText("Recovered overlay")).toBeNull();
  },
);

it("contains a failed chunk, preserves the app, and retries with a fresh loader", async () => {
  const first = deferred<Loaded>(),
    second = deferred<Loaded>();
  const loader = vi
    .fn<() => Promise<Loaded>>()
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise);
  render(<Host kind="usage" loader={loader} />);
  fireEvent.click(screen.getByRole("button", { name: "Open" }));
  first.reject(new Error("chunk 404"));
  await act(() => first.promise.catch(() => {}));
  expect(screen.getByRole("alert").textContent).toMatch(/Could not load usage/);
  expect(draft().value).toBe("Keep this draft");
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(screen.getByRole("status").textContent).toBe("Loading usage…");
  second.resolve(recovered);
  await act(() => second.promise);
  expect(screen.getByText("Recovered overlay")).toBeTruthy();
  expect(loader).toHaveBeenCalledTimes(2);
});
