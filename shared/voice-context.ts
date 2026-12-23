// Clean before taking excerpts. The server repeats this for untrusted clients
// and for workspace history that never goes through the upload header.
export function cleanVoiceContext(value: string, key?: string) {
  return (key ? value.replaceAll(key, "[redacted]") : value)
    .replace(/[\s\p{Cc}]+/gu, " ")
    .replace(
      /\bBearer +\S+|\b(?:sk-|AIza|ghp_|github_pat_|xox[baprs]-)[\w-]+|\beyJ[\w-]*\.[\w-]+\.[\w-]*/gi,
      "[redacted]",
    )
    .trim();
}
