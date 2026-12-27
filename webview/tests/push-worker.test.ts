// @vitest-environment node
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";

it("uses the displayed workspace rather than the initial navigation to suppress push", async () => {
  const scope = "https://example.org/panel/";
  const shown: string[] = [];
  const client = {
    url: scope + "?ws=initial",
    displayed: "w/2",
    focused: true,
    visibilityState: "visible",
    postMessage(_: unknown, [port]: MessagePort[]) {
      port.postMessage(this.displayed);
    },
  };
  let push!: (event: unknown) => void;
  runInNewContext(readFileSync(new URL("../public/sw.js", import.meta.url), "utf8"), {
    URL,
    MessageChannel,
    setTimeout,
    clearTimeout,
    self: {
      clients: { matchAll: () => [client] },
      registration: { scope, showNotification: (title: string) => shown.push(title) },
      addEventListener(name: string, listener: typeof push) {
        if (name === "push") push = listener;
      },
    },
  });
  function deliver() {
    let work!: Promise<void>;
    push({
      data: {
        json: () => ({ wsId: "w/2", title: "Demo / Lead", body: "完成了。", trigger: "reply" }),
      },
      waitUntil: (pending: Promise<void>) => {
        work = pending;
      },
    });
    return work;
  }
  await deliver();
  expect(shown).toEqual([]);
  client.url = scope + "?ws=w%2F2";
  client.displayed = "another";
  await deliver();
  expect(shown).toEqual(["Demo / Lead"]);
});
