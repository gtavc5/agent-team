import { expect, it } from "vitest";
import { FALLBACK_MODELS, resolveAcpModelId } from "../../src/acp-provider/primitives/models";
import { clampGeminiEffort, geminiEffortLevels } from "../../src/quota/gemini-pools";

it("keeps Neon xhigh selectable and routes to ACP before live discovery", () => {
  const slug = "gemini-4-neon";
  const a = `antigravity-acp/${slug}`;
  const neon = FALLBACK_MODELS.find((model) => model.id === slug)!;
  expect(geminiEffortLevels(a)).toContain("xhigh");
  expect(clampGeminiEffort(a, "xhigh")).toBe("xhigh");
  expect(resolveAcpModelId(neon, "xhigh")).toBe("gemini-4-neon-xhigh");
});
