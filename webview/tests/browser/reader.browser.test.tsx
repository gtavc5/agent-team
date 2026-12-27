import { fireEvent } from "@testing-library/react";
import type {} from "@vitest/browser-playwright";
import { afterEach, expect, it } from "vitest";
import { cdp, page, userEvent } from "vitest/browser";
import type { Message } from "../../src/domain/client";
import { initFrame, searchReply } from "../fakeSocket";
import {
  cleanupSocketApp,
  contentsRange,
  emulateTouch,
  get,
  mountSocketApp,
  socketReceiver,
} from "../helpers/appBrowserKit";
import { nextPaint, scrollGap, scrollTo, themedViewport } from "../helpers/browser";
import { agent as makeAgent, message, workspace } from "../helpers/fixtures";
import "../../src/styles.css";

const agent = makeAgent("a", { name: "Alice" });
const chat = workspace("w", { name: "Reader workspace", agents: [agent] });
const other = workspace("other", { name: "Other workspace", agents: [agent] });
const prompt = (index: number, fields: Partial<Message> = {}) =>
  message(`m${index}`, {
    timestamp: 1000 + index,
    content: `Reply ${index}\n\n${"A paragraph of work in progress. ".repeat(4)}`,
    ...fields,
  });
const history = (count: number, start = 0) =>
  Array.from({ length: count }, (_, i) => prompt(start + i));
const bottom = (scroll: HTMLElement) => expect.poll(() => scrollGap(scroll)).toBeLessThanOrEqual(2);
async function scrollAndPaint(scroll: HTMLElement, top: number) {
  scrollTo(scroll, top);
  await nextPaint();
}
async function boot(width: number, theme: string, workspaces = [chat]) {
  await themedViewport(width, 844, theme);
  const { sock, view } = mountSocketApp(undefined, initFrame(workspaces));
  return { scroll: get(".messages"), sock, view, ...socketReceiver(sock, chat.id) };
}

afterEach(() => {
  cleanupSocketApp();
  document.getSelection()?.removeAllRanges();
});

it("moves the mounted reader window on live append without losing focus or selection", async () => {
  const { scroll, historyPage, append } = await boot(1280, "light");
  historyPage(chat.id, history(100), { hasMore: false });
  await bottom(scroll);
  await scrollAndPaint(scroll, scroll.scrollHeight / 2);
  const leading = get("[data-window-first]");
  const control = get(".btn-quote", leading);
  const selected = get(".message-content p", leading.nextElementSibling!);
  control.focus({ preventScroll: true });
  const selection = document.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(contentsRange(selected));
  await scrollAndPaint(scroll, scroll.scrollTop + 320);
  expect(get("[data-window-first]")).toBe(leading);
  append(prompt(100));
  expect(get("[data-window-first]")).not.toBe(leading);
  expect(document.activeElement).toBe(control);
  expect(selection.toString()).toBe(selected.textContent);
});

it("collapses a large live trace immediately without shifting the reading anchor", async () => {
  const { scroll, historyPage } = await boot(1280, "light");
  const events = Array.from({ length: 12 }, (_, i) => ({
    kind: "thinking" as const,
    content: `Trace row ${i}.\n\n${"A paragraph of settled reasoning.\n\n".repeat(5)}`,
  }));
  historyPage(chat.id, [
    ...history(12),
    prompt(12, {
      events,
      content: "",
      status: "streaming",
      liveThinkingSince: Date.now(),
      liveThinking: "Still thinking",
    }),
  ]);
  await bottom(scroll);
  const group = get("#msg-m12 .step-group");
  const toggle = get<HTMLButtonElement>(".trace-header-toggle", group);
  const foldBody = () => get(".chat-fold-body", group);
  fireEvent.click(toggle);
  await expect.poll(() => foldBody().dataset.folding).toBeUndefined();
  const anchor = toggle.getBoundingClientRect().top;
  fireEvent.click(toggle);
  expect(foldBody()).toBeNull();
  await nextPaint();
  expect(Math.abs(toggle.getBoundingClientRect().top - anchor)).toBeLessThanOrEqual(2);
});

it("carries a picked quote across workspace switches", async () => {
  const { historyPage } = await boot(1280, "light", [chat, other]);
  historyPage(chat.id, [prompt(1, { agentId: agent.id, content: "Reader reply" })]);
  fireEvent.click(get("#msg-m1 .btn-quote"));
  await page.getByText(other.name, { exact: true }).click();
  historyPage(other.id, [prompt(1)]);
  const crossSession = get("div.quote-bar-content");
  expect(get(".quote-bar-agent", crossSession).textContent).toContain(agent.name);
  expect(get(".quote-bar-preview", crossSession).textContent).toBe("Reader reply");
  await page.getByText(chat.name, { exact: true }).click();
  expect(get("button.quote-bar-content").textContent).toContain("Reader reply");
});

