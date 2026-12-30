#!/usr/bin/env node
import { setTimeout as sleep } from "node:timers/promises";
import { execFile, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";

const windows = process.platform === "win32";
const channels = ["stable", "beta", "dev", "canary"];
const browserNames = { chrome: "Google Chrome", edge: "Microsoft Edge" };
const inspect = (browser) => `${browser}://inspect/#remote-debugging`;
const enableDebugging = (browser) =>
  `Enable remote debugging at ${browser ? inspect(browser) : `${inspect("chrome")} or ${inspect("edge")}`}.`;

export function browserTargets(platform, home, env) {
  const layout = {
    win32: {
      chrome: ["Chrome", "Chrome Beta", "Chrome Dev", "Chrome SxS"],
      edge: ["Edge", "Edge Beta", "Edge Dev", "Edge SxS"],
    },
    darwin: {
      chrome: ["Chrome", "Chrome Beta", "Chrome Dev", "Chrome Canary"],
      edge: [
        "Microsoft Edge",
        "Microsoft Edge Beta",
        "Microsoft Edge Dev",
        "Microsoft Edge Canary",
      ],
    },
    linux: {
      chrome: [
        "google-chrome",
        "google-chrome-beta",
        "google-chrome-unstable",
        "google-chrome-canary",
      ],
      edge: ["microsoft-edge", "microsoft-edge-beta", "microsoft-edge-dev"],
    },
  }[platform];
  if (!layout) return [];
  return Object.entries(layout).flatMap(([browser, folders]) =>
    folders.map((folder, i) => {
      const userDataDir =
        platform === "win32"
          ? path.win32.join(
              env.LOCALAPPDATA || path.win32.join(home, "AppData", "Local"),
              browser === "chrome" ? "Google" : "Microsoft",
              folder,
              "User Data",
            )
          : platform === "darwin"
            ? path.posix.join(
                home,
                "Library",
                "Application Support",
                ...(browser === "chrome" ? ["Google", folder] : [folder]),
              )
            : path.posix.join(
                (browser === "chrome" && env.CHROME_CONFIG_HOME) ||
                  env.XDG_CONFIG_HOME ||
                  path.posix.join(home, ".config"),
                folder,
              );
      return { browser, channel: channels[i], userDataDir };
    }),
  );
}

function readDevToolsActivePort(userDataDir) {
  const filePath = path.join(userDataDir, "DevToolsActivePort");
  const raw = fs.readFileSync(filePath, "utf-8");
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length < 2) {
    throw new Error(`Invalid DevToolsActivePort in ${filePath}`);
  }
  const port = Number(lines[0]);
  const wsPath = lines[1];
  if (
    !/^\d+$/.test(lines[0]) ||
    port <= 0 ||
    port > 65535 ||
    !/^\/[a-zA-Z0-9/._-]+$/.test(wsPath)
  ) {
    throw new Error(`Invalid DevToolsActivePort entry in ${filePath}: ${lines[0]} ${wsPath}`);
  }
  return { port, wsPath };
}

function bearerMatches(header, expected) {
  if (!expected) return true;
  if (typeof header !== "string" || !header.startsWith("Bearer ")) return false;
  const got = Buffer.from(header.slice("Bearer ".length));
  const want = Buffer.from(expected);
  return got.length === want.length && timingSafeEqual(got, want);
}

function allowed(req) {
  return (
    req.headers.origin === undefined &&
    /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(req.headers.host ?? "")
  );
}

