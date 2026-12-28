import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { collectChanges, git, resolveCommit, withGitLock } from "./git.js";
import { isTestFile, runCommand, type CommandResult } from "./verify.js";

/**
 * Run commands against the code as it was at `commit`, with the current test files copied over it.
 * A test that passes there does not prove the change, however red it was before it was written.
 * Returns null when there is no such commit (a repository without commits when the task started).
 */
export function runOnOldCode(root: string, commit: string | null | undefined, commands: string[]): Map<string, CommandResult> | null {
  if (!commit || commands.length === 0 || resolveCommit(root, commit) === null) return null;
  const parent = realpathSync(mkdtempSync(path.join(tmpdir(), "sev-old-code-")));
  const dir = path.join(parent, "repo");
  try {
    withGitLock(root, () => git(root, ["-c", "core.hooksPath=/dev/null", "worktree", "add", "-q", "--detach", dir, commit]));
    for (const change of collectChanges(root, commit).files) {
      if (change.status === "deleted" || !isTestFile(change.path)) continue;
      cpSync(path.join(root, change.path), path.join(dir, change.path), { recursive: true, force: true, verbatimSymlinks: true });
    }
    linkNodeModules(root, dir);
    // Ahead of an editable install, which would import the changed code.
    const PYTHONPATH = [dir, path.join(dir, "src"), process.env.PYTHONPATH].filter(Boolean).join(path.delimiter);
    return new Map(commands.map((command) => [command, runCommand(dir, command, undefined, { PYTHONPATH })]));
  } finally {
    withGitLock(root, () => git(root, ["worktree", "remove", "--force", dir], true));
    rmSync(parent, { recursive: true, force: true });
  }
}

/** Installed dependencies are not in git. Without them every test would fail, proving nothing. */
function linkNodeModules(root: string, dir: string): void {
  const ignored = git(root, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"]).stdout.toString("utf8").split("\0");
  for (const entry of ignored) {
    const rel = entry.replace(/\/$/, "");
    if (path.posix.basename(rel) !== "node_modules" || rel.startsWith(".workflow/") || !existsSync(path.join(dir, path.dirname(rel)))) continue;
    linkPackages(root, dir, rel);
  }
}

function linkPackages(root: string, dir: string, rel: string): void {
  mkdirSync(path.join(dir, rel), { recursive: true });
  for (const name of readdirSync(path.join(root, rel))) {
    const child = path.join(rel, name);
    const source = path.join(root, child);
    const target = path.join(dir, child);
    if (existsSync(target) || !existsSync(source)) continue;
    if (name.startsWith("@") && !lstatSync(source).isSymbolicLink()) {
      linkPackages(root, dir, child);
      continue;
    }
    // Workspace packages are links into the repository: point them at the old code instead.
    const real = path.relative(realpathSync(root), realpathSync(source));
    const inRepo = !real.startsWith("..") && !path.isAbsolute(real) && !real.split(path.sep).includes("node_modules");
    symlinkSync(inRepo ? path.join(dir, real) : source, target);
  }
}
