import { readFileSync, readdirSync } from "node:fs";
import { isIP } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Visitor } from "rolldown/utils";
import { parseSource } from "../../../scripts/dev/source-syntax.ts";
import { steerReceipt, validateTurn } from "./pi-capture-contract";
import { piFrames } from "./pi-wire";
import { sanitizer } from "../../../scripts/dev/capture-pi";
import { describe, expect, it } from "vitest";

const PI_DIR = fileURLToPath(new URL("./pi/", import.meta.url));
const CODEX_DIR = fileURLToPath(new URL("./codex/", import.meta.url));
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const allowedNames = new Set([
  "child.jsonl",
  "example.txt",
  "pixel.png",
  "fixture.ts",
  "pi-captures.ts",
  // Reserved JSON widget kind identifiers, not hostnames.
  "pi-subagents.async-status-snapshot",
  "pi-subagents.inspect-reply",
]);

function privateHost(host: string): boolean {
  const name = host.toLowerCase().replace(/\.$/, "");
  return (
    !/(?:^|\.)(?:localhost|test|example|invalid)$/.test(name) &&
    !/(?:^|\.)example\.(?:com|net|org)$/.test(name)
  );
}

function publicIPv4(ip: string): boolean {
  if (isIP(ip) !== 4) return false;
  const [a, b, c] = ip.split(".").map(Number);
  return !(
    a === 10 ||
    a === 127 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && c === 2) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113)
  );
}

function sourceStrings(text: string): string[] {
  const strings: string[] = [];
  new Visitor({
    Literal({ value }) {
      if (typeof value === "string") strings.push(value);
    },
    TemplateElement({ value }) {
      strings.push(value.cooked ?? value.raw);
    },
  }).visit(parseSource("fixture.ts", text).program);
  return strings;
}

function audit(text: string, source = false): string[] {
  const violations = new Set<string>();
  if (/\/Users\/|\/home\/|[a-z]:\\+Users\\+/i.test(text)) violations.add("host path");
  // These public fixture IDs contain the secret scanner's sk- prefix.
  const credentials = text.replace(/\btask-[12]\b(?![\w.-])/g, " ");
  if (/sk-|ghp_|AIza|ya29\.|Bearer [A-Za-z0-9._-]{20,}|BEGIN [^\r\n]*PRIVATE KEY/.test(credentials))
    violations.add("credential");
  if (/data:image\/|["']?\bdata\\?["']?\s*:\s*\\?["'][A-Za-z0-9+/_-]{101,}/i.test(text))
    violations.add("image payload");
  for (const [email] of text.matchAll(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g))
    if (privateHost(email.split("@")[1])) violations.add("private email");
  for (const [address] of text.matchAll(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g))
    if (publicIPv4(address)) violations.add("non-test IPv4");
  for (const [address] of text.matchAll(/(?<![\w:])[\da-f]*(?::[\da-f]*){2,}(?![\w:])/gi)) {
    if (isIP(address) === 6 && !/^(?:2001:db8:|::1$|f[cd])/i.test(address))
      violations.add("non-test IPv6");
  }
  // URL hosts include single-label private hosts. For standalone names, match
  // DNS suffixes typical of private or public hosts rather than TS member access.
  for (const [, host] of text.matchAll(/\b(?:https?|wss?|ssh):\/\/(?:[^\s/@]+@)?([\w.-]+)/gi))
    if (!isIP(host) && privateHost(host)) violations.add("private domain");
  for (const [name] of text.matchAll(
    /\b(?:[a-z\d](?:[a-z\d-]*[a-z\d])?\.)+(?:com|org|net|io|dev|ai|app|edu|gov|co|uk|cn|me|local|lan|internal|corp|intranet|home|arpa)\b/gi,
  ))
    if (privateHost(name)) violations.add("private domain");
  // In fixture sources, distinguish string data from TypeScript property access.
  // Tapes and snapshots contain only data, so all DNS-shaped names are audited.
  for (const payload of source ? sourceStrings(text) : [text]) {
    for (const [name] of payload.matchAll(
      /\b(?:[a-z\d](?:[a-z\d-]*[a-z\d])?\.)+[a-z][a-z\d-]{1,62}\b/gi,
    )) {
      if (!allowedNames.has(name.toLowerCase()) && privateHost(name))
        violations.add("private domain");
    }
  }
  return [...violations];
}

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? files(path) : [path];
  });
}

