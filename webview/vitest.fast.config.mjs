import { availableParallelism } from "node:os";
import unit from "./vitest.config.ts";

// Exercise composer/session and reconnect contracts in jsdom, not Chromium.
export default {
  ...unit,
  test: {
    ...unit.test,
    maxWorkers: Math.max(1, Math.min(5, Math.floor(availableParallelism() / 2))),
    include: [
      "tests/{app,dialog-frame,docs-contract,events,lazy-overlay,liveness,markdown-images,pi-project-ui,queue-cancel-restore,queue-journey,stream,transcript-recording,transcript-window,viewport,ui}.test.{ts,tsx}",
    ],
    tagsFilter: ["!history-stress && !app-detail"],
  },
};
