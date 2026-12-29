#!/usr/bin/env node
import http from "node:http";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";

async function request(op, params) {
  const base = process.env.YAAT_BROWSER_BRIDGE_URL;
  if (!base)
    throw new Error(
      process.env.YAAT_BROWSER_BRIDGE_ERROR || "YAAT browser bridge is not configured",
    );
  const status = op === "status";
  const req = http.request(new URL(status ? "/yaat/status" : "/yaat/rpc", base), {
    method: status ? "GET" : "POST",
    headers: { "content-type": "application/json" },
    signal: AbortSignal.timeout(365000),
  });
  req.end(status ? undefined : JSON.stringify({ op, params }));
  const [res] = await once(req, "response");
  let body = "";
  res.setEncoding("utf8");
  for await (const chunk of res) body += chunk;
  const result = JSON.parse(body);
  if (result.error || res.statusCode !== 200)
    throw new Error(result.error || "Browser request failed");
  return status ? result : result.data;
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      "wait-selector": { type: "string" },
      timeout: { type: "string" },
      times: { type: "string" },
      delay: { type: "string" },
      "max-chars": { type: "string" },
      selector: { type: "string" },
      "max-elements": { type: "string" },
      out: { type: "string" },
      "full-page": { type: "boolean" },
      links: { type: "boolean" },
      "older-than-days": { type: "string" },
    },
  });
  const num = (key) => {
    if (values[key] === undefined) return;
    const value = Number(values[key]);
    if (!Number.isFinite(value)) throw new Error("Invalid --" + key);
    return value;
  };
  const [command, targetId, arg, value] = positionals;
  const timeoutMs = num("timeout");
  switch (command) {
    case "status":
      return request("status");
    case "targets":
      return request("bg.targets");
    case "open": {
      const opened = await request("bg.open", { url: targetId });
      if (values["wait-selector"] !== undefined) {
        try {
          const result = await request("bg.wait", {
            targetId: opened.targetId,
            selector: values["wait-selector"],
            timeoutMs,
          });
          if (!result.found) throw new Error("Selector timed out");
        } catch (err) {
          await request("bg.close", opened).catch(() =>
            console.error("Could not close", opened.targetId),
          );
          throw err;
        }
      }
      return opened;
    }
    case "navigate":
      return request("bg.navigate", { targetId, url: arg });
    case "wait":
      return request("bg.wait", { targetId, selector: arg, timeoutMs });
    case "scroll":
      return request("bg.scroll", { targetId, times: num("times"), delay: num("delay") });
    case "text":
      return request("bg.text", { targetId, maxChars: num("max-chars"), links: values.links });
    case "eval":
      return request("bg.eval", { targetId, expression: arg });
    case "snapshot":
      return request("bg.snapshot", {
        targetId,
        selector: values.selector,
        maxElements: num("max-elements"),
      });
    case "click":
      return request("bg.click", { targetId, selector: arg, timeoutMs });
    case "fill":
    case "type":
    case "select":
      return request("bg." + command, { targetId, selector: arg, value, timeoutMs });
    case "press":
      return request("bg.press", { targetId, key: arg, selector: value, timeoutMs });
    case "screenshot": {
      const result = await request("bg.screenshot", { targetId, fullPage: values["full-page"] });
      const path = values.out;
      if (path === undefined) return result;
      const png = Buffer.from(result.base64, "base64");
      await writeFile(path, png, { flag: "wx", mode: 0o600 });
      return { path, bytes: png.length, format: "png" };
    }
    case "activate":
    case "close":
      return request("bg." + command, { targetId });
    case "tabs": {
      if (targetId === "close")
        return request("tabs.close", {
          tabIds: positionals.slice(2).map(Number),
          olderThanDays: num("older-than-days"),
        });
      if (targetId === "open") return request("tabs.open", { url: arg });
      if (["list", "groups", "ping"].includes(targetId)) return request("tabs." + targetId);
    }
  }
  throw new Error(
    "Expected status, targets, open, navigate, wait, scroll, text, eval, snapshot, click, fill, type, press, select, screenshot, activate, close or tabs list|groups|open|close",
  );
}

main().then(
  (data) => console.log(JSON.stringify(data, null, 2)),
  (err) => {
    console.error(err.message);
    process.exitCode = 1;
  },
);
