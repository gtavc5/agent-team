import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const timeout = 60;
// Pi appends this status as a separate final paragraph, after any shell output.
const status = new RegExp(
  `(?:^|\\n\\n)Command timed out after ${timeout} seconds` +
    String.raw`(?:\. The shell exited with code -?\d+ after \d+(?:\.\d+)? seconds, but background processes it started kept writing output until the timeout\.)?$`,
);
const explanation =
  "YAAT applied its 60s default because no timeout was specified. For longer work, pass timeout explicitly.";

export default function piBashTimeout(pi: ExtensionAPI) {
  // Pi shares the validated input between hooks; blocked calls may have no result.
  const defaulted = new WeakSet<object>();
  pi.on("tool_call", ({ toolName, input }) => {
    if (toolName !== "bash" || !input || typeof input !== "object") return;
    const args = input as { timeout?: unknown };
    if (args.timeout !== undefined) return;
    args.timeout = timeout;
    defaulted.add(input);
  });
  pi.on("tool_result", ({ toolName, input, isError, content }) => {
    if (toolName !== "bash" || !isError || !defaulted.has(input)) return;
    let index = content.length - 1;
    while (index >= 0 && content[index].type !== "text") index--;
    const block = content[index];
    if (block?.type !== "text" || !status.test(block.text)) return;
    return {
      content: content.map((part, i) =>
        i === index ? { ...block, text: `${block.text}\n\n${explanation}` } : part,
      ),
    };
  });
}
