import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ImagePathContext, MdBlock } from "../src/chat/markdown";
import { FilesPanel } from "../src/panels/FilesPanel";
import { FilePreview } from "../src/project/NotesView";

const passthrough = [
  "http://example.test/a.png",
  "https://example.test/a.png?q=1#hash",
  "//example.test/a.png",
  "data:image/png;base64,AAAA",
  "blob:https://example.test/id",
  "uploads/a.png",
  "/uploads/a.png",
  "avatars/a.png",
  "/avatars/a.png",
  "api/file/raw?ws=w&path=a.png",
  "/api/file/raw?project=p&path=a.png",
];
const blocked = [
  "JaVaScRiPt:alert(1)",
  "vbscript:test",
  "file://remote/a.png",
  "file:relative.png",
];
const local = [
  ["figures/a.png#gh-dark-mode-only", "figures/a.png"],
  ["./figures/a.png?v=1", "./figures/a.png"],
  ["../img/a.png", "../img/a.png"],
  ["figures/my%20%E5%9B%BE%E8%A1%A8.png", "figures/my 图表.png"],
  ["figures/a%23b%3Fc%25.png?x=1#y", "figures/a#b?c%.png"],
  ["figures/my%20chart%ZZ%FF.png", "figures/my chart%ZZ%FF.png"],
  ["figures/my%20%FF.png", "figures/my %FF.png"],
  ["figures/%E5%9B%BE%FF.png", "figures/图%FF.png"],
  ["/abs/chart.png", "/abs/chart.png"],
  ["C:/img/chart.png", "C:/img/chart.png"],
  ["file:///abs/chart.png", "/abs/chart.png"],
  ["file://localhost/C%3A/img/chart.png", "C:/img/chart.png"],
];
const images = (urls: string[]) => urls.map((url, i) => `![Image ${i}](<${url}>)`).join("\n\n");
const sources = (container: HTMLElement) =>
  [...container.querySelectorAll("img")].map((img) => img.getAttribute("src"));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("leaves chat images intact without routing to the filesystem", () => {
  const { container } = render(
    <MdBlock>{images([...passthrough, "figures/a.png", "file:///abs/a.png", ...blocked])}</MdBlock>,
  );
  expect(sources(container)).toEqual([
    ...passthrough,
    "figures/a.png",
    ...Array<null>(blocked.length + 1).fill(null),
  ]);
});

it("only sends decoded local image paths to the preview resolver", () => {
  const raw = (path: string) => `api/file/raw?ws=w&path=${encodeURIComponent(path)}`;
  const resolve = vi.fn(raw);
  const rejected = [
    ...blocked,
    "mailto:user@example.com",
    "irc://example.test/room",
    "ircs://example.test/room",
    "xmpp:user@example.test",
    "file:////remote/a.png",
    "%2f%2fremote/a.png",
    "a%00.png",
    "#hash",
  ];
  const { container } = render(
    <ImagePathContext.Provider value={resolve}>
      <MdBlock>{images([...passthrough, ...local.map(([url]) => url), ...rejected])}</MdBlock>
    </ImagePathContext.Provider>,
  );
  expect(resolve.mock.calls).toEqual(local.map(([, path]) => [path]));
  expect(sources(container)).toEqual([
    ...passthrough,
    ...local.map(([, path]) => raw(path)),
    ...Array<null>(rejected.length).fill(null),
  ]);
});

function loadMarkdown(path: string, urls: string[], ref?: string) {
  const content = images(urls);
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.resolve(Response.json({ kind: "text", path, content, ref }))),
  );
}

it.each([
  {
    path: "/w/docs/guide.md",
    routes: [
      ["figures/a.png#hash", "/w/docs/figures/a.png"],
      ["./figures/b.png?x", "/w/docs/figures/b.png"],
      ["../img/%E5%9B%BE%20a.png", "/w/img/图 a.png"],
      ["C:/a.png", "C:/a.png"],
      ["file:///abs/a.png", "/abs/a.png"],
      ["../../../a.png", "/a.png"],
    ],
  },
  {
    path: "/p/notes/nested/guide.md",
    ref: "notes/nested/guide.md",
    routes: [
      ["notes/figures/a.png", "/p/notes/figures/a.png"],
      ["./figures/b.png", "/p/notes/nested/figures/b.png"],
      ["../img/c.png", "/p/notes/img/c.png"],
      ["figures/d.png", "figures/d.png"],
    ],
  },
  {
    path: "/w/link/guide.md",
    literalPath: true,
    routes: [["../img/a.png", "/w/link/../img/a.png"]],
  },
])("routes Files Markdown images from $path", async ({ path, ref, literalPath, routes }) => {
  loadMarkdown(
    path,
    routes.map(([url]) => url),
    ref,
  );
  const { container, findAllByRole } = render(
    <FilesPanel wsId="w 1" target={{ path, literalPath }} roots={[]} />,
  );
  await findAllByRole("img");
  expect(sources(container)).toEqual(
    routes.map(
      ([, p]) =>
        `api/file/raw?ws=w%201&path=${encodeURIComponent(p)}${literalPath ? "&literal=1" : ""}`,
    ),
  );
});

