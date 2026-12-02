import { createHmac, timingSafeEqual } from "node:crypto";
import type { PromptEnvelope } from "./types";
import { parseJson } from "./pi-values";

export const PI_PANEL_CONTEXT_TYPE = "yaat-panel-context";
const pairedMarker = "[yaat-paired-prompt]";
type PairedPrompt = { userText: string; panelContext: string; reportId: string };
const sign = (token: string, payload: string) =>
  createHmac("sha256", token).update(payload).digest();
const valid = (token: string, payload: string, mac: string) =>
  timingSafeEqual(sign(token, payload), Buffer.from(mac, "hex"));

// Pi RPC only accepts one text prompt. Unwrap the carrier before Pi creates messages.
export function encodePiPairedPrompt(prompt: PairedPrompt, token: string): string {
  const payload = JSON.stringify(prompt);
  return `${pairedMarker}${sign(token, payload).toString("hex")}${payload}`;
}

export function decodePiPairedPrompt(text: string, token: string): PairedPrompt | undefined {
  const header = /^\[yaat-paired-prompt\]([a-f0-9]{64})/.exec(text);
  if (!header) return;
  const payload = text.slice(header[0].length);
  if (!valid(token, payload, header[1])) return;
  const prompt = parseJson<PairedPrompt>(payload);
  if (
    typeof prompt?.userText === "string" &&
    typeof prompt.panelContext === "string" &&
    typeof prompt.reportId === "string"
  )
    return prompt;
}

type RecoveryInput = NonNullable<PromptEnvelope["recovery"]> & { inputId: string };
export interface PiContextMessage {
  role: string;
  content?: unknown;
  stopReason?: string;
  usage?: { output?: number };
  yaatRecovery?: RecoveryInput;
}

const marker = "[YAAT recovery v1 ";
const signedBody = (encoded: string, text: string) => `${marker}${encoded}]\n${text}`;

export function encodePrompt(envelope: PromptEnvelope, token: string) {
  const userText = signPiRecoveryPrompt(envelope, token);
  const { panelContext, reportId } = envelope;
  if (panelContext === undefined) return userText;
  if (!reportId) throw new Error("Paired prompt requires a report ID");
  return encodePiPairedPrompt({ userText, panelContext, reportId }, token);
}
export function signPiRecoveryPrompt(envelope: PromptEnvelope, token: string): string {
  if (!envelope.recovery) return envelope.text;
  const { recovery, inputId, text } = envelope;
  const meta = { ...recovery, inputId, textLength: text.length };
  const encoded = Buffer.from(JSON.stringify(meta)).toString("base64url");
  const mac = sign(token, signedBody(encoded, text)).toString("hex");
  return `${marker}${encoded}.${mac}]\n${text}`;
}

// Pi applies the replacement to agent state before persisting the user message. Only
// authenticated RPC input becomes metadata; neither the marker nor the MAC is stored.
export function authenticatePiRecoveryMessage(
  message: PiContextMessage,
  token: string,
): PiContextMessage | undefined {
  if (message.role !== "user" || !Array.isArray(message.content)) return;
  const first = message.content[0] as { type?: string; text?: unknown } | undefined;
  if (first?.type !== "text" || typeof first.text !== "string") return;
  const header = /^\[YAAT recovery v1 ([\w-]+)\.([a-f0-9]{64})\]\n/.exec(first.text);
  if (!header) return;
  const [, encoded, mac] = header;
  const text = first.text.slice(header[0].length);
  type Metadata = RecoveryInput & { textLength: number };
  const payload = parseJson<Metadata>(Buffer.from(encoded, "base64url").toString());
  if (!payload || !Number.isSafeInteger(payload.textLength) || payload.textLength < 0) return;
  const { textLength, ...yaatRecovery } = payload;
  // Pi may append image conversion or omission hints after the signed prompt.
  if (text.length !== textLength && !text.slice(textLength).startsWith("\n\n[Image")) return;
  if (!valid(token, signedBody(encoded, text.slice(0, textLength)), mac)) return;
  const content = [{ ...first, text }, ...(message.content.slice(1) as unknown[])];
  return { ...message, content, yaatRecovery };
}

export function supersededPiRecoveryTurns(messages: PiContextMessage[]) {
  const prior = new Map<string, { outageId: string; start: number; end: number }>();
  const omitted = new Set<number>();
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (message.role !== "user" || !message.yaatRecovery) continue;
    const { outageId, inputId, supersedes } = message.yaatRecovery;
    for (const id of supersedes) {
      const turn = prior.get(id);
      if (turn?.outageId !== outageId) continue;
      for (let j = turn.start; j < turn.end; j++) omitted.add(j);
    }
    if (i === 0) continue;
    let end = i + 1;
    while (messages[end] && messages[end].role !== "user") end++;
    if (end === i + 1) continue;
    const failedWithoutOutput = messages.slice(i + 1, end).every((reply) => {
      const { role, stopReason, usage, content } = reply;
      const empty = usage?.output === 0 && Array.isArray(content) && !content.length;
      return role === "assistant" && stopReason === "error" && empty;
    });
    if (failedWithoutOutput) prior.set(inputId, { outageId, start: i, end });
  }
  return omitted;
}

export function projectPiRecoveryContext(messages: PiContextMessage[]) {
  const omitted = supersededPiRecoveryTurns(messages);
  // `context` receives copies; strip metadata without replacing the unchanged prefix.
  for (const message of messages) if (message.role === "user") delete message.yaatRecovery;
  if (omitted.size) return messages.filter((_, i) => !omitted.has(i));
}
