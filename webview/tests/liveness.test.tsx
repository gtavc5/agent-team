import { describe, it, expect, afterEach } from "vitest";
import { AUTO_RELOAD } from "../src/domain/client";
import { claimReload } from "../src/state/uiBuilds";
import { uiUrl, productionRoot } from "../src/ui/builds";

describe("UI release liveness", () => {
  afterEach(() => sessionStorage.clear());

  it("keeps the workspace and deployment prefix when switching between targets", () => {
    const root = "https://example.org/team/";
    const preview = uiUrl(root + "index.html?ws=old", "deadbeef", "a+b");
    expect(preview).toBe(root + "preview/deadbeef/?ws=a%2Bb");
    expect(productionRoot(preview).href).toBe(root);
    expect(uiUrl(preview, "production", "a+b")).toBe(root + "?ws=a%2Bb");
    expect(uiUrl(root + "preview/deadbeef/index.html", "cafeface", null)).toBe(
      root + "preview/cafeface/",
    );
  });

  it("retries stale HTML only once per target, rearming after rollback or a newer release", () => {
    expect(claimReload("production", "old", "new")).toBe(true);
    expect(sessionStorage.getItem(AUTO_RELOAD)).toBe("1");
    sessionStorage.removeItem(AUTO_RELOAD);
    expect(claimReload("production", "old", "new")).toBe(false);
    expect(sessionStorage.getItem(AUTO_RELOAD)).toBeNull();
    expect(claimReload("deadbeef", "old", "new")).toBe(true);
    expect(claimReload("production", "old", "newer")).toBe(true);
    expect(claimReload("production", "old", "old")).toBe(false);
    expect(claimReload("production", "old", "newer")).toBe(true);
  });
});
