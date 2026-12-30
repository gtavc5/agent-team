import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { languageFor } from "../src/documents/CodeView";
import { fileIconName } from "../src/panels/FileIcon";
import { VerificationPanel } from "../src/panels/VerificationPanel";

afterEach(() => vi.unstubAllGlobals());

it("FileIcon uses its fallback for a file named constructor", () => {
  expect(fileIconName("constructor")).toBe(fileIconName("unknown-file"));
});

it("CodeView treats the constructor extension as plain text", () => {
  expect(languageFor("a.constructor")).toBeNull();
});

it("VerificationPanel blocks HTTP and public-suffix previews on HTTPS while allowing same-site HTTPS subdomains", async () => {
  const ws = {
    id: "w1",
    name: "Verify",
    agents: [],
    messages: [],
    createdAt: 1,
    cwd: "/tmp",
  } as never;
  const chrome = {
    onClose: () => {},
    onResize: () => {},
    width: 480,
    minWidth: 320,
    maxWidth: 720,
  } as never;
  const mount = (pageUrl: string, previewUrl: string, shared = false) => {
    vi.stubGlobal("location", new URL(pageUrl));
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(Response.json({ url: previewUrl, shared }))),
    );
    return render(
      <VerificationPanel
        shell={false}
        selectTab={() => {}}
        workspace={ws}
        chrome={chrome}
        previewLink={{ url: "http://127.0.0.1:18765/" }}
      />,
    );
  };

  // Real Mixed Content failure on HTTPS page receiving an HTTP preview origin.
  const mixed = mount(
    "https://yaat.example.com:9225/",
    "http://127.0.0.1:9224/__yaat_open?grant=1",
  );
  const mixedStatus = await screen.findByRole("status");
  expect(mixedStatus.textContent).toContain("Cannot embed HTTP preview");
  expect(mixedStatus.querySelector("button")?.textContent).toContain("Open in new tab");
  expect(screen.queryByTitle("Live preview")).toBeNull();
  mixed.unmount();

  // Other tabs' independent listeners never replace the current inline preview.
  localStorage.setItem("verification.origin", "http://localhost:3000");
  const sameSite = mount(
    "https://yaat.example.com:9225/",
    "https://preview.example.com:9225/__yaat_open?grant=2",
  );
  const frame = await screen.findByTitle("Live preview");
  expect(frame.getAttribute("src")).toBe("https://preview.example.com:9225/__yaat_open?grant=2");
  act(() => {
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: "verification.origin",
        newValue: "http://localhost:5173",
      }),
    );
  });
  expect(screen.getByTitle("Live preview")).toBe(frame);
  sameSite.unmount();

  const lease = "verification.shared:https://preview.example.com:9225";
  localStorage.setItem(lease, "http://localhost:3000");
  const shared = mount(
    "https://yaat.example.com:9225/",
    "https://preview.example.com:9225/__yaat_open?grant=4",
    true,
  );
  expect((await screen.findByRole("status")).textContent).toContain(
    "Switch this browser’s shared preview from http://localhost:3000 to http://127.0.0.1:18765?",
  );
  fireEvent.click(screen.getByRole("button", { name: "Switch preview" }));
  expect(await screen.findByTitle("Live preview")).toBeTruthy();
  expect(localStorage.getItem(lease)).toBe("http://127.0.0.1:18765");
  shared.unmount();
  localStorage.removeItem(lease);
  localStorage.removeItem("verification.origin");

  // Sibling public-suffix domains (e.g. github.io) must not bypass cross-site blocking.
  const pubSuffix = mount(
    "https://alice.github.io:9225/",
    "https://bob.github.io:9225/__yaat_open?grant=3",
  );
  const crossStatus = await screen.findByRole("status");
  expect(crossStatus.textContent).toContain("cannot embed inline");
  expect(crossStatus.querySelector("button")?.textContent).toContain("Open in new tab");
  expect(screen.queryByTitle("Live preview")).toBeNull();
  pubSuffix.unmount();
});