function probeDevToolsTcp(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(1_000, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

async function activeDevToolsPort(userDataDir) {
  try {
    const { port } = readDevToolsActivePort(userDataDir);
    if (await probeDevToolsTcp(port)) return port;
  } catch {
    // A missing or malformed endpoint is not a browser candidate.
  }
}

function targetLabel({ browser, channel, userDataDir, port }) {
  return `${browser ? browserNames[browser] : "Browser"}${channel ? ` (${channel})` : ""}: ${userDataDir}${port ? ` (127.0.0.1:${port})` : ""}`;
}

async function resolveBrowserTarget(args, installed) {
  const { browser, channel, userDataDir } = args;
  const targets = browserTargets(process.platform, os.homedir(), process.env);
  function fixedDir(dir, name) {
    const resolved = path.resolve(dir);
    const known = targets.find((target) => !path.relative(resolved, target.userDataDir));
    return { userDataDir: resolved, browser: name ?? known?.browser };
  }
  if (userDataDir) {
    if (channel) throw new Error("--channel cannot be combined with --user-data-dir");
    return fixedDir(userDataDir, browser);
  }
  if (browser) {
    const target = targets.find(
      (row) => row.browser === browser && row.channel === (channel ?? "stable"),
    );
    if (target) return target;
    throw new Error(
      `${browserNames[browser]} ${channel ?? "stable"} has no default User Data directory on ${process.platform}. Pass --user-data-dir <dir>.`,
    );
  }
  if (installed.userDataDir) {
    if (channel)
      throw new Error(
        "--channel cannot override the installed browser on its own. Pass --browser chrome|edge as well.",
      );
    return fixedDir(installed.userDataDir, installed.browser);
  }
  const results = await Promise.all(
    targets
      .filter((target) => !channel || target.channel === channel)
      .map(async (target) => {
        const port = await activeDevToolsPort(target.userDataDir);
        return port ? { ...target, port } : null;
      }),
  );
  const active = results.filter(Boolean);
  if (!active.length) {
    throw new Error(
      `No active Chrome or Edge DevTools endpoint${channel ? ` for ${channel}` : ""}. ${enableDebugging()} Or pass --browser chrome|edge or --user-data-dir <dir>.`,
    );
  }
  if (active.length > 1) {
    throw new Error(
      `Multiple active browsers:\n${active.map((target) => `  ${targetLabel(target)}`).join("\n")}\nPass --browser, --channel, or --user-data-dir to select one.`,
    );
  }
  console.log(`[browser-bridge] Auto-selected ${targetLabel(active[0])}`);
  return active[0];
}

function webUrl(url) {
  if (typeof url !== "string" || !/^https?:\/\//i.test(url))
    throw new Error("Expected an HTTP(S) URL");
  return new URL(url).href;
}

function number(value, min, max) {
  if (!Number.isInteger(value) || value < min || value > max)
    throw new Error(`Expected integer in ${min}..${max}`);
  return value;
}

function waitForSelector(selector, timeout) {
  return new Promise((resolve) => {
    const found = () => !!document.querySelector(selector);
    if (found()) return resolve({ found: true, url: location.href });
    const deadline = Date.now() + timeout;
    function check() {
      if (!found() && Date.now() < deadline) return;
      clearInterval(timer);
      observer.disconnect();
      resolve({ found: found(), url: location.href });
    }
    const observer = new MutationObserver(check);
    observer.observe(document, {
      childList: true,
      attributes: true,
      subtree: true,
      characterData: true,
    });
    const timer = setInterval(check, Math.min(250, timeout));
  });
}

async function scrollPage(times, delay) {
  for (let i = 0; i < times; i++) {
    window.scrollBy(0, Math.round(innerHeight * 0.85));
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
  return { y: scrollY, height: document.documentElement.scrollHeight };
}

function pageText(maxChars, links) {
  return {
    url: location.href,
    title: document.title,
    text: (document.body?.innerText ?? "").slice(0, maxChars),
    ...(links && {
      links: Array.from(document.links)
        .filter((a) => /^https?:$/.test(a.protocol))
        .slice(0, 1000)
        .map((a) => ({ text: a.innerText, href: a.href })),
    }),
  };
}

const pageCall = (fn, ...args) => `(${fn})(...${JSON.stringify(args)})`;

function selectorArg(value) {
  if (typeof value !== "string" || !value.trim()) throw new Error("Missing CSS selector");
  return value;
}

// These functions are serialized into the attached page. Keep their DOM
// dependencies local and pass selectors and data as values, not source code.
function snapshotPage(selector, maxElements) {
  const root = selector === null ? document : document.querySelector(selector);
  if (!root) throw new Error("Snapshot selector did not match");
  const controls =
    'a[href], button, input:not([type="hidden"]), select, textarea, summary, [role], [tabindex], [contenteditable]:not([contenteditable="false"])';
  function css(el) {
    const parts = [];
    for (let node = el; node; node = node.parentElement) {
      if (node.id) {
        const id = `#${CSS.escape(node.id)}`;
        const matches = document.querySelectorAll(id);
        if (matches.length === 1 && matches[0] === node) {
          parts.unshift(id);
          break;
        }
      }
      const tag = CSS.escape(node.localName);
      const index = node.parentElement
        ? Array.from(node.parentElement.children).indexOf(node) + 1
        : 0;
      parts.unshift(index ? `${tag}:nth-child(${index})` : tag);
    }
    return parts.join(" > ");
  }
  const short = (value) => value?.trim().slice(0, 500);
  const elements = [];
  const candidates = root.matches?.(controls)
    ? [root, ...root.querySelectorAll(controls)]
    : root.querySelectorAll(controls);
  for (const el of candidates) {
    if (!el.getClientRects().length || getComputedStyle(el).visibility !== "visible") continue;
    const label =
      Array.from(el.labels ?? [])
        .map((node) => node.innerText)
        .join(" ") ||
      (el.getAttribute("aria-labelledby") ?? "")
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.innerText)
        .join(" ");
    elements.push({
      selector: css(el),
      tag: el.localName,
      role: short(el.getAttribute("role")),
      type: short(el.getAttribute("type") ?? (typeof el.type === "string" ? el.type : null)),
      name: short(el.getAttribute("name")),
      label: short(label),
      placeholder: short(el.getAttribute("placeholder")),
      ariaLabel: short(el.getAttribute("aria-label")),
      text: short(el.innerText ?? el.textContent),
      value:
        typeof el.value === "string" && !["password", "file"].includes(el.type)
          ? el.value.slice(0, 500)
          : undefined,
      checked:
        typeof el.checked === "boolean"
          ? el.checked
          : (el.getAttribute("aria-checked") ?? undefined),
      disabled: el.matches(":disabled") || !!el.closest('[inert], [aria-disabled="true"]'),
    });
    if (elements.length >= maxElements) break;
  }
  return { url: location.href, title: document.title, elements };
}

function actOnElement(op, selector, value, deadline) {
  if (Date.now() >= deadline) return false;
  const matches = document.querySelectorAll(selector);
  if (!matches.length) return false;
  if (matches.length > 1) throw new Error("CSS selector matches more than one element");
  const el = matches[0];
  if (
    !el.getClientRects().length ||
    getComputedStyle(el).visibility !== "visible" ||
    el.matches(":disabled") ||
    el.closest('[inert], [aria-disabled="true"]')
  )
    return false;

  const textInput =
    el instanceof HTMLTextAreaElement ||
    (el instanceof HTMLInputElement &&
      [
        "text",
        "search",
        "tel",
        "url",
        "email",
        "password",
        "number",
        "date",
        "datetime-local",
        "month",
        "week",
        "time",
      ].includes(el.type));
  if (op === "fill" || op === "type") {
    if (!textInput && !el.isContentEditable)
      throw new Error("Expected a text input, textarea or contenteditable element");
    if (el.readOnly) return false;
  }
  if (op === "select" && !(el instanceof HTMLSelectElement))
    throw new Error("Expected a select element");

  el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
  el.focus();
  if (!el.isConnected) throw new Error("Element changed during focus; inspect the page again");
  if (op === "click") {
    if (typeof el.click === "function") el.click();
    else
      el.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, composed: true }),
      );
    return true;
  }
  if (document.activeElement !== el) throw new Error("Element did not receive focus");
  if (op === "type" || op === "press") return true;

  if (op === "select") {
    const option = Array.from(el.options).find(
      (option) => option.value === value && !option.matches(":disabled"),
    );
    if (!option) throw new Error("No enabled option matches the supplied value");
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "selectedIndex").set.call(
      el,
      option.index,
    );
  } else if (el.isContentEditable) {
    el.textContent = value;
  } else {
    const proto =
      el instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value").set.call(el, value);
  }
  el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  return true;
}

function keyParams(key) {
  const named = {
    Backspace: 8,
    Tab: 9,
    Enter: 13,
    Escape: 27,
    Space: 32,
    PageUp: 33,
    PageDown: 34,
    End: 35,
    Home: 36,
    ArrowLeft: 37,
    ArrowUp: 38,
    ArrowRight: 39,
    ArrowDown: 40,
    Delete: 46,
  };
  if (Object.hasOwn(named, key)) {
    return {
      key: key === "Space" ? " " : key,
      code: key,
      windowsVirtualKeyCode: named[key],
      ...(key === "Enter" ? { text: "\r" } : key === "Space" ? { text: " " } : {}),
    };
  }
  if (typeof key === "string" && /^[0-9a-z]$/i.test(key)) {
    const upper = key.toUpperCase();
    return {
      key,
      code: (/^\d$/.test(key) ? "Digit" : "Key") + upper,
      windowsVirtualKeyCode: upper.charCodeAt(0),
      text: key,
    };
  }
  throw new Error(
    "Unsupported key: use a named key (e.g. Enter, Tab, Escape) or a letter or digit",
  );
}

