import { clearContract } from "./contract.js";
import { findRepoRoot, git, pinBase, readRecordedBase, RECORDED_BASE_REF } from "./git.js";

export interface StartResult {
  base: string;
  status: "recorded" | "kept" | "reset";
  /** Commits made on HEAD since the base. */
  commitsSince: number;
}

/**
 * Record the commit a task starts from, so a later `verify` without --base also covers commits.
 * An existing base is kept unless `reset` is set: silently moving it would hide earlier commits.
 */
export function start(cwd: string, reset = false): StartResult {
  const root = findRepoRoot(cwd);
  const existing = readRecordedBase(root);
  if (existing !== null && !reset) return { base: existing, status: "kept", commitsSince: commitsSince(root, existing) };
  // The empty tree (repository without commits) must exist as an object before a ref can name it.
  git(root, ["hash-object", "-w", "-t", "tree", "/dev/null"]);
  const base = pinBase(root);
  git(root, ["update-ref", RECORDED_BASE_REF, base]);
  if (reset) clearContract(root); // the contract belongs to the previous task
  return { base, status: existing === null ? "recorded" : "reset", commitsSince: 0 };
}

function commitsSince(root: string, base: string): number {
  const isCommit = git(root, ["cat-file", "-t", base], true).stdout.toString().trim() === "commit";
  const res = git(root, ["rev-list", "--count", isCommit ? `${base}..HEAD` : "HEAD"], true);
  return res.code === 0 ? Number(res.stdout.toString().trim()) : 0;
}

export function formatStart(r: StartResult): string {
  const id = r.base.slice(0, 12);
  if (r.status !== "kept") return `sev start: base ${r.status} at ${id}; verify now covers everything since this point, commits included`;
  return [
    `sev start: base kept at ${id} (${r.commitsSince} commit(s) since)`,
    "If that base belongs to an earlier task that was already delivered, run `sev start --reset` before changing anything.",
  ].join("\n");
}
