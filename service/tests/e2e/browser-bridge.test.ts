import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { promisify } from "node:util";
import { chromium } from "playwright";
import { expect, it } from "vitest";
import { createBridgeServer } from "../../../scripts/browser-bridge.mjs";
import { BrowserBridgeController } from "../../src/server/browser-bridge";
import { deferred } from "../unit/helpers/async";
import { listenOnLoopback } from "../unit/helpers/http-test-scenarios";
import { testDirectory } from "../unit/helpers/temp-directory";

const exec = promisify(execFile);
const bridgeScript = join(__dirname, "../../../scripts/browser-bridge.mjs");
const cliScript = join(__dirname, "../../../scripts/yaat-browser.mjs");

function browserCli(url: string) {
  return async (...args: string[]): Promise<unknown> => {
    const { stdout } = await exec(process.execPath, [cliScript, ...args], {
      env: { ...process.env, YAAT_BROWSER_BRIDGE_URL: url },
      timeout: 10_000,
    });
    return JSON.parse(stdout);
  };
}

it("inspects and interacts through the CLI with an existing HTTP tab and cleans up only bridge-opened tabs", async () => {
  const dir = testDirectory("bridge-interaction-");
  await using site = createServer((req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    if (req.url === "/race-destination") return res.end('<input id="late">');
    res.end(
      req.url === "/form"
        ? `<!doctype html><title>Survey</title>
      <main style="min-height: 1600px"><form>
      <label for="answer:1">Answer</label><input id="answer:1" name="answer" placeholder="Your answer">
      <div id="editor" contenteditable aria-label="Notes"></div>
      <select id="size"><option value="small">Small</option><option value="large">Large</option></select>
      <button id="submit" type="submit">Submit</button><output></output>
      </form><div id="outer" contenteditable>keep <span id="inner" contenteditable tabindex="0">old</span> text</div></main>
      <script>
        const form = document.querySelector('form');
        const output = document.querySelector('output');
        const input = form.elements.answer;
        const nativeValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
        let tracked = input.value;
        Object.defineProperty(input, 'value', {
          get() { return nativeValue.get.call(this); },
          set(value) { tracked = value; nativeValue.set.call(this, value); },
        });
        input.addEventListener('input', () => { if (input.value !== tracked) form.dataset.native = 'yes'; });
        form.addEventListener('change', (event) => { form.dataset.changed = event.target.value; });
        form.addEventListener('keydown', (event) => { form.dataset.down = event.key; });
        form.addEventListener('keyup', (event) => { form.dataset.up = event.key; });
        form.addEventListener('submit', (event) => {
          event.preventDefault();
          output.value = [input.value, document.querySelector('#editor').textContent, form.elements.size.value].join('/');
        });
      </script>`
        : "<!doctype html><title>Home</title><main>Home</main>",
    );
  });
  const origin = `http://127.0.0.1:${await listenOnLoopback(site)}`;
  const userDataDir = join(dir, "profile");
  await using context = await chromium.launchPersistentContext(userDataDir, {
    channel: "chromium",
    args: ["--remote-debugging-port=0"],
    viewport: { width: 960, height: 640 },
  });
  const existing = context.pages()[0];
  await existing.goto(origin + "/form");
  const other = await context.newPage();
  await other.goto(origin + "/other");
  await other.bringToFront();
  const privileged = await context.newPage();
  await privileged.goto("chrome://version/");
  const inspect = await context.newCDPSession(privileged);
  const {
    targetInfo: { targetId: privilegedId },
  } = await inspect.send("Target.getTargetInfo");
  await inspect.detach();
  await other.bringToFront();

  const bridge = createBridgeServer({
    userDataDir,
    socketPath: join(dir, "tabs.sock"),
    token: "test",
  });
  await using _running = { [Symbol.asyncDispose]: () => bridge.close() };
  const port = await bridge.listen();
  const controller = new BrowserBridgeController({
    port: 0,
    http_endpoint: `http://127.0.0.1:${port}`,
    token: "test",
  });
  await using _relay = { [Symbol.asyncDispose]: () => controller.close() };
  await controller.start();
  await expect.poll(async () => (await controller.status()).state).toBe("connected");
  const cli = browserCli(controller.sessionEnv().YAAT_BROWSER_BRIDGE_URL);
  const targets = (await cli("targets")) as { targetId: string; url: string; owned: boolean }[];
  expect(targets).not.toContainEqual(expect.objectContaining({ targetId: privilegedId }));
  const existingTarget = targets.find((target) => target.url.endsWith("/other"))!;
  expect(existingTarget.owned).toBe(false);
  await cli("navigate", existingTarget.targetId, origin + "/navigated");
  await other.waitForURL(origin + "/navigated");

  const queried = deferred();
  await other.exposeFunction("selectorQueried", queried.resolve);
  await other.evaluate(() => {
    const query = document.querySelectorAll.bind(document);
    document.querySelectorAll = function (selector: string) {
      if (selector === "#late") {
        document.querySelectorAll = query;
        void (window as unknown as { selectorQueried(): Promise<void> }).selectorQueried();
      }
      return query(selector);
    };
  });
  const pendingInput = cli(
    "type",
    existingTarget.targetId,
    "#late",
    "wrong document",
    "--timeout",
    "3000",
  ).then(
    () => "typed",
    (error: unknown) => String(error),
  );
  await Promise.race([
    queried.promise,
    pendingInput.then((result) => {
      throw new Error(`Type ended before querying the selector: ${result}`);
    }),
  ]);
  await cli("navigate", existingTarget.targetId, origin + "/race-destination");
  await other.waitForURL(origin + "/race-destination");
  const inputResult = await pendingInput;
  expect(await other.locator("#late").inputValue()).toBe("");
  expect(inputResult).toContain("Timed out waiting for actionable element: #late");

  const form = targets.find((target) => target.url.endsWith("/form"))!;
  expect(form.owned).toBe(false);
  await expect(cli("fill", privilegedId, "input", "unexpected")).rejects.toMatchObject({
    stderr: expect.stringContaining("Expected an HTTP(S) URL") as unknown,
  });

  const { targetId } = form;
  expect(
    await cli("snapshot", targetId, "--selector", "form", "--max-elements", "2"),
  ).toMatchObject({
    title: "Survey",
    elements: [
      {
        selector: "#answer\\:1",
        tag: "input",
        type: "text",
        name: "answer",
        label: "Answer",
        placeholder: "Your answer",
        value: "",
        disabled: false,
      },
      { selector: "#editor", tag: "div", ariaLabel: "Notes" },
    ],
  });
  await expect(
    cli("press", targetId, "Enter", "#missing", "--timeout", "250"),
  ).rejects.toMatchObject({
    stderr: expect.stringContaining("Timed out waiting for actionable element") as unknown,
  });
  await cli("fill", targetId, "#answer\\:1", "雪 ' survey");
  expect(await existing.locator("form").getAttribute("data-native")).toBe("yes");
  expect(await existing.locator("form").getAttribute("data-changed")).toBe("雪 ' survey");
  await cli("fill", targetId, "#editor", "");
  await cli("type", targetId, "#editor", "世界!");
  await cli("press", targetId, "Backspace");
  expect(await existing.locator("form").getAttribute("data-down")).toBe("Backspace");
  expect(await existing.locator("form").getAttribute("data-up")).toBe("Backspace");
  await cli("select", targetId, "#size", "large");
  expect(await existing.locator("form").getAttribute("data-changed")).toBe("large");
  await cli("click", targetId, "#submit");
  expect(await existing.locator("output").textContent()).toBe("雪 ' survey/世界/large");
  await cli("fill", targetId, "#answer\\:1", "updated");
  await cli("press", targetId, "Enter", "#answer\\:1");
  expect(await existing.locator("output").textContent()).toBe("updated/世界/large");
  await cli("fill", targetId, "#inner", "new");
  expect(await existing.locator("#outer").textContent()).toBe("keep new text");

  const pngPath = join(dir, "survey 雪.png");
  const result = await cli("screenshot", targetId, "--full-page", "--out", pngPath);
  const png = readFileSync(pngPath);
  expect(result).toEqual({ path: pngPath, bytes: png.length, format: "png" });
  expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  expect(png.readUInt32BE(20)).toBeGreaterThanOrEqual(1600);
  const viewport = (await cli("screenshot", targetId)) as {
    base64: string;
    bytes: number;
    format: string;
  };
  expect(viewport.format).toBe("png");
  const viewportPng = Buffer.from(viewport.base64, "base64");
  expect(viewportPng.length).toBe(viewport.bytes);
  expect(viewportPng.readUInt32BE(20)).toBeLessThan(png.readUInt32BE(20));

  expect(await other.evaluate(() => document.hasFocus())).toBe(true);
  await cli("activate", targetId);
  await expect.poll(() => existing.evaluate(() => document.hasFocus())).toBe(true);
  const closed = existing.waitForEvent("close");
  await cli("close", targetId);
  await closed;

  const opened = context.waitForEvent("page");
  const temporary = (await cli("open", origin + "/temporary", "--wait-selector", "main")) as {
    targetId: string;
  };
  const temp = await opened;
  expect(await cli("targets")).toContainEqual(
    expect.objectContaining({ targetId: temporary.targetId, owned: true }),
  );
  await bridge.close();
  await expect.poll(() => temp.isClosed()).toBe(true);
  expect(other.isClosed()).toBe(false);
  expect(privileged.isClosed()).toBe(false);
}, 20_000);

