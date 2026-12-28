import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { collectChanges, findRepoRoot, readRecordedBase } from "./git.js";

export interface CiCheckOptions {
  cwd: string;
  base?: string;
  receipt?: string;
}

export interface CiCheckResult {
  ok: boolean;
  exitCode: 0 | 2;
  reason: string;
  receiptStatus?: string;
  receiptDiffHash?: string;
  liveDiffHash?: string;
  base: string;
}

/** The `sev start` base, but only when the receipt was produced against it (a run pins its own). */
function recordedBaseOf(root: string, receiptPath: string): string | undefined {
  const recorded = readRecordedBase(root);
  if (recorded === null) return undefined;
  try {
    return (JSON.parse(readFileSync(receiptPath, "utf8")) as { base?: string } | null)?.base === recorded ? recorded : undefined;
  } catch {
    return undefined; // missing or invalid receipts are reported by ciCheck
  }
}

export function ciCheck(opts: CiCheckOptions): CiCheckResult {
  const root = findRepoRoot(opts.cwd);
  const receiptPath = path.resolve(opts.cwd, opts.receipt ?? ".workflow/last-receipt.json");
  const live = collectChanges(root, opts.base ?? recordedBaseOf(root, receiptPath));
  const fail = (reason: string, extra: Partial<CiCheckResult> = {}): CiCheckResult => ({
    ok: false,
    exitCode: 2,
    reason,
    liveDiffHash: live.diffSha256,
    base: live.base,
    ...extra,
  });

  if (!existsSync(receiptPath)) return fail(`receipt not found: ${receiptPath}`);
  let receipt: { status?: string; diffSha256?: string; diffHash?: string; base?: string };
  try {
    receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
  } catch (err) {
    return fail(`receipt is not valid JSON: ${(err as Error).message}`);
  }
  const receiptHash = receipt.diffHash ?? receipt.diffSha256;
  const extra = { receiptStatus: receipt.status, receiptDiffHash: receiptHash };
  if (receipt.status !== "passed") return fail(`receipt status is "${receipt.status ?? "missing"}", expected "passed"`, extra);
  if (typeof receiptHash !== "string") return fail("receipt has no diff hash", extra);
  if (receiptHash !== live.diffSha256) {
    return fail("receipt is stale: the diff hash does not match the current code (changed after verify, or a different --base)", extra);
  }
  return {
    ok: true,
    exitCode: 0,
    reason: "receipt passed and matches the current diff",
    ...extra,
    liveDiffHash: live.diffSha256,
    base: live.base,
  };
}