it("routes Board and Notes Markdown images using the resolved note reference", async () => {
  const path = "notes/nested/guide.md";
  const routes = [
    ["../img/my%20%E5%9B%BE.png?x=1#hash", "notes/img/my 图.png"],
    ["./figures/b.png", "notes/nested/figures/b.png"],
    ["notes/figures/c.png", "notes/figures/c.png"],
    ["figures/d.png", "figures/d.png"],
    ["file:///C:/p/a.png", "C:/p/a.png"],
    ["/p/project/a.png", "/p/project/a.png"],
  ];
  loadMarkdown(`/p/${path}`, [...routes.map(([url]) => url), "uploads/a.png"], path);
  const { container, findAllByRole } = render(
    <FilePreview
      project="p 1"
      file={{ path: "guide.md" }}
      editor={false}
      onRef={vi.fn()}
      onResolve={vi.fn()}
      onClose={vi.fn()}
    />,
  );
  await findAllByRole("img");
  expect(sources(container)).toEqual([
    ...routes.map(([, path]) => `api/file/raw?project=p%201&path=${encodeURIComponent(path)}`),
    "uploads/a.png",
  ]);
});

it("opens stand-alone images in a lightbox and offers Download only for usable URLs", () => {
  vi.spyOn(document, "baseURI", "get").mockReturnValue(location.origin + "/mount/");
  const signed = "https://example.test/uploads/a.png?token=a%20b";
  const raw = "/api/file/raw?path=sub%2Fa.png";
  const mounted = location.origin + "/mount/uploads/a.png?download=1&name=original";
  const { container } = render(
    <MdBlock>
      {[
        "![更阴森的老屋](uploads/id.png)",
        `![纸嫁衣夜景恐怖版](${raw})`,
        `![alt](${mounted})`,
        "![](data:image/png;base64,AAAA)",
        `![](${signed})`,
        "[![linked](uploads/id.png)](https://example.test/)",
        "![local](figures/a.png)",
        "![avatar](avatars/me.png)",
        "![mounted](/mount/uploads/b.png)",
        "![relative](./uploads/c.png)",
        `![sibling](${location.origin}/sibling/uploads/p.png?sig=a%20b)`,
      ].join("\n\n")}
    </MdBlock>,
  );
  expect(container.querySelector("a a, a button, button a")).toBeNull();
  const imgs = [...container.querySelectorAll("img")];
  expect(imgs[5].closest("a")?.getAttribute("href")).toBe("https://example.test/");
  expect(imgs[5].closest("button")).toBeNull();

  const downloads = imgs.map((img, i) => {
    if (i === 5) return [img.closest("a")?.getAttribute("href"), null, null];
    const btn = img.closest("button")!;
    expect(btn).not.toBeNull();
    fireEvent.click(btn);
    const dialog = screen.getByRole("dialog");
    const a = within(dialog).queryByRole<HTMLAnchorElement>("link", { name: "Download" });
    const entry = [a?.getAttribute("href"), a?.download ?? null, a?.target ?? null];
    fireEvent.click(dialog.parentElement!);
    expect(screen.queryByRole("dialog")).toBeNull();
    return entry;
  });
  expect(downloads.map(([href]) => href)).toEqual([
    "uploads/id.png?download=1",
    raw + "&download=1",
    mounted,
    "data:image/png;base64,AAAA",
    signed,
    "https://example.test/",
    undefined,
    undefined,
    "/mount/uploads/b.png?download=1",
    "./uploads/c.png?download=1",
    undefined,
  ]);
  expect(downloads.slice(0, 5).map(([, dl, target]) => [dl, target])).toEqual([
    ["id.png", ""],
    ["a.png", ""],
    ["original", ""],
    ["image.png", ""],
    ["a.png", "_blank"],
  ]);
});
