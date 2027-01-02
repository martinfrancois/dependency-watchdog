import { parseArgs } from "node:util";

export class UsageError extends Error {}

const dryRun = { "dry-run": { type: "boolean" } } as const;

export function parseDryRun(argv: string[]): boolean {
  const { values } = parseArgs({ args: argv, strict: true, options: dryRun });
  return values["dry-run"] ?? false;
}

export function parseWatchdog(argv: string[]) {
  try {
    const { values } = parseArgs({ args: argv, strict: true, options: { ...dryRun, json: { type: "boolean" } } });
    return { readOnly: Boolean(values["dry-run"] || values.json), json: Boolean(values.json) };
  } catch (error) {
    // The watchdog failure handler normally sends a heartbeat and queues recovery.
    throw new UsageError((error as Error).message);
  }
}

export function parseRecovery(argv: string[]) {
  const { values } = parseArgs({
    args: argv, strict: true,
    options: { status: { type: "boolean" }, retry: { type: "string" }, "watchdog-failure": { type: "boolean" } },
  });
  if (values.retry !== undefined && !values.retry.trim()) throw new UsageError("Expected a key after --retry");
  if (Object.keys(values).length > 1) throw new UsageError("Choose one of --status, --retry <key> or --watchdog-failure");
  return values;
}

export function parseMergeGate(argv: string[]) {
  const { positionals, values } = parseArgs({
    args: argv, strict: true, allowPositionals: true, options: { "local-checks-passed": { type: "boolean" } },
  });
  const [repo, number] = positionals;
  if (positionals.length !== 2 || !repo || !/^[^/\s]+\/[^/\s]+$/.test(repo) ||
      !number || !/^[1-9]\d*$/.test(number) || !Number.isSafeInteger(Number(number))) {
    throw new UsageError("Expected owner/repo and a PR number");
  }
  return { repo, number: Number(number), localChecksPassed: values["local-checks-passed"] ?? false };
}