it(
  "reveals matching HTML and open diagram source until the search is dismissed",
  { timeout: 25000 },
  async () => {
    const { sock, receive, historyPage } = await boot(1280, "light");
    const msg = prompt(1, {
      content:
        "intro\n\n```html\n<p>needle</p><script>let clicks = 0</script>\n```\n\n```dot\ndigraph { needle -> end }\n```",
    });
    historyPage(chat.id, [msg], { hasMore: false });
    await page.getByRole("button", { name: "Preview diagram" }).click();
    const graphic = page.getByRole("button", { name: "Enlarge diagram" });
    await expect.element(graphic).toBeVisible();
    await page.getByRole("button", { name: "Run JS" }).click();
    const sandbox = get<HTMLIFrameElement>("#msg-m1 iframe").contentWindow!;
    await userEvent.keyboard("{Control>}k{/Control}");
    const search = page.getByPlaceholder("Sessions, files, code…");
    await search.fill("intro needle");
    await expect.poll(() => sock.frames("search").length).toBe(1);
    receive(searchReply("intro needle", chat, msg));
    fireEvent.click(get('[role="option"]'));
    await expect.poll(() => CSS.highlights.get("search-hits")?.size).toBe(3);
    const sourceHits = [...CSS.highlights.get("search-hits")!].filter(
      (range) => range.startContainer.parentElement?.closest("pre")?.hidden === false,
    );
    expect(sourceHits).toHaveLength(2);
    await page.getByRole("button", { name: "Dismiss matches" }).click();
    await expect.element(graphic).toBeVisible();
    expect(sandbox.closed).toBe(false);
    expect(get("#msg-m1 iframe")).not.toBeNull();
  },
);

it("opens the literal ViewImage path with a native keyboard action", async () => {
  const { historyPage } = await boot(1280, "light");
  const imagePath = "C:\\captures\\one.png";
  historyPage(chat.id, [
    prompt(1, {
      events: [
        {
          kind: "tool_use",
          content: `**ViewImage** \`${imagePath}\``,
          toolName: "ViewImage",
          toolUseId: "image-1",
          toolResult: "done",
        },
      ],
    }),
  ]);
  await page.getByRole("button", { name: "Expand steps" }).click();
  const link = page.getByRole("button", { name: imagePath });
  (link.element() as HTMLElement).focus();
  const requests: string[] = [];
  const observer = new PerformanceObserver((entries) => {
    for (const entry of entries.getEntries()) {
      const url = new URL(entry.name);
      if (url.pathname.endsWith("/api/file")) requests.push(url.search);
    }
  });
  observer.observe({ type: "resource" });
  try {
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByRole("complementary", { name: "Files" })).toBeVisible();
    await expect
      .poll(() => requests.map((query) => Object.fromEntries(new URLSearchParams(query))))
      .toContainEqual({ ws: chat.id, path: imagePath, literal: "1" });
  } finally {
    observer.disconnect();
  }
});

it("keeps normal KaTeX scrollbar-free", async () => {
  const { historyPage } = await boot(390, "dark");
  historyPage(chat.id, [
    prompt(1, {
      content: [
        String.raw`$$z_k = b_k + W_k^\top x_{\text{local}} + \sum_m I_m V_{m,k}^\top c_m$$`,
        "",
        String.raw`Items (\(N_{\text{effective}}\), \(N_{\text{disagree}}\))`,
      ].join("\n"),
    }),
  ]);
  await expect.poll(() => document.querySelectorAll(".message-content .katex").length).toBe(3);
  await document.fonts.ready;
  const display = get(".message-content span.katex-display");
  expect(display.scrollHeight).toBeLessThanOrEqual(display.clientHeight);
  const inline = [
    ...document.querySelectorAll(".message-content .katex:not(.katex-display .katex)"),
  ];
  expect(inline).toHaveLength(2);
  for (const el of inline) {
    expect(el.scrollWidth).toBeLessThanOrEqual(el.clientWidth);
    expect(el.scrollHeight).toBeLessThanOrEqual(el.clientHeight);
  }
});

