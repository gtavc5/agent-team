import { createServer } from "node:http";
import { expect, it, onTestFinished, vi } from "vitest";
import { MemoryExtractor } from "../../src/memory/extract";
import { MemoryStore } from "../../src/memory/store";
import { closeLoopback, listenOnLoopback } from "./helpers/http-test-scenarios";
import { testDirectory } from "./helpers/temp-directory";

it("distinguishes online extraction failure from skip and keeps the target and authored words", async () => {
  const store = new MemoryStore(testDirectory("extract-decisions-"));
  onTestFinished(() => store.close());
  const requests: unknown[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      requests.push({ ...JSON.parse(body), auth: req.headers.authorization });
      if (requests.length === 1) return res.writeHead(401).end("private-key");
      if (requests.length === 2) return res.end("private-body");
      const content = ["not a classification", " SKIP ", " Fact ", "BEHAVIOR"][requests.length - 3];
      res.end(JSON.stringify({ choices: [{ message: { content } }] }));
    });
  });
  const baseUrl = `http://127.0.0.1:${await listenOnLoopback(server)}/v1`;
  onTestFinished(() => closeLoopback(server));
  vi.stubEnv("YAAT_MEMORY_EXTRACT_BASE_URL", baseUrl);
  vi.stubEnv("YAAT_MEMORY_EXTRACT_MODEL", "env");
  vi.stubEnv("YAAT_MEMORY_EXTRACT_API_KEY", "env-key");
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  let online = false;
  const changed = vi.fn();
  const extractor = new MemoryExtractor(store, changed, () => ({
    mode: online ? "openai-compatible" : "offline",
    baseUrl,
    model: "saved",
    apiKey: null,
  }));
  onTestFinished(() => extractor.close());
  const submit = (messageId: string, text = "I prefer metrics.") =>
    extractor.capture({
      workspaceId: "w",
      messageId,
      text,
      timestamp: Date.now(),
      timeZone: "UTC",
    });
  const cursor = () => store.getWatermark("extract:w");
  submit("offline");
  online = true;
  submit("failed");
  online = false;
  await vi.waitFor(() => expect(extractor.lastError).toContain("401"));
  expect(extractor.lastError).not.toContain("private-key");
  expect(extractor.lastErrorAt).toBeGreaterThan(0);
  expect(cursor()).toBe("offline");
  expect(requests).toMatchObject([{ model: "saved", auth: undefined }]);
  online = true;
  for (const count of [2, 3]) {
    submit("failed");
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(count));
    expect(extractor.lastError).toBeTruthy();
    expect(extractor.lastError).not.toContain("private-body");
    expect(cursor()).toBe("offline");
  }
  submit("skip");
  await vi.waitFor(() => expect(cursor()).toBe("skip"));
  expect(extractor.lastError).toBeNull();
  expect(extractor.lastErrorAt).toBeNull();
  expect(store.listCards().total).toBe(0);
  submit("wrapped", "[Quoted from A]: private");
  submit("fact", "I live in Madrid.");
  submit("preference");
  await vi.waitFor(() => expect(cursor()).toBe("preference"));
  expect(requests).toHaveLength(6);
  expect(store.listCards().cards).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ track: "fact", content: "I live in Madrid." }),
      expect.objectContaining({ track: "behavior", content: "I prefer metrics." }),
    ]),
  );
});
