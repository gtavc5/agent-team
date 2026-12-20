import { providerCapabilities } from "./acp/capabilities";

// These native Pi transports send the conversation locally on each request.
// Extension-defined APIs must establish their own replay semantics.
const statelessApis = new Set<string>([
  "anthropic-messages",
  "azure-openai-responses",
  "bedrock-converse-stream",
  "google-generative-ai",
  "google-interactions",
  "google-vertex",
  "mistral-conversations",
  "openai-codex-responses",
  "openai-completions",
  "openai-responses",
  "pi-messages",
]);

export function statelessPiReplay(provider: string, api: unknown) {
  return (
    !providerCapabilities(provider).stateful && typeof api === "string" && statelessApis.has(api)
  );
}

// Dense logs and structured payloads tokenize more heavily than English prose.
// Count punctuation and non-ASCII separately, including UTF-16 surrogate pairs.
export function replayTextTokens(text: string): number {
  let tokens = 0;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code > 127) tokens += 0.85;
    else if (code <= 32) tokens += 0.2;
    else if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)) tokens += 0.34;
    else tokens += 0.65;
  }
  return Math.ceil(tokens);
}