const actions = ["bg.click", "bg.fill", "bg.type", "bg.press", "bg.select"];
const pageUnavailable =
  /No page document|context was destroyed|Cannot find context|Cannot find object|Inspected target navigated/i;

function backgroundBrowser(userDataDir) {
  let state = "waiting_for_chrome",
    deniedEndpoint,
    ws,
    probing = false,
    stopped = false,
    sequence = 0;
  const pending = new Map();
  const ownedTargets = new Set();
  const opening = new Set();
  const sessions = new Map();

  // Only a new DevTools endpoint or explicit activity may retry a rejected handshake.
  async function discover(retry = false) {
    if (stopped || ws || probing) return;
    probing = true;
    try {
      const { port, wsPath } = readDevToolsActivePort(userDataDir);
      const url = `ws://127.0.0.1:${port}${wsPath}`;
      if (!retry && deniedEndpoint === url) {
        state = "approval_denied";
        return;
      }
      if (!(await probeDevToolsTcp(port)) || stopped) {
        state = "waiting_for_chrome";
        return;
      }

      state = "waiting_for_approval";
      const socket = (ws = new WebSocket(url));
      socket.onopen = () => {
        deniedEndpoint = undefined;
        state = "connected";
      };
      socket.onmessage = (event) => {
        const msg = JSON.parse(event.data);
        const request = pending.get(msg.id);
        if (!request) return;
        if (msg.error) request.reject(new Error(msg.error.message));
        else request.resolve(msg.result);
      };
      socket.onclose = () => {
        ws = undefined;
        if (state !== "connected") deniedEndpoint = url;
        state = state === "connected" ? "waiting_for_chrome" : "approval_denied";
        for (const request of pending.values()) request.reject(new Error("Browser disconnected"));
        sessions.clear();
        ownedTargets.clear();
      };
    } catch {
      state = "waiting_for_chrome";
    } finally {
      probing = false;
    }
  }

  function send(method, params = {}, sessionId, timeout = 15000) {
    if (ws?.readyState !== WebSocket.OPEN) return Promise.reject(new Error("Browser disconnected"));
    const id = ++sequence;
    const request = Promise.withResolvers();
    const timer = setTimeout(
      () => request.reject(new Error(`Browser timed out: ${method}`)),
      timeout,
    );
    pending.set(id, request);
    ws.send(JSON.stringify({ id, method, params, sessionId }));
    return request.promise.finally(() => {
      pending.delete(id);
      clearTimeout(timer);
    });
  }

  // Share one attachment across overlapping operations. A wait may depend on a
  // concurrent evaluation on this very page, so never queue it behind that wait.
  async function withPage(targetId, run, action = false) {
    let entry = sessions.get(targetId);
    if (!entry) {
      entry = {
        count: 0,
        ready: send("Target.attachToTarget", { targetId, flatten: true }).then(
          async ({ sessionId }) => {
            try {
              await send("Emulation.setFocusEmulationEnabled", { enabled: true }, sessionId);
              return sessionId;
            } catch (err) {
              await send("Target.detachFromTarget", { sessionId }).catch(() => {});
              throw err;
            }
          },
        ),
      };
      sessions.set(targetId, entry);
    }
    entry.count++;
    let sid;
    try {
      sid = await entry.ready;
      if (!action) return await run(sid);
      // Keep compound page interactions together, including against a bridge-issued navigation.
      const running = (entry.action ?? Promise.resolve()).catch(() => {}).then(() => run(sid));
      entry.action = running;
      return await running;
    } finally {
      if (--entry.count === 0 && sessions.get(targetId) === entry) {
        sessions.delete(targetId);
        if (sid) {
          await send("Emulation.setFocusEmulationEnabled", { enabled: false }, sid).catch(() => {});
          await send("Target.detachFromTarget", { sessionId: sid }).catch(() => {});
        }
      }
    }
  }

  async function webDocument(sid, timeout, bind = false) {
    const protocol = "/^https?:$/.test(location.protocol)";
    const { result: doc, exceptionDetails: failure } = await send(
      "Runtime.evaluate",
      { expression: bind ? `${protocol} ? document : null` : protocol, returnByValue: !bind },
      sid,
      timeout,
    );
    if (failure || !(bind ? doc.objectId : doc.value === true)) throw new Error("No page document");
    return doc.objectId;
  }

  async function evaluate(sid, expression, timeout) {
    // Bind execution to this document. A navigation between validation and
    // evaluation must not run the expression in a privileged replacement page.
    const objectId = await webDocument(sid, Math.min(timeout, 15000), true);
    try {
      const { result, exceptionDetails } = await send(
        "Runtime.callFunctionOn",
        {
          objectId,
          functionDeclaration:
            'function(){if(!/^https?:$/.test(this.location.protocol)) throw Error("Expected HTTP(S) page");return (0,eval)(' +
            JSON.stringify(expression) +
            ")}",
          awaitPromise: true,
          returnByValue: true,
        },
        sid,
        timeout,
      );
      if (exceptionDetails)
        throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
      return result.value ?? null;
    } finally {
      // A polling action can reuse this session for thousands of document checks.
      void send("Runtime.releaseObject", { objectId }, sid).catch(() => {});
    }
  }

  async function act(sid, op, p, checkConnection) {
    const press = op === "press" ? keyParams(p.key) : undefined;
    if (["fill", "type", "select"].includes(op) && typeof p.value !== "string")
      throw new Error("Expected a string value");
    if (press && p.selector === undefined) await webDocument(sid);
    else {
      const selector = selectorArg(p.selector);
      const timeout = number(p.timeoutMs ?? 15000, 1, 300000);
      const deadline = Date.now() + timeout;
      const expression = pageCall(actOnElement, op, selector, p.value, deadline);
      let ready;
      do {
        checkConnection();
        try {
          // Give the document check and reply time to arrive even at the selector deadline.
          ready = await evaluate(sid, expression, Math.max(1000, deadline - Date.now()));
        } catch (error) {
          if (!error.message.startsWith("Browser timed out:")) throw error;
          // A browser command may already have run when its reply times out.
          throw new Error(`Action outcome unknown for ${selector}: ${error.message}`);
        }
        if (!ready) await sleep(Math.min(100, Math.max(0, deadline - Date.now())));
      } while (!ready && Date.now() < deadline);
      if (!ready) throw new Error(`Timed out waiting for actionable element: ${selector}`);
    }
    checkConnection();
    if (op === "type") await send("Input.insertText", { text: p.value }, sid);
    if (press) {
      const { text, ...key } = press;
      await send("Input.dispatchKeyEvent", { type: "keyDown", ...key, text }, sid);
      await send("Input.dispatchKeyEvent", { type: "keyUp", ...key }, sid);
    }
    return { ok: true };
  }

  async function screenshot(sid, fullPage) {
    await webDocument(sid);
    let clip;
    if (fullPage) {
      const {
        cssContentSize: { width, height },
      } = await send("Page.getLayoutMetrics", {}, sid);
      clip = { x: 0, y: 0, width, height, scale: 1 };
      await webDocument(sid);
    }
    const { data: base64 } = await send(
      "Page.captureScreenshot",
      {
        format: "png",
        ...(clip && { clip, captureBeyondViewport: true }),
      },
      sid,
      60000,
    );
    const bytes = Buffer.byteLength(base64, "base64");
    if (bytes > 24 * 1024 * 1024) throw new Error("PNG exceeds 24 MiB; try a viewport screenshot");
    return { base64, bytes, format: "png" };
  }

  async function rpc(op, p, disconnected) {
    if (
      ![
        "bg.targets",
        "bg.open",
        "bg.navigate",
        "bg.close",
        "bg.wait",
        "bg.scroll",
        "bg.text",
        "bg.eval",
        "bg.snapshot",
        "bg.screenshot",
        "bg.activate",
        ...actions,
      ].includes(op)
    )
      throw new Error("Unsupported operation");
    if (state === "approval_denied") await discover(true);
    if (stopped || state !== "connected") throw new Error(state);
    const { targetId } = p;
    if (op === "bg.targets") {
      const { targetInfos } = await send("Target.getTargets");
      const pages = targetInfos.filter((t) => t.type === "page" && /^https?:\/\//i.test(t.url));
      return pages.map(({ targetId, url, title }) => ({
        targetId,
        url,
        title,
        owned: ownedTargets.has(targetId),
      }));
    }
    if (op === "bg.open") {
      const created = send("Target.createTarget", { url: webUrl(p.url), background: true }).then(
        ({ targetId }) => {
          ownedTargets.add(targetId);
          return { targetId };
        },
      );
      opening.add(created);
      try {
        return await created;
      } finally {
        opening.delete(created);
      }
    }
    if (typeof targetId !== "string" || !targetId) throw new Error("Missing targetId");
    const { targetInfo } = await send("Target.getTargetInfo", { targetId });
    if (targetInfo.type !== "page") throw new Error("Expected page target");
    // A newly opened target may not have advertised its first URL yet. Wait
    // still binds to a committed HTTP(S) document before querying it.
    if (op !== "bg.wait" || targetInfo.url) webUrl(targetInfo.url);
    if (op === "bg.close") {
      const result = await send("Target.closeTarget", { targetId });
      if (result.success) ownedTargets.delete(targetId);
      return result;
    }
    if (op === "bg.activate") {
      await send("Target.activateTarget", { targetId });
      return { targetId };
    }
    const action = actions.includes(op);
    function checkConnection() {
      if (disconnected()) throw new Error("Browser request disconnected");
    }
    return withPage(
      targetId,
      async (sid) => {
        checkConnection();
        if (action) return act(sid, op.slice(3), p, checkConnection);
        if (op === "bg.screenshot") return screenshot(sid, p.fullPage === true);
        if (op === "bg.snapshot")
          return evaluate(
            sid,
            pageCall(
              snapshotPage,
              p.selector === undefined ? null : selectorArg(p.selector),
              number(p.maxElements ?? 100, 1, 1000),
            ),
            15000,
          );
        if (op === "bg.navigate") {
          await webDocument(sid);
          checkConnection();
          const result = await send("Page.navigate", { url: webUrl(p.url) }, sid, 60000);
          if (result.errorText) throw new Error(result.errorText);
          return { targetId };
        }
        if (op === "bg.eval") {
          if (typeof p.expression !== "string" || !p.expression.trim())
            throw new Error("Missing expression");
          return evaluate(sid, p.expression, 120000);
        }
        if (op === "bg.wait") {
          const selector = selectorArg(p.selector);
          const timeout = number(p.timeoutMs ?? 15000, 1, 300000);
          // createTarget can report the destination before the first document commits.
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            const remaining = Math.max(1, deadline - Date.now());
            try {
              return await evaluate(
                sid,
                pageCall(waitForSelector, selector, remaining),
                remaining + 5000,
              );
            } catch (error) {
              if (!pageUnavailable.test(error.message)) throw error;
              await sleep(100);
            }
          }
          return { found: false };
        }
        if (op === "bg.scroll") {
          const times = number(p.times ?? 1, 1, 100),
            delay = number(p.delay ?? 500, 0, 10000);
          const duration = times * Math.max(delay, 1000);
          if (duration > 285000) throw new Error("Scroll duration exceeds the five-minute budget");
          return evaluate(sid, pageCall(scrollPage, times, delay), 15000 + duration);
        }
        return evaluate(
          sid,
          pageCall(pageText, number(p.maxChars ?? 20000, 1, 200000), p.links === true),
          15000,
        );
      },
      action || op === "bg.navigate" || op === "bg.screenshot",
    );
  }
  let timer;
  return {
    start() {
      void discover();
      timer = setInterval(discover, 1000);
    },
    state: () => state,
    rpc,
    async close() {
      stopped = true;
      clearInterval(timer);
      // Stop accepting work first. The browser can create a tab before reporting its ID.
      if (opening.size) await Promise.race([Promise.allSettled(opening), sleep(500)]);
      await Promise.allSettled(
        [...ownedTargets].map((targetId) =>
          send("Target.closeTarget", { targetId }, undefined, 500),
        ),
      );
      ws?.close();
    },
  };
}

