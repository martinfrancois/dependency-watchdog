#!/usr/bin/env node
import { safeError } from "./diagnostics.ts";
import { runRecovery } from "./recovery-runtime.ts";
runRecovery().catch((error: unknown) => { console.error(safeError(error)); process.exitCode = 1; });
