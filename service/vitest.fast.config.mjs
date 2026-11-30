import { availableParallelism } from "node:os";
import unit from "./vitest.config.mjs";

// Cover core journeys and keep their operator/contributor entry points usable.
// Keep recorded abort and single crash here; repeated shutdown stress stays in Slow.
export default {
  ...unit,
  test: {
    ...unit.test,
    projects: undefined,
    tagsFilter: ["!mixed-tier or fast"],
    maxWorkers: Math.max(1, Math.min(5, Math.ceil(availableParallelism() / 2))),
    include:
      process.env.YAAT_TEST_REPORTER_FIXTURE === "1"
        ? ["tests/unit/test-output-governance.test.mjs"]
        : [
            "tests/snap/{snap,broadcast}.test.ts",
            "tests/unit/{instance-layout,deployment-scripts,filesystem-boundaries,migrate-layout,pi-tool-format,summary}.test.ts",
            "tests/unit/{codex-session,deterministic-process-exit,pi-workspace-regressions,project-dispatch,queue-cancel-restore,workspace-lifecycle}.test.ts",
            "tests/unit/{pi-session,pi-subagent-cards,server-projects}.test.ts",
          ],
  },
};