const EXTENSION_VERSION = "1.0.2";
const HOST_NAME = "dev.yaat.tab_bridge";
const PUBLIC_KEY =
  "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEArHDq2KxRhGFOg2bnNOMY4XU6nkrYlnmj61R98GNAvci/hs+2Zp3zMLTO6bYezZGZ+JsYAU79psrlDzvW+mE0ATI0i3wnoXnyofL/29j3U9vNjE5gisGiHPalvFG1mRHWgcUP5mHtJd4w6XhvbfCp1vqzkaF256LZZ5XyfYJTxvYC4qCIfgE+KHbwiONWgr+DoP2O6WMk896IEgS2OmJ91P/F3BLpaue2iQUfXGlXIr4rBs5FTR4Zth16vMMEznTqFswp9hSiIfV+fO/FnAJCbGIe5SwZ6kcCpF3RXWxcDKcPsPmKYSAxc1MkxGu6KhdbxPmO3GNdYN8N8ys7PN7iCQIDAQAB";
const extensionId = createHash("sha256")
  .update(Buffer.from(PUBLIC_KEY, "base64"))
  .digest("hex")
  .slice(0, 32)
  .replace(/./g, (c) => String.fromCharCode(97 + parseInt(c, 16)));
const app = "yaat-browser-bridge";
const installDir = path.join(os.homedir(), ".local", "share", app);
const stateDir = path.join(os.homedir(), ".local", "state", app);
const localSocket = path.join(stateDir, "local.sock");
// One native socket can outlive a browser change. Bind requests to the data
// directory selected when the browser launched this host.
function profileId(dir) {
  return createHash("sha256").update(path.resolve(dir)).digest("hex");
}
const tabOps = ["tabs.ping", "tabs.list", "tabs.groups", "tabs.open", "tabs.close"];

