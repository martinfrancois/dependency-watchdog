#!/usr/bin/env node
/**
 * Entry point. Wiring only; see AGENTS.md ("Keep entry points separate from logic") for why this file is excluded from coverage.
 */
import { runPrune } from "./prune.ts";

runPrune().catch((error: unknown) => {
  console.error((error as Error).message);
  process.exit(1);
});
