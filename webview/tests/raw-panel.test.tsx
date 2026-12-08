import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fireEvent, within } from "@testing-library/react";
import { PHONE } from "../src/ui/viewportFacts";
import { searchReply } from "./fakeSocket";
import { flushEffects } from "./helpers/appTestKit";
import { changesAt, directory, jsonReply } from "./helpers/fileFixtures";
import { agent, message } from "./helpers/fixtures";
import { bootProjectApp, repoSession, stubAppSocket } from "./helpers/projectApp";

const now = Date.now();
const ws1 = repoSession("ws1", now, { agents: [agent("a", { name: "Analyst" })] });
const ws2 = repoSession("ws2", now);
const raw = `{\n"result": "${"x".repeat(30 * 1024)}"\n}`;
const msg = message("report", {
  timestamp: now,
  content: `Report for \`a.txt\`.\n\n\`\`\`json\n${raw}\n\`\`\`\n\n\`\`\`text\n${"z".repeat(28 * 1024)}\n\`\`\``,
});

beforeEach(() => {
  stubAppSocket();
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) =>
      jsonReply(url.startsWith("api/diff?") ? changesAt(ws1.cwd, []) : directory(ws1.cwd)),
    ),
  );
});
afterEach(() => vi.unstubAllGlobals());

function boot(messages = [msg]) {
  const app = bootProjectApp([ws1, ws2], [], ws1.id);
  app.history(ws1.id, messages);
  return app;
}
const rail = (label: string, host = ".side-rail") =>
  flushEffects(() => fireEvent.click(document.querySelector(`${host} [aria-label="${label}"]`)!));
const panel = (title: string) =>
  document.querySelector<HTMLElement>(`.side-panel[aria-label="${title}"]`);
const rawPanel = () => panel("Message text");
const openers = () => document.querySelectorAll<HTMLButtonElement>("button.raw-excerpt-btn");
function openRaw() {
  const opener = openers()[0];
  opener.focus();
  fireEvent.click(opener);
  expect(rawPanel()).not.toBeNull();
  expect(document.activeElement).toBe(rawPanel());
  return opener;
}
const escapeRaw = () => fireEvent.keyDown(rawPanel()!, { key: "Escape" });

it("overlays mounted Changes, copies just the chosen raw block and restores opener focus", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
  boot();
  await rail("Changes");
  const changes = panel("Changes")!;
  changes.dataset.sentinel = "changes-1";
  expect(openers()).toHaveLength(2);

  const opener = openRaw();
  const viewer = rawPanel()!;
  const time = document.querySelector(`#msg-${msg.id} .message-time`)!.textContent;
  expect(viewer.querySelector(".side-panel-sub")?.textContent).toBe(
    `Analyst · ${time} · 3 lines · 30.0 KB`,
  );
  expect(viewer.classList.contains("floating")).toBe(true);
  expect(viewer.querySelector(".side-panel-pin")).toBeNull();
  expect(viewer.querySelector("pre code")?.textContent).toBe(raw);
  expect(panel("Changes")).toBe(changes);
  expect(changes.hasAttribute("inert")).toBe(true);

  const copy = within(viewer).getByRole("button", { name: "Copy" });
  expect(copy.classList.contains("panel-btn")).toBe(true);
  fireEvent.click(copy);
  await within(viewer).findByRole("button", { name: "Copied" });
  expect(writeText).toHaveBeenCalledExactlyOnceWith(raw);

  escapeRaw();
  expect(rawPanel()).toBeNull();
  expect(panel("Changes")).toBe(changes);
  expect(changes.dataset.sentinel).toBe("changes-1");
  expect(changes.hasAttribute("inert")).toBe(false);
  expect(document.activeElement).toBe(opener);
});

it("withholds the raw opener while streaming and copies the settled block once done", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
  const partial = `{\n"part": "${"a".repeat(26 * 1024)}"`;
  const finalRaw = `${partial},\n"tail": "complete"\n}`;
  const streamingMsg = message("stream-1", {
    timestamp: now,
    status: "streaming",
    content: `\`\`\`json\n${partial}`,
  });
  const app = boot([streamingMsg]);
  expect(openers()).toHaveLength(0);
  expect(document.querySelector("span.raw-excerpt-btn")?.textContent).toContain("streaming");

  app.history(ws1.id, [
    { ...streamingMsg, status: "done", content: `\`\`\`json\n${finalRaw}\n\`\`\`` },
  ]);
  expect(openers()).toHaveLength(1);
  openRaw();
  fireEvent.click(within(rawPanel()!).getByRole("button", { name: "Copy" }));
  await within(rawPanel()!).findByRole("button", { name: "Copied" });
  expect(writeText).toHaveBeenCalledExactlyOnceWith(finalRaw);
});

it("restores focus to the message or a visible row when the opener detaches", () => {
  const later = message("later", { timestamp: now + 1000, content: "Still visible reply" });
  boot([msg, later]);
  openRaw().remove();
  escapeRaw();
  expect(document.activeElement).toBe(document.getElementById(`msg-${msg.id}`));

  openRaw();
  document.getElementById(`msg-${msg.id}`)!.closest("[data-transcript-row]")!.remove();
  escapeRaw();
  expect(document.activeElement).toBe(document.getElementById(`msg-${later.id}`));
});

it("dismisses the raw overlay on rail click and workspace switch", async () => {
  const app = boot();
  await rail("Changes");
  const changes = panel("Changes");
  openRaw();
  await rail("Changes");
  expect(rawPanel()).toBeNull();
  expect(panel("Changes")).toBe(changes);
  openRaw();
  await rail("Files");
  expect(rawPanel()).toBeNull();
  expect(panel("Changes")).toBeNull();
  expect(panel("Files")).not.toBeNull();

  openRaw();
  fireEvent.click(app.getByText(ws2.name, { selector: ".task-name-text .clip" }));
  app.history(ws2.id, [message("second", { content: "Second workspace reply" })]);
  await app.findByText("Second workspace reply");
  expect(rawPanel()).toBeNull();
  fireEvent.click(app.getByText(ws1.name, { selector: ".task-name-text .clip" }));
  expect(rawPanel()).toBeNull();
});

it("hides the raw viewer and underlying panel on a phone search jump", async () => {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === PHONE }));
  const app = boot();
  await rail("Changes", ".header-rail");
  openRaw();
  fireEvent.change(app.getByPlaceholderText("Search messages…"), { target: { value: "Report" } });
  app.recv(
    searchReply("Report", ws1, { id: msg.id, timestamp: now, content: "Report for a.txt." }),
  );
  await flushEffects(() => fireEvent.click(document.querySelector(".search-result-item")!));
  expect(rawPanel()).toBeNull();
  expect(panel("Changes")).toBeNull();
});
