export const REQUEST_HEADING = "# Current Pi user request";
export const REQUEST_BOUNDARY = "\n\n---\n\n";
export const WARM_PROMPT_START =
  "Write only a concise Markdown conversation checkpoint (at most 2,000 words).";
export const RESOURCE_PREFIX = "urn:pi:antigravity-acp:";

export function isWarmPrompt(text: string) {
  return text
    .replace(/^\s*<USER_REQUEST>\s*/i, "")
    .trimStart()
    .startsWith(WARM_PROMPT_START);
}

export function transcriptPreview(content: string, user: boolean) {
  const cleaned = content
    .replace(/<\/?USER_REQUEST>/gi, "")
    .replace(/Content of urn:\S+/gi, "")
    .trim();
  if (
    user &&
    (content
      .replace(/^\s*(?:<USER_REQUEST>\s*)?/u, "")
      .startsWith("Content of " + RESOURCE_PREFIX) ||
      /^(?:# Pi session instructions|# Context added outside the warm Antigravity session|# Prior conversation)\n/u.test(
        cleaned,
      ))
  ) {
    const heading = REQUEST_BOUNDARY + REQUEST_HEADING;
    const boundary = cleaned.indexOf(heading);
    if (boundary >= 0) return cleaned.slice(boundary + heading.length).trimStart();
  }
  return cleaned;
}
