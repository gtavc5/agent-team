#!/usr/bin/env node
// Preserve the direct migration command used by existing operators and tooling.
import { runMigration } from "./migrate-layout.ts";

await runMigration();
