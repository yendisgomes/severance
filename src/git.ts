import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, lstatSync, readlinkSync, closeSync, openSync, rmSync, statSync } from "node:fs";
import path from "node:path";

export class GitError extends Error {}

/** Written by verify itself; never counted as a change, even when tracked. */
export const RECEIPT_PATH = ".workflow/last-receipt.json";

/** Files and directories produced by the workflow itself. Never counted as changes. */
export const NOISE_FILES = [
  RECEIPT_PATH,
  ".workflow/red-proof.json",
  ".workflow/run-report.json",
  ".workflow/run-report.md",
  ".workflow/plan.json",
  ".workflow/acceptance.json",
  ".workflow/state.json",
  ".workflow/progress.md",
  ".workflow/telemetry.jsonl",
  ".workflow/e2e-server.log",
  ".workflow/pr-body.md",
];
export const NOISE_DIRS = [".workflow/worktrees", ".workflow/prompts"];

export function isNoisePath(rel: string): boolean {
  const p = rel.replace(/\\/g, "/");
  if (NOISE_FILES.includes(p)) return true;
  return NOISE_DIRS.some((d) => p === d || p.startsWith(d + "/"));
}

export const EXCLUDE_PATHSPECS = [
  ...NOISE_FILES.map((f) => `:(exclude)${f}`),
  ...NOISE_DIRS.flatMap((d) => [`:(exclude)${d}`, `:(exclude)${d}/**`]),
];

export interface FileChange {
  path: string;
  /** Previous path for renames. */
  oldPath?: string;
  status: "added" | "modified" | "deleted" | "renamed" | "untracked";
}

export interface ChangeSet {
  base: string;
  head: string | null;
  files: FileChange[];
  /** Unified diff of tracked changes (relative to base). */
  trackedDiff: string;
  untracked: string[];
  /** sha256 over the tracked diff plus untracked file contents. */
  diffSha256: string;
}

export function git(root: string, args: string[], allowFail = false): { code: number; stdout: Buffer; stderr: string } {
  const res = spawnSync("git", args, { cwd: root, maxBuffer: 256 * 1024 * 1024 });
  if (res.error) throw new GitError(`failed to run git: ${res.error.message}`);
  const code = res.status ?? 1;
  if (code !== 0 && !allowFail) {
    throw new GitError(`git ${args.join(" ")} failed: ${res.stderr.toString().trim()}`);
  }
  return { code, stdout: res.stdout, stderr: res.stderr.toString() };
}

export function findRepoRoot(cwd: string): string {
  const res = git(cwd, ["rev-parse", "--show-toplevel"], true);
  if (res.code !== 0) throw new GitError("not inside a git repository");
  return res.stdout.toString().trim();
}

export function headCommit(root: string): string | null {
  const res = git(root, ["rev-parse", "--verify", "-q", "HEAD"], true);
  return res.code === 0 ? res.stdout.toString().trim() : null;
}

export function resolveCommit(root: string, ref: string): string | null {
  const res = git(root, ["rev-parse", "--verify", "-q", `${ref}^{commit}`], true);
  return res.code === 0 ? res.stdout.toString().trim() : null;
}

function emptyTree(root: string): string {
  return git(root, ["hash-object", "-t", "tree", "/dev/null"]).stdout.toString().trim();
}

/**
 * Resolve the diff base of a run to an immutable object id: the given ref, else HEAD, else the
 * empty tree. Callers pin it before any agent starts, because an agent can commit or move refs
 * and anything verified against a moving base would hide those commits from the guards.
 */
export function pinBase(root: string, ref?: string): string {
  const empty = emptyTree(root);
  if (ref === undefined) return headCommit(root) ?? empty;
  if (ref === empty) return empty;
  const sha = resolveCommit(root, ref);
  if (sha === null) throw new GitError(`unknown base ref: ${ref}`);
  return sha;
}

/** Base recorded by `sev start`. refs/worktree/* is private to each worktree and is never pushed. */
export const RECORDED_BASE_REF = "refs/worktree/sev-base";

export function readRecordedBase(root: string): string | null {
  const res = git(root, ["rev-parse", "--verify", "-q", RECORDED_BASE_REF], true);
  return res.code === 0 ? res.stdout.toString().trim() : null;
}

function parseNameStatus(buf: Buffer): FileChange[] {
  const parts = buf.toString("utf8").split("\0");
  const out: FileChange[] = [];
  for (let i = 0; i < parts.length; ) {
    const st = parts[i++];
    if (!st) continue;
    const code = st[0];
    if (code === "R" || code === "C") {
      const oldPath = parts[i++]!;
      const newPath = parts[i++]!;
      out.push({ path: newPath, oldPath, status: code === "R" ? "renamed" : "added" });
    } else {
      const p = parts[i++]!;
      const status = code === "A" ? "added" : code === "D" ? "deleted" : "modified";
      out.push({ path: p, status });
    }
  }
  return out;
}

