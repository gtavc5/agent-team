export function detectHtmlFeatures(source: string): {
  hasScripts: boolean;
  hasExternalRefs: boolean;
} {
  return {
    hasScripts: /<script\b|\bon[a-z]{2,20}\s*=|javascript:/i.test(source),
    hasExternalRefs:
      /(?:src(?:set)?|href|poster|action)\s*=\s*["']?\s*(?:https?:|\/\/)|(?:url\(|@import)\s*["']?\s*(?:https?:|\/\/)/i.test(
        source,
      ),
  };
}