// Serialized into the unpacked extension. Keep extension permissions here.
function background(host) {
  const fields =
    "id windowId index title url active pinned audible discarded groupId lastAccessed".split(" ");
  async function handle(op, p) {
    switch (op) {
      case "tabs.ping":
        return { version: chrome.runtime.getManifest().version };
      case "tabs.list":
        return (await chrome.tabs.query({})).map((tab) =>
          Object.fromEntries(fields.map((key) => [key, tab[key]])),
        );
      case "tabs.groups":
        return chrome.tabGroups.query({});
      case "tabs.open": {
        const { id, windowId, active } = await chrome.tabs.create({
          url: webUrl(p.url),
          active: false,
        });
        return { id, windowId, active };
      }
      case "tabs.close": {
        const { tabIds, olderThanDays } = p;
        if (
          !Array.isArray(tabIds) ||
          !tabIds.length ||
          !tabIds.every((id) => Number.isInteger(id) && id > 0)
        )
          throw new Error("Expected at least one positive integer tab ID");
        if (olderThanDays !== undefined && (!Number.isFinite(olderThanDays) || olderThanDays <= 0))
          throw new Error("Expected positive olderThanDays");
        const tabs = new Map((await chrome.tabs.query({})).map((t) => [t.id, t]));
        const closed = [],
          skipped = [];
        for (const id of new Set(tabIds)) {
          const tab = tabs.get(id);
          if (!tab) skipped.push({ id, reason: "missing" });
          else if (
            olderThanDays &&
            !(
              Number.isFinite(tab.lastAccessed) &&
              Date.now() - tab.lastAccessed >= olderThanDays * 86400000
            )
          )
            skipped.push({ id, reason: "age" });
          else closed.push(id);
        }
        if (closed.length) await chrome.tabs.remove(closed);
        return { closed, skipped };
      }
      default:
        throw new Error("Unknown tab operation");
    }
  }
  let delay = 1000;
  function connect() {
    const port = chrome.runtime.connectNative(host);
    port.onMessage.addListener(({ id, op, params }) => {
      delay = 1000;
      void handle(op, params).then(
        (data) => port.postMessage({ id, data }),
        (err) => port.postMessage({ id, error: err.message }),
      );
    });
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      setTimeout(connect, delay);
      delay = Math.min(delay * 2, 15000);
    });
  }
  // Register a startup event so the browser wakes the worker on the next launch.
  chrome.runtime.onStartup.addListener(() => {});
  connect();
}

async function body(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 256 * 1024) throw new Error("Request too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}

function serve(handler, token, profile) {
  return http.createServer((req, res) => {
    if (!allowed(req) || !bearerMatches(req.headers.authorization, token)) {
      res.writeHead(401).end();
      return;
    }
    if (profile && req.headers["x-yaat-profile"] !== profile) {
      res
        .writeHead(409)
        .end(JSON.stringify({ error: "Tab extension belongs to another browser profile" }));
      return;
    }
    const status = handler.status && req.method === "GET" && req.url === "/yaat/status";
    if (!status && (req.method !== "POST" || req.url !== "/yaat/rpc")) {
      res.writeHead(404).end();
      return;
    }
    res.setHeader("content-type", "application/json");
    res.setHeader("cache-control", "no-store");
    void (async () => {
      try {
        if (status) {
          res.end(JSON.stringify(await handler.status()));
          return;
        }
        const { op, params = {} } = await body(req);
        const data = await handler.rpc(op, params, () => res.destroyed);
        res.end(JSON.stringify({ data }));
      } catch (err) {
        res.writeHead(400).end(JSON.stringify({ error: err.message }));
      }
    })();
  });
}

function privateDirectory(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || (!windows && stat.uid !== process.getuid()))
    throw new Error("Expected private directory");
  if (!windows) fs.chmodSync(dir, 0o700);
}

async function nativeHost(profile) {
  if (windows) throw new Error("Native tab management requires macOS or Linux");
  if (!/^[0-9a-f]{64}$/.test(profile)) throw new Error("--native-host requires a profile ID");
  privateDirectory(stateDir);
  if (fs.existsSync(localSocket)) {
    const check = spawnSync(process.execPath, ["--input-type=module", "-", localSocket], {
      input: socketProbe,
      timeout: 3000,
    });
    if (check.status !== 0) throw new Error("Native socket unavailable");
  }
  const pending = new Map();
  let buffer = Buffer.alloc(0);
  const server = serve(
    {
      async rpc(op, params) {
        if (!tabOps.includes(op) || pending.size >= 16)
          throw new Error("Unsupported or busy tab operation");
        const id = randomUUID();
        const request = Promise.withResolvers();
        pending.set(id, request);
        const timer = setTimeout(() => request.reject(new Error("Extension timed out")), 15000);
        try {
          const data = Buffer.from(JSON.stringify({ id, op, params }));
          const header = Buffer.alloc(4);
          header.writeUInt32LE(data.length);
          process.stdout.write(Buffer.concat([header, data]));
          return await request.promise;
        } finally {
          clearTimeout(timer);
          pending.delete(id);
        }
      },
    },
    undefined,
    profile,
  );
  process.umask(0o077);
  server.listen(localSocket);
  await once(server, "listening");
  fs.chmodSync(localSocket, 0o600);
  const owned = fs.lstatSync(localSocket, { bigint: true });
  // net.Server.close unlinks by name even if another process replaced the socket.
  process.on("exit", () => {
    const current = fs.lstatSync(localSocket, { throwIfNoEntry: false, bigint: true });
    if (current?.dev === owned.dev && current.ino === owned.ino) fs.unlinkSync(localSocket);
  });
  for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => process.exit(0));
  process.stdin.on("end", () => process.exit(0));
  process.stdin.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 4) {
      const length = buffer.readUInt32LE();
      if (length > 16 * 1024 * 1024) process.exit(1);
      if (buffer.length < length + 4) return;
      const { id, data, error } = JSON.parse(buffer.subarray(4, length + 4).toString());
      buffer = buffer.subarray(length + 4);
      const request = pending.get(id);
      if (error) request?.reject(new Error(error));
      else request?.resolve(data);
    }
  });
}

