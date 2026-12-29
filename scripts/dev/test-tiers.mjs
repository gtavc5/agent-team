// Whole-file Fast entries run in full. Mixed files mark individual Fast cases;
// Slow runs the inverse selection in these files and the remaining local inventory.
export const fastFiles = {
  service: [
    "tests/snap/{snap,broadcast,lifecycle}.test.ts",
    "tests/unit/{browser-startup,queue-cancel-restore,deterministic-process-exit,project-dispatch}.test.ts",
  ],
  webview: ["tests/{queue-cancel-restore,queue-journey,liveness}.test.tsx"],
};

export const mixedFiles = {
  service: ["tests/unit/{codex-session,pi-session,server-projects}.test.ts"],
  webview: ["tests/{app,aside}.test.tsx"],
};

// Repository-relative whole test files reserved for CI's unfiltered suites on both OSes.
// Still runnable locally through an exact test:impact selection; keep Fast/mixed tests out.
export const ciOnlyFiles = [
  "service/tests/e2e/demo-browser.test.ts",
  "service/tests/e2e/telemetry-browser.test.ts",
];

// These journeys need the offline Pi installation provisioned by the Linux CI job.
export const offlinePiJourneys = ["tests/e2e/pi-deterministic.test.ts"];
