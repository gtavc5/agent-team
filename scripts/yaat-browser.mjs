#!/usr/bin/env node
import http from "node:http";
import { once } from "node:events";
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
  const [command, targetId, arg] = positionals;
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
    case "close":
      return request("bg.close", { targetId });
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
    "Expected status, targets, open, navigate, wait, scroll, text, eval, close or tabs list|groups|open|close",
  );
}

main().then(
  (data) => console.log(JSON.stringify(data, null, 2)),
  (err) => {
    console.error(err.message);
    process.exitCode = 1;
  },
);