describe("Pi golden fixture privacy sentinel", () => {
  it("audits every tape, snapshot and fixture source without printing sensitive matches", () => {
    const paths = [...files(PI_DIR), join(PI_DIR, "../pi-captures.ts")];
    expect(paths.filter((file) => file.endsWith(".snap.md"))).toHaveLength(15);
    for (const path of paths) {
      expect(path).toMatch(/\.(?:jsonl|snap\.md|ts)$/);
      expect(
        audit(readFileSync(path, "utf8"), path.endsWith(".ts")),
        path.slice(PI_DIR.length),
      ).toEqual([]);
    }
  });

  it("rejects unexpected steer receipt details without printing them", () => {
    const [receipt] = piFrames("messages/steer");
    expect(steerReceipt(receipt)).toEqual(receipt);
    expect(() =>
      steerReceipt({ ...receipt, data: { disposition: "queued", details: "private" } }),
    ).toThrow("Unreviewed steer response");
  });

  it.each([
    "basic-turn",
    "antigravity-acp-turn",
    "tools-bash-edit",
    "interrupt-abort",
    "extension-ui-dialog",
    "panel-question-roundtrip",
    "image-prompt",
    "single-queue-order",
  ])("requires %s evidence before replacing its tape", (name) => {
    const frames = piFrames(name);
    validateTurn(name, frames);
    expect(() =>
      validateTurn(
        name,
        frames.filter((f) => !["agent_settled", "tool_execution_start"].includes(f.type)),
      ),
    ).toThrow();
    if (
      name === "tools-bash-edit" ||
      name === "antigravity-acp-turn" ||
      name === "panel-question-roundtrip"
    )
      expect(() =>
        validateTurn(
          name,
          frames.filter((f) => f.type !== "tool_execution_start"),
        ),
      ).toThrow(/tool calls/);
  });

  it("does not publish numeric payloads under familiar field names in tool arguments", () => {
    const args = { input: [65, 66, 67], usage: { input: 987654 }, limit: 12345 };
    expect(sanitizer()({ type: "toolCall", name: "extension", arguments: args })).toMatchObject({
      arguments: { input: [0, 0, 0], usage: { input: 0 }, limit: 0 },
    });
  });

  it.each([
    ["host path", "/Users/sentinel/work"],
    ["host path", "/home/sentinel/work"],
    ["host path", "C:\\\\Users\\\\sentinel"],
    ["credential", "sk-synthetic-sentinel"],
    ["credential", "task-1-secret"],
    ["credential", "ghp_synthetic"],
    ["credential", "AIzaSynthetic"],
    ["credential", "ya29.synthetic"],
    ["credential", "Bearer " + "x".repeat(20)],
    ["credential", "BEGIN OPENSSH PRIVATE KEY"],
    ["image payload", "data:image/png;base64," + "A".repeat(110)],
    ["image payload", JSON.stringify({ data: "A".repeat(101) })],
    ["image payload", JSON.stringify(JSON.stringify({ data: "A".repeat(101) }))],
    ["private email", "synthetic-user@sentinel.internal"],
    ["private domain", "build.sentinel.internal"],
    ["private domain", "https://sentinel/"],
    ["private domain", "private.sentinel.museum"],
    ["non-test IPv4", "11.0.0.1"],
    ["non-test IPv6", "[2600::1]"],
  ])("detects injected %s sentinel", (kind, sample) => {
    expect(audit(sample)).toContain(kind);
  });

  it("audits literals without misidentifying TypeScript property chains as host names", () => {
    expect(
      audit('const label = r.checkpoints.stats; const host = "private.sentinel.museum";', true),
    ).toEqual(["private domain"]);
    expect(audit("const label = r.checkpoints.stats;", true)).toEqual([]);
    expect(audit("const host = `private\\u002esentinel\\u002emuseum${suffix}`;", true)).toEqual([
      "private domain",
    ]);
  });

  it("allows documentation addresses, RFC1918 test hosts and reserved domains", () => {
    expect(
      audit(
        "task-1 pi:run-1/task-2 user@example.com api.synthetic.test 192.0.2.9 198.51.100.9 203.0.113.9 10.1.2.3 172.31.1.1 192.168.1.1 [2001:db8::9]",
      ),
    ).toEqual([]);
  });
});