it("scrubs phone history without moving the reader until release, and cancels to the left", async () => {
  const { scroll, historyPage } = await boot(390, "light");
  historyPage(
    chat.id,
    Array.from({ length: 24 }, (_, i) => [
      prompt(i * 2, { kind: "user", agentId: null, content: "Question " + i }),
      prompt(i * 2 + 1, { replyTo: "m" + i * 2 }),
    ]).flat(),
    { hasMore: false },
  );
  await bottom(scroll);
  const session = cdp();
  const frame = window.frameElement!.getBoundingClientRect();
  const touch = (type: "touchStart" | "touchMove" | "touchEnd", x = 0, y = 0) =>
    session.send("Input.dispatchTouchEvent", {
      type,
      touchPoints:
        type === "touchEnd"
          ? []
          : [
              {
                x: frame.x + (x * frame.width) / innerWidth,
                y: frame.y + (y * frame.height) / innerHeight,
              },
            ],
    });
  await emulateTouch(true, session);
  try {
    const grip = () => get(".turn-grip");
    const visible = () => grip()?.checkVisibility({ checkOpacity: true }) ?? false;
    const reveal = async () => {
      await touch("touchStart", 180, 220);
      await touch("touchMove", 180, 330);
      await touch("touchMove", 180, 410);
      await new Promise((resolve) => setTimeout(resolve, 110));
      await touch("touchEnd");
      await expect.poll(visible).toBe(true);
      await nextPaint();
    };
    const scrubToFirst = async () => {
      const { x, y, width, height } = grip().getBoundingClientRect();
      const right = x + width / 2;
      await touch("touchStart", right, y + height / 2);
      await touch("touchMove", right, scroll.getBoundingClientRect().top + 8);
      await expect.poll(() => get(".turn-preview")?.textContent).toContain("Question 0");
    };
    await expect.poll(visible, { message: "No entry at the latest turn" }).toBe(true);
    expect(scroll.clientWidth).toBe(scroll.offsetWidth);
    const before = scroll.scrollTop;
    await scrubToFirst();
    expect(scroll.scrollTop).toBe(before);
    await touch("touchMove", 250, 160);
    await touch("touchEnd");
    await expect.poll(() => get(".turn-preview")).toBeNull();
    expect(scroll.scrollTop).toBe(before);
    await expect.poll(visible).toBe(true);
    await reveal();
    await expect.poll(() => scroll.scrollTop).toBeLessThan(before);
    const at = grip().getBoundingClientRect();
    const x = at.x + at.width / 2;
    const y = scroll.getBoundingClientRect().top + scroll.clientHeight / 2;
    await touch("touchStart", x, at.y + at.height / 2);
    await touch("touchMove", x, y);
    await expect.poll(() => get(".turn-position")).toBeTruthy();
    const turn = get(".turn-position").textContent;
    await touch("touchMove", x - 84, y);
    await expect.poll(() => get(".turn-preview")).toBeNull();
    await touch("touchMove", x, y);
    await expect.poll(() => get(".turn-position")?.textContent).toBe(turn);
    const previous = scroll.scrollTop;
    await touch("touchEnd");
    await expect.poll(() => scroll.scrollTop).toBeLessThan(previous);
    await nextPaint();
    const landing = scroll.scrollTop;
    await touch("touchStart", 180, 330);
    await touch("touchMove", 190, 360);
    await touch("touchMove", 200, 380);
    await new Promise((resolve) => setTimeout(resolve, 110));
    await touch("touchEnd");
    await expect.poll(() => scroll.scrollTop).toBeLessThan(landing);
    await touch("touchStart", x, y);
    await expect.poll(() => get(".turn-position")?.textContent).toBe(turn);
    await touch("touchMove", x, scroll.getBoundingClientRect().top + 8);
    await expect.poll(() => get(".turn-preview")?.textContent).toContain("Question 0");
    await touch("touchEnd");
    await expect.poll(() => scroll.scrollTop).toBeLessThan(40);
    expect(get(".turn-preview")).toBeNull();
    await expect.poll(visible).toBe(true);
    await scrollAndPaint(scroll, scroll.scrollHeight);
    await expect.poll(visible).toBe(true);
  } finally {
    await emulateTouch(false, session);
  }
});

it("keeps phone text in place as attachment and Markdown previews decode", async () => {
  const { historyPage } = await boot(390, "light");
  historyPage(chat.id, [
    prompt(0, {
      kind: "user",
      agentId: null,
      images: [{ name: "Photo", url: "/avatars/Allen.jpg?attachment" }],
    }),
    prompt(1, {
      content:
        "![Diagram](/avatars/Laffey.jpg?diagram)\n\n[![Linked](/avatars/Allen.jpg?linked)](./diagram.jpg)\n\nAfter the diagram.",
    }),
  ]);
  const photo = get<HTMLImageElement>(".msg-images img");
  const diagram = get<HTMLImageElement>(".md-image-btn img");
  const linked = get<HTMLImageElement>('img[alt="Linked"]');
  const lines = () =>
    ["#msg-m0 .message-content", "#msg-m1 p:last-child"].map(
      (selector) => get(selector).getBoundingClientRect().top,
    );
  const before = lines();
  await Promise.all([photo.decode(), diagram.decode(), linked.decode()]);
  await nextPaint();
  expect(lines()).toEqual(before);
});
