import { writeFileSync } from "node:fs";

const jsonl = (records: unknown[]) =>
  `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
export const writeJsonl = (file: string, records: unknown[]) => writeFileSync(file, jsonl(records));
export const textBlocks = (text: string) => [{ type: "text", text }];
export const sessionMessage = (id: string, parentId: string | null, message: object) => ({
  type: "message",
  id,
  parentId,
  message,
});