async function tabsRpc(socketPath, profile, op, params) {
  if (windows) throw new Error("Native tab management requires macOS or Linux");
  if (op === "tabs.open") webUrl(params.url);
  const req = http.request({
    socketPath,
    headers: { "x-yaat-profile": profile },
    method: "POST",
    path: "/yaat/rpc",
    agent: false,
    signal: AbortSignal.timeout(op === "tabs.ping" ? 1000 : 17000),
  });
  req.end(JSON.stringify({ op, params }));
  const [reply] = await once(req, "response");
  let text = "";
  reply.setEncoding("utf8");
  for await (const chunk of reply) text += chunk;
  const { data, error } = JSON.parse(text);
  if (error) throw new Error(error);
  if (op === "tabs.ping")
    return { version: data.version, reloadRequired: data.version !== EXTENSION_VERSION };
  return data;
}

export function createBridgeServer({ userDataDir, browser, token = "", socketPath = localSocket }) {
  const cdp = backgroundBrowser(userDataDir);
  const profile = profileId(userDataDir);
  const server = serve(
    {
      async status() {
        let tabs;
        try {
          const { version, reloadRequired } = await tabsRpc(socketPath, profile, "tabs.ping", {});
          tabs = {
            state: reloadRequired ? "reload_required" : "connected",
            extensionVersion: version,
            expectedVersion: EXTENSION_VERSION,
          };
        } catch {
          tabs = {
            state: process.platform === "win32" ? "unavailable" : "waiting_for_extension",
            expectedVersion: EXTENSION_VERSION,
          };
        }
        return { state: cdp.state(), browser, tabs };
      },
      rpc(op, params, disconnected) {
        return tabOps.includes(op)
          ? tabsRpc(socketPath, profile, op, params)
          : cdp.rpc(op, params, disconnected);
      },
    },
    token,
  );
  server.once("listening", () => cdp.start());
  return {
    server,
    async listen(port = 0) {
      server.listen(port, "127.0.0.1");
      await once(server, "listening");
      return server.address().port;
    },
    async close() {
      server.close();
      server.closeAllConnections();
      await cdp.close();
    },
  };
}

const configFile = path.join(installDir, "config.json");
const installedScript = path.join(installDir, "browser-bridge.mjs");
const start = path.join(installDir, "start.sh");
const nativeLauncher = path.join(installDir, "native-host-launcher.sh");

function manifestPath(userDataDir) {
  return path.join(userDataDir, "NativeMessagingHosts", HOST_NAME + ".json");
}

function write(file, value, mode = 0o600) {
  const temp = file + "." + randomUUID();
  fs.writeFileSync(
    temp,
    typeof value === "string" ? value : JSON.stringify(value, null, 2) + "\n",
    { flag: "wx", mode },
  );
  fs.renameSync(temp, file);
}

function quote(value) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

const resolveNode =
  'NODE_BIN="$(command -v node || { test -x /opt/homebrew/bin/node && echo /opt/homebrew/bin/node; } || { test -x /usr/local/bin/node && echo /usr/local/bin/node; } || echo node)"';

function isOurLauncher(link) {
  return (
    link &&
    fs.lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink() &&
    fs.readlinkSync(link) === start
  );
}

function unlinkLauncher(link) {
  if (isOurLauncher(link)) fs.unlinkSync(link);
}

function installLauncher() {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    try {
      const stat = fs.statSync(dir);
      if (!stat.isDirectory() || stat.uid !== process.getuid()) continue;
      fs.accessSync(dir, fs.constants.W_OK);
      const link = path.join(dir, app);
      if (isOurLauncher(link)) return link;
      fs.symlinkSync(start, link);
      return link;
    } catch {
      continue;
    }
  }
}