function auditCodex(text: string): string[] {
  const violations = new Set<string>();
  if (/\/Users\/|\/home\/|[a-z]:\\+Users\\+|\/var\/folders\/|\/private\/var\//i.test(text))
    violations.add("host path");
  if (
    /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{8,}|\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{8,}|\bAIza[A-Za-z0-9_-]{8,}|\bya29\.[A-Za-z0-9._-]{8,}|Bearer [A-Za-z0-9._-]{20,}|BEGIN [^\r\n]*PRIVATE KEY/i.test(
      text,
    )
  )
    violations.add("credential");
  if (
    /data:image\/|["']?\b(?:data|result)\\?["']?\s*:\s*\\?["'][A-Za-z0-9+/=_-]{101,}|[A-Za-z0-9+/=]{200,}/i.test(
      text,
    )
  )
    violations.add("image payload");
  for (const [email] of text.matchAll(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g))
    if (privateHost(email.split("@")[1])) violations.add("private email");
  if (/\bencrypted_content\b/i.test(text)) violations.add("encrypted content");
  if (/\bworld_state\b/i.test(text)) violations.add("world state");
  if (
    /# AGENTS\.md instructions|<INSTRUCTIONS>|<environment_context>|<skills_instructions>/i.test(
      text,
    )
  )
    violations.add("host instructions");
  return [...violations];
}

it("masks host paths and account identity in the Codex panel refresh recording", () => {
  const text = readFileSync(join(CODEX_DIR, "panel-refresh.jsonl"), "utf8");
  expect(auditCodex(text)).toEqual([]);
  for (const key of ["codexHome", "accountId", "email", "installationId"]) {
    expect(new RegExp(`"${key}":(?!("<redacted>"|null))`).test(text), key).toBe(false);
  }
});

describe("Codex paired capture sentinel", () => {
  const pairedNames = readdirSync(CODEX_DIR)
    .filter((file) => file.endsWith(".rollout.jsonl"))
    .map((file) => file.slice(0, -".rollout.jsonl".length))
    .sort();

  it("checks provenance, privacy, and RPC/rollout thread UUID consistency for paired captures", () => {
    expect(pairedNames).toContain("session-lifecycle");
    for (const name of pairedNames) {
      for (const ext of [".jsonl", ".rollout.jsonl", ".snap.md", ".ts"]) {
        const text = readFileSync(join(CODEX_DIR, `${name}${ext}`), "utf8");
        expect(auditCodex(text), `${name}${ext}`).toEqual([]);
      }

      const rpcLines = readFileSync(join(CODEX_DIR, `${name}.jsonl`), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const header = rpcLines[0]?.header as {
        cli?: string;
        recordedAt?: string;
      };
      expect(header.cli).toMatch(/^codex-cli 0\.177\.3\b/);
      expect(Number.isFinite(Date.parse(header.recordedAt ?? ""))).toBe(true);

      const startReq = rpcLines.find(
        (entry) => (entry.sent as { method?: string } | undefined)?.method === "thread/start",
      )?.sent as { id?: number } | undefined;
      expect(startReq?.id).toBeDefined();
      const startRes = rpcLines.find(
        (entry) =>
          (entry.frame as { id?: number; result?: { thread?: { id?: string } } } | undefined)
            ?.id === startReq?.id &&
          Boolean((entry.frame as { result?: { thread?: { id?: string } } }).result?.thread?.id),
      )?.frame as { result?: { thread?: { id?: string } } } | undefined;
      const rpcThreadId = startRes?.result?.thread?.id;
      expect(rpcThreadId).toMatch(UUID_RE);

      const rolloutRows = readFileSync(join(CODEX_DIR, `${name}.rollout.jsonl`), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { type?: string; payload?: Record<string, unknown> });
      expect(rolloutRows[0]?.type).toBe("session_meta");
      expect(rolloutRows[0]?.payload?.id).toBe(rpcThreadId);
      expect(rolloutRows[0]?.payload?.session_id).toBe(rpcThreadId);
      expect(rolloutRows[0]?.payload?.cli_version).toBe("0.177.3");
      expect(
        (rolloutRows[0]?.payload?.base_instructions as { text?: string } | undefined)?.text,
      ).toBe("Base instructions placeholder.");
      expect(
        rolloutRows.some((row) => row.type === "world_state" || row.type === "shell_snapshots"),
      ).toBe(false);
    }
  });

  it.each([
    ["host path", "/Users/sentinel/work"],
    ["host path", "/home/sentinel/work"],
    ["host path", "/var/folders/xx/yy/T/cap"],
    ["host path", "/private/var/folders/xx/yy/T/cap"],
    ["credential", "sk-proj-synthetic1234"],
    ["credential", "Bearer " + "x".repeat(20)],
    ["image payload", "data:image/png;base64," + "A".repeat(110)],
    ["image payload", "A".repeat(200)],
    ["private email", "synthetic-user@sentinel.internal"],
    ["encrypted content", '{"encrypted_content":"abc"}'],
    ["world state", '{"type":"world_state"}'],
    ["host instructions", "# AGENTS.md instructions\nconfidential client note"],
  ])("detects injected Codex %s sentinel", (kind, sample) => {
    expect(auditCodex(sample)).toContain(kind);
  });
});