function readUntracked(root: string, rel: string): Buffer {
  const abs = path.join(root, rel);
  try {
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) return Buffer.from("symlink:" + readlinkSync(abs));
    if (st.isDirectory()) return Buffer.from("directory");
    return readFileSync(abs);
  } catch {
    return Buffer.alloc(0);
  }
}

export function collectChanges(root: string, baseRef?: string): ChangeSet {
  const head = headCommit(root);
  let base: string;
  if (baseRef !== undefined) {
    pinBase(root, baseRef); // throws when the ref is unknown
    base = baseRef;
  } else {
    base = head ?? emptyTree(root);
  }

  const pathspec = ["--", ".", ...EXCLUDE_PATHSPECS];
  // git diff <base> compares base to the working tree, so staged + unstaged tracked changes are included.
  const names = git(root, ["diff", "--name-status", "-z", "-M", base, ...pathspec]).stdout;
  const files = parseNameStatus(names).filter((f) => !isNoisePath(f.path) && !(f.oldPath && isNoisePath(f.oldPath)));
  const trackedDiff = git(root, ["diff", "--no-color", "--no-ext-diff", "-M", base, ...pathspec]).stdout.toString("utf8");

  const untracked = git(root, ["ls-files", "--others", "--exclude-standard", "-z"]).stdout
    .toString("utf8")
    .split("\0")
    .filter(Boolean)
    .filter((u) => !isNoisePath(u))
    .sort();

  const hash = createHash("sha256");
  hash.update(trackedDiff);
  for (const rel of untracked) {
    files.push({ path: rel, status: "untracked" });
    hash.update("\0untracked\0" + rel + "\0");
    hash.update(readUntracked(root, rel));
  }

  files.sort((a, b) => a.path.localeCompare(b.path));
  return {
    base,
    head,
    files,
    trackedDiff,
    untracked,
    diffSha256: hash.digest("hex"),
  };
}

export interface FileDiffLines {
  file: string;
  status: "added" | "modified" | "deleted" | "renamed";
  added: string[];
  removed: string[];
}

/** Per-file added and removed lines from a unified diff. */
export function fileDiffLines(diff: string): FileDiffLines[] {
  const out: FileDiffLines[] = [];
  let cur: FileDiffLines | null = null;
  let inHunk = false;
  let oldPath: string | null = null;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      cur = { file: "", status: "modified", added: [], removed: [] };
      out.push(cur);
      inHunk = false;
      oldPath = null;
      continue;
    }
    if (!cur) continue;
    if (!inHunk) {
      if (line.startsWith("new file mode")) cur.status = "added";
      else if (line.startsWith("deleted file mode")) cur.status = "deleted";
      else if (line.startsWith("rename from ")) {
        cur.status = "renamed";
        oldPath = line.slice("rename from ".length);
      } else if (line.startsWith("rename to ")) cur.file = line.slice("rename to ".length);
      else if (line.startsWith("--- ")) {
        const p = line.slice(4);
        if (p !== "/dev/null") oldPath = p.replace(/^a\//, "");
      } else if (line.startsWith("+++ ")) {
        const p = line.slice(4);
        cur.file = p === "/dev/null" ? (oldPath ?? "") : p.replace(/^b\//, "");
      }
    }
    if (line.startsWith("@@")) {
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith("+")) cur.added.push(line.slice(1));
    else if (line.startsWith("-")) cur.removed.push(line.slice(1));
  }
  return out.filter((f) => f.file !== "");
}

/** Added lines ("+") per file from a unified diff, keyed by the new file path. */
export function addedLinesByFile(diff: string): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const f of fileDiffLines(diff)) {
    if (f.status === "deleted") continue;
    const list = map.get(f.file) ?? [];
    list.push(...f.added);
    map.set(f.file, list);
  }
  return map;
}

export function readUntrackedText(root: string, rel: string): string {
  return readUntracked(root, rel).toString("utf8");
}

/**
 * Serialize operations that mutate shared git metadata (e.g. concurrent "git worktree add"
 * from run-parallel). Uses an exclusive lock file in the common git dir; stale locks are broken.
 */
export function withGitLock<T>(root: string, fn: () => T, timeoutMs = 120000): T {
  let lockFile: string | null = null;
  try {
    const common = git(root, ["rev-parse", "--git-common-dir"], true);
    if (common.code === 0) lockFile = path.resolve(root, common.stdout.toString().trim(), "severance.lock");
  } catch {
    lockFile = null;
  }
  if (!lockFile) return fn();
  const deadline = Date.now() + timeoutMs;
  let fd: number | null = null;
  while (fd === null) {
    try {
      fd = openSync(lockFile, "wx");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") break;
      try {
        if (Date.now() - statSync(lockFile).mtimeMs > 60000) rmSync(lockFile, { force: true });
      } catch {
        // lock disappeared
      }
      if (Date.now() > deadline) break;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  try {
    return fn();
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
      rmSync(lockFile, { force: true });
    }
  }
}