function install(opts) {
  privateDirectory(installDir);
  const { sshHost, remoteSocket, remotePort, sshArgs, userDataDir, browser, port } = opts;
  const config = { sshHost, remoteSocket, remotePort, sshArgs, userDataDir, browser, port };
  write(installedScript, fs.readFileSync(import.meta.filename, "utf8"), 0o700);
  if (windows) {
    write(configFile, config);
    console.log(`Start: node "${installedScript}" --installed
${enableDebugging(browser)} Optional tab management requires macOS or Linux.`);
    return;
  }
  const extension = path.join(installDir, "extension");
  privateDirectory(extension);
  const manifest = manifestPath(userDataDir);
  fs.mkdirSync(path.dirname(manifest), { recursive: true });
  write(path.join(extension, "manifest.json"), {
    name: "YAAT Tab Bridge",
    manifest_version: 3,
    version: EXTENSION_VERSION,
    key: PUBLIC_KEY,
    permissions: ["tabs", "tabGroups", "nativeMessaging"],
    background: { service_worker: "background.js" },
  });
  write(
    path.join(extension, "background.js"),
    `${webUrl}\n(${background})(${JSON.stringify(HOST_NAME)});\n`,
  );
  const launcher = (args) => `#!/bin/sh
${resolveNode}
if ! command -v "$NODE_BIN" >/dev/null 2>&1; then NODE_BIN=${quote(process.execPath)}; fi
exec "$NODE_BIN" ${quote(installedScript)} ${args}
`;
  write(nativeLauncher, launcher("--native-host " + profileId(userDataDir)), 0o700);
  write(start, launcher('--installed "$@"'), 0o700);
  write(manifest, {
    name: HOST_NAME,
    description: "YAAT Tab Bridge",
    path: nativeLauncher,
    type: "stdio",
    allowed_origins: [`chrome-extension://${extensionId}/`],
  });
  const link = installLauncher();
  const previous = fs.existsSync(configFile)
    ? JSON.parse(fs.readFileSync(configFile, "utf8"))
    : null;
  write(configFile, { ...config, link });
  if (previous) {
    if (previous.link !== link) unlinkLauncher(previous.link);
    if (previous.userDataDir !== userDataDir) removeManifest(previous.userDataDir);
  }
  console.log(`Start: ${link ? app : quote(start)}
${enableDebugging(browser)} Approve the browser prompt.
Optional tabs: ${browser ? `${browser}://extensions` : "chrome://extensions or edge://extensions"} → Developer mode → Load unpacked (${extension}) or Reload.`);
}

function uninstall() {
  if (!fs.existsSync(configFile)) return;
  const { userDataDir, link } = JSON.parse(fs.readFileSync(configFile, "utf8"));
  unlinkLauncher(link);
  if (!windows) removeManifest(userDataDir);
  fs.rmSync(installDir, { recursive: true });
}

function removeManifest(userDataDir) {
  const manifest = manifestPath(userDataDir);
  if (
    fs.existsSync(manifest) &&
    JSON.parse(fs.readFileSync(manifest, "utf8")).path === nativeLauncher
  )
    fs.unlinkSync(manifest);
}

export function shellQuoteRemotePath(remotePath) {
  if (
    typeof remotePath !== "string" ||
    !(remotePath.startsWith("/") || remotePath.startsWith("~/")) ||
    /\p{Cc}/u.test(remotePath)
  )
    throw new Error("Expected an absolute or ~/ remote socket path without control characters");
  return remotePath.startsWith("~/") ? '"$HOME/"' + quote(remotePath.slice(2)) : quote(remotePath);
}

// Run on the YAAT machine via SSH stdin. A refused connection to the same
// owned inode is the only evidence that permits unlinking a stale forward.
export const socketProbe = `
import { lstatSync, unlinkSync } from "node:fs";
import { createConnection } from "node:net";
const file = process.argv[2];
const old = lstatSync(file, { bigint: true });
if (!old.isSocket() || old.uid !== BigInt(process.getuid())) process.exit(1);
const probe = createConnection(file);
probe.setTimeout(1500, () => process.exit(1));
probe.once("connect", () => process.exit(1));
probe.once("error", (error) => {
  if (error.code !== "ECONNREFUSED") process.exit(1);
  const current = lstatSync(file, { bigint: true });
  if (current.dev !== old.dev || current.ino !== old.ino) process.exit(1);
  unlinkSync(file);
});
`;

function sshCommand(args, input = "", signal) {
  return new Promise((resolve, reject) => {
    const child = execFile("ssh", args, { timeout: 15000, signal }, (err, stdout) =>
      err ? reject(new Error("Remote SSH command failed")) : resolve(stdout),
    );
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

async function remoteCleanSocket(sshHost, sshArgs, remoteSocket, signal) {
  const quoted = shellQuoteRemotePath(remoteSocket);
  const cmd = `umask 077 && mkdir -p "$(dirname ${quoted})" && if test -S ${quoted}; then ${resolveNode}; "$NODE_BIN" --input-type=module - ${quoted}; else test ! -e ${quoted}; fi`;
  await sshCommand([...sshArgs, sshHost, cmd], socketProbe, signal);
}

async function resolveRemoteSocketPath(sshHost, sshArgs, remoteSocket, signal) {
  const home = await sshCommand([...sshArgs, sshHost, 'printf "%s" "$HOME"'], "", signal);
  if (!home.startsWith("/")) {
    throw new Error(
      `Could not resolve remote $HOME on ${sshHost}; pass an absolute --remote-socket path instead.`,
    );
  }
  // Preserve path components: normalizing .. can change a path through symlinks.
  return `${home}/${remoteSocket.slice(2)}`;
}

function parsePort(raw, flag, min = 1) {
  if (!/^\d+$/.test(raw)) throw new Error(`Invalid port for ${flag}: ${raw}`);
  const port = Number.parseInt(raw, 10);
  if (port < min || port > 65535) throw new Error(`Port out of range for ${flag}: ${raw}`);
  return port;
}

function parseArgs(argv) {
  const opts = { sshArgs: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const value = argv[++i];
      if (!value || (arg !== "--ssh-arg" && value.startsWith("-"))) {
        throw new Error(`Missing value for ${arg}`);
      }
      return value;
    };
    switch (arg) {
      case "--install":
        opts.install = true;
        break;
      case "--no-start":
        opts.noStart = true;
        break;
      case "--installed":
        opts.installed = true;
        break;
      case "-h":
      case "--help":
        opts.help = true;
        break;
      case "--port":
        opts.port = parsePort(next(), "--port", 0);
        break;
      case "--browser":
        opts.browser = next();
        if (!Object.hasOwn(browserNames, opts.browser)) {
          throw new Error(`Unknown browser: ${opts.browser}. Choose chrome or edge.`);
        }
        break;
      case "--channel":
        opts.channel = next();
        if (!channels.includes(opts.channel))
          throw new Error(`Unknown channel: ${opts.channel}. Choose ${channels.join(" | ")}.`);
        break;
      case "--user-data-dir":
        opts.userDataDir = next();
        break;
      case "--ssh":
        opts.sshHost = next();
        break;
      case "--remote-socket":
        opts.remoteSocket = next();
        break;
      case "--remote-port":
        opts.remotePort = parsePort(next(), "--remote-port", 1);
        break;
      case "--ssh-arg":
        opts.sshArgs.push(next());
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function printHelp() {
  console.log(`Usage: node browser-bridge.mjs [options]

Expose local Google Chrome or Microsoft Edge to a remote YAAT host.
${enableDebugging()}

Options:
  --install [--no-start]   Install the foreground launcher and optional tab extension
  --uninstall              Remove the local installation
  --ssh <host>             Maintain an auto-reconnecting ssh -R tunnel to <host>
  --remote-socket <path>   Remote Unix socket path for ssh -R (recommended on multi-user Linux)
  --remote-port <port>     Remote loopback TCP port for ssh -R (set YAAT_BROWSER_TOKEN)
  --port <port>            Local bridge port on 127.0.0.1 (default: 0 with --ssh, 19222 standalone)
  --browser <chrome|edge>  Select a browser (otherwise auto-detect a single active browser)
  --channel <name>         stable | beta | dev | canary (stable with --browser; otherwise filter auto-detection)
  --user-data-dir <dir>    Use this directory instead of the default or saved directory
  --installed              Use saved settings; explicit --browser or --user-data-dir overrides the saved target
  --ssh-arg <arg>          Extra argument passed to ssh (repeatable, e.g. --ssh-arg -p --ssh-arg 2222)
  -h, --help               Show this help

Examples:
  node browser-bridge.mjs --install --ssh devbox --remote-socket '~/.cache/yaat/cdp.sock'
  node browser-bridge.mjs --install --ssh devbox --remote-port 19222
  node browser-bridge.mjs --port 19222
`);
}

async function runCli() {
  if (process.argv[2] === "--native-host") return nativeHost(process.argv[3]);
  if (
    process.argv[2] === "--uninstall" ||
    (process.argv[2] === "--installed" && process.argv[3] === "--uninstall")
  )
    return uninstall();
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }
  const installed = args.installed ? JSON.parse(fs.readFileSync(configFile, "utf8")) : {};
  const opts = { ...installed, ...args, sshArgs: [...(installed.sshArgs ?? []), ...args.sshArgs] };
  if (opts.remoteSocket && opts.remotePort) {
    throw new Error("--remote-socket and --remote-port are mutually exclusive");
  }
  if ((opts.remoteSocket || opts.remotePort) && !opts.sshHost) {
    throw new Error("--remote-socket / --remote-port require --ssh <host>");
  }
  if (opts.sshHost && !opts.remoteSocket && !opts.remotePort) {
    throw new Error("--ssh requires either --remote-socket <path> or --remote-port <port>");
  }
  if (opts.remoteSocket) shellQuoteRemotePath(opts.remoteSocket);
  if (opts.sshHost?.startsWith("-")) throw new Error("Invalid SSH host");
  const target = await resolveBrowserTarget(args, installed);
  const { userDataDir, browser } = target;
  if (opts.install) {
    install({ ...opts, userDataDir, browser });
    if (opts.noStart) return;
  }
  const token = opts.remoteSocket ? "" : (process.env.YAAT_BROWSER_TOKEN ?? "");
  delete process.env.YAAT_BROWSER_TOKEN;
  if (!opts.remoteSocket && !/^[!-~]+$/.test(token)) {
    throw new Error("Set YAAT_BROWSER_TOKEN for TCP forwarding");
  }

  if (!target.port) {
    const port = await activeDevToolsPort(userDataDir);
    console.log(`[browser-bridge] ${targetLabel({ ...target, port })}`);
    if (!port)
      console.warn(`[browser-bridge] No active DevTools endpoint. ${enableDebugging(browser)}`);
  }
  const localPort = opts.port ?? (opts.sshHost ? 0 : 19222);
  const bridge = createBridgeServer({ userDataDir, browser, token });
  let destination;
  if (opts.remoteSocket && process.platform !== "win32") {
    privateDirectory(stateDir);
    destination = path.join(stateDir, randomUUID().slice(0, 8) + ".sock");
    bridge.server.listen(destination);
    await once(bridge.server, "listening");
    fs.chmodSync(destination, 0o600);
  } else {
    destination = "127.0.0.1:" + (await bridge.listen(localPort));
  }
  console.log(`[browser-bridge] Listening on ${destination}`);
  console.log("[browser-bridge] Running in foreground. Press Ctrl-C to stop.");

  const preparation = new AbortController();
  let resolvedRemoteSocket = opts.remoteSocket;
  let sshChild = null;
  let stopping = false;
  let reconnectTimer = null;

  const stopChild = (child) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        resolve();
      };
      child.once("close", done);
      child.once("error", done);
      child.kill("SIGTERM");
      const killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill("SIGKILL");
          } catch {}
        }
        done();
      }, 1_500);
      killTimer.unref?.();
    });
  };

  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    preparation.abort();
    if (reconnectTimer) clearTimeout(reconnectTimer);
    await Promise.allSettled([stopChild(sshChild), bridge.close()]);
    if (resolvedRemoteSocket) {
      try {
        await remoteCleanSocket(
          opts.sshHost,
          opts.sshArgs,
          resolvedRemoteSocket,
          AbortSignal.timeout(3500),
        );
      } catch {
        console.warn("Remote socket cleanup unavailable");
      }
    }
    console.log("[browser-bridge] Stopped.");
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());

  if (!opts.sshHost) return;

  let delayMs = 1_000;

  const connect = async () => {
    if (stopping) return;
    let forwardSpec;
    if (resolvedRemoteSocket) {
      try {
        if (resolvedRemoteSocket.startsWith("~/")) {
          resolvedRemoteSocket = await resolveRemoteSocketPath(
            opts.sshHost,
            opts.sshArgs,
            resolvedRemoteSocket,
            preparation.signal,
          );
        }
        await remoteCleanSocket(
          opts.sshHost,
          opts.sshArgs,
          resolvedRemoteSocket,
          preparation.signal,
        );
        if (stopping) return;
      } catch (err) {
        if (stopping) return;
        console.error(
          `[browser-bridge] Pre-connect failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        reconnectTimer = setTimeout(connect, delayMs);
        delayMs = Math.min(delayMs * 2, 30_000);
        return;
      }
      // ssh -R parses colon-separated fields even when exec passes one argument.
      const escape = (file) => file.replace(/[\\:]/g, "\\$&");
      forwardSpec = `${escape(resolvedRemoteSocket)}:${windows ? destination : escape(destination)}`;
    } else {
      forwardSpec = `127.0.0.1:${opts.remotePort}:${destination}`;
    }

    const startedAt = Date.now();
    console.log(`[browser-bridge] Opening SSH tunnel -R ${forwardSpec} -> ${opts.sshHost}`);
    const child = spawn(
      "ssh",
      [
        "-N",
        "-o",
        "ExitOnForwardFailure=yes",
        "-o",
        "ServerAliveInterval=15",
        "-o",
        "ServerAliveCountMax=3",
        "-R",
        forwardSpec,
        ...opts.sshArgs,
        opts.sshHost,
      ],
      { stdio: [process.stdin.isTTY ? "inherit" : "ignore", "inherit", "inherit"] },
    );
    sshChild = child;
    child.on("error", () => console.error("[browser-bridge] Failed to start ssh"));
    child.on("close", (code, signal) => {
      if (sshChild === child) sshChild = null;
      if (stopping) return;
      if (Date.now() - startedAt >= 15_000) delayMs = 1_000;
      console.warn(
        `[browser-bridge] SSH tunnel closed (${code ?? signal}); reconnecting in ${Math.round(delayMs / 1000)}s...`,
      );
      reconnectTimer = setTimeout(connect, delayMs);
      delayMs = Math.min(delayMs * 2, 30_000);
    });
  };

  connect();
}

if (import.meta.main) {
  runCli().catch((err) => {
    console.error(`[browser-bridge] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
