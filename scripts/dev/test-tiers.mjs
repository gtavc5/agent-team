// Whole-file Fast entries run in full. Mixed files mark individual Fast cases;
// Slow runs the inverse selection in these files and everything outside this list.
export const fastFiles = {
  service: [
    "tests/snap/{snap,broadcast,lifecycle}.test.ts",
    "tests/unit/{browser-startup,queue-cancel-restore,deterministic-process-exit,project-dispatch,voice}.test.ts",
  ],
  webview: [
    "tests/{queue-cancel-restore,queue-journey,multi-select,voice-input,liveness,transcript-recording}.test.tsx",
  ],
};

export const mixedFiles = {
  service: ["tests/unit/{codex-session,pi-session,server-projects}.test.ts"],
  webview: ["tests/{app,aside}.test.tsx"],
};

// These journeys need the offline Pi installation provisioned by the Linux CI job.
export const offlinePiJourneys = [
  "tests/e2e/pi-deterministic.test.ts",
  "tests/e2e/pi-recovery-context.test.ts",
];