it.skipIf(process.platform === "win32")(
  "closes explicitly selected active and pinned tabs in a batch of more than 200 IDs",
  async () => {
    // Leave room for the native host socket under the long macOS temp directory.
    const home = testDirectory("bt-");
    const userDataDir = join(home, "profile");
    const env = { ...process.env, HOME: home };
    await exec(
      process.execPath,
      [bridgeScript, "--install", "--no-start", "--user-data-dir", userDataDir],
      {
        env: { ...env, PATH: "" },
        timeout: 5_000,
      },
    );
    const extension = join(home, ".local/share/yaat-browser-bridge/extension");
    await using context = await chromium.launchPersistentContext(userDataDir, {
      channel: "chromium",
      env,
      args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
    });
    const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
    const selected = await worker.evaluate(async () => {
      // Use the browser's tabs API to set up state the CLI does not modify.
      const { tabs } = (
        globalThis as unknown as {
          chrome: {
            tabs: {
              create(options: { active: boolean; pinned?: boolean }): Promise<{ id: number }>;
            };
          };
        }
      ).chrome;
      const pinned = await tabs.create({ active: false, pinned: true });
      const active = await tabs.create({ active: true });
      return [pinned.id, active.id];
    });
    const bridge = createBridgeServer({
      userDataDir,
      socketPath: join(home, ".local/state/yaat-browser-bridge/local.sock"),
    });
    await using _running = { [Symbol.asyncDispose]: () => bridge.close() };
    const cli = browserCli(`http://127.0.0.1:${await bridge.listen()}`);
    await expect
      .poll(() => cli("status"), { timeout: 5_000 })
      .toMatchObject({ tabs: { state: "connected" } });
    expect(await cli("tabs", "list")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: selected[0], pinned: true }),
        expect.objectContaining({ id: selected[1], active: true }),
      ]),
    );
    const missing = Array.from({ length: 199 }, (_, i) => 100_000 + i);
    expect(await cli("tabs", "close", ...selected.concat(missing).map(String))).toEqual({
      closed: selected,
      skipped: missing.map((id) => ({ id, reason: "missing" })),
    });
    const remaining = (await cli("tabs", "list")) as { id: number }[];
    for (const id of selected) expect(remaining.some((tab) => tab.id === id)).toBe(false);
  },
  20_000,
);
