import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { collectChanges, findRepoRoot, git, headCommit, NOISE_DIRS, NOISE_FILES, resolveCommit } from "./git.js";
import { prSummary } from "./pr-summary.js";
import { shellQuote } from "./adapters.js";

export class OpenPrError extends Error {}

export interface OpenPrOptions {
  cwd: string;
  title?: string;
  base?: string;
  /** Default true: create a draft PR. */
  draft?: boolean;
  dryRun?: boolean;
  push?: boolean;
  ghCmd?: string;
  /** Branch to open the PR from. Default: the current branch of cwd. */
  branch?: string | null;
  /** Directory whose checkout holds the branch (e.g. a worktree). Default: cwd. */
  workdir?: string;
}

export interface OpenPrResult {
  status: "created" | "dry_run" | "failed";
  branch: string;
  base: string | null;
  title: string;
  draft: boolean;
  committed: boolean;
  pushed: boolean;
  prUrl: string | null;
  bodyFile: string;
  commands: string[];
  error: string | null;
  exitCode: number;
}

function currentBranch(dir: string): string {
  const res = git(dir, ["rev-parse", "--abbrev-ref", "HEAD"], true);
  const name = res.stdout.toString().trim();
  if (res.code !== 0 || !name || name === "HEAD") throw new OpenPrError("cannot open a PR from a detached HEAD; check out a branch first");
  return name;
}

function defaultTitle(dir: string, branch: string): string {
  const res = git(dir, ["log", "-1", "--pretty=%s"], true);
  const subject = res.stdout.toString().trim();
  return subject || branch;
}

function findComparisonBase(repoRoot: string, workdir: string, branch: string, explicitBase?: string): string | null {
  if (explicitBase && resolveCommit(workdir, explicitBase)) return explicitBase;
  if (path.resolve(workdir) !== path.resolve(repoRoot)) {
    const rootHead = headCommit(repoRoot);
    if (rootHead) return rootHead;
  }
  for (const candidate of ["origin/HEAD", "main", "master"]) {
    if (candidate === branch) continue;
    if (resolveCommit(workdir, candidate)) return candidate;
  }
  return null;
}

export function openPr(opts: OpenPrOptions): OpenPrResult {
  const repoRoot = findRepoRoot(opts.cwd);
  const workdir = opts.workdir ?? opts.cwd;
  const branch = opts.branch ?? currentBranch(workdir);
  const title = opts.title?.trim() || defaultTitle(workdir, branch);
  const draft = opts.draft !== false;
  const summary = prSummary({ cwd: workdir });
  const bodyRel = ".workflow/pr-body.md";
  const bodyAbs = path.join(repoRoot, bodyRel);
  mkdirSync(path.dirname(bodyAbs), { recursive: true });
  writeFileSync(bodyAbs, summary.markdown);

  const uncommitted = collectChanges(workdir);
  const hasUncommitted = uncommitted.files.length > 0;
  const commitMsg = title.startsWith("sev:") ? title : `sev: ${title}`;
  const commitLine = `git add -A -- . ':!.workflow' && git commit -m ${shellQuote(commitMsg)}`;

  const ghCmd = opts.ghCmd ?? process.env.AW_GH_CMD ?? "gh";
  const ghArgs = ["pr", "create", ...(draft ? ["--draft"] : []), "--title", title, "--body-file", bodyAbs, "--head", branch];
  if (opts.base) ghArgs.push("--base", opts.base);
  const ghLine = [ghCmd, ...ghArgs.map(shellQuote)].join(" ");
  const pushLine = `git push -u origin ${shellQuote(branch)}`;
  const wantPush = opts.push !== false && !opts.dryRun;

  const commands: string[] = [];
  if (hasUncommitted) commands.push(commitLine);
  if (opts.push !== false && !opts.dryRun) commands.push(pushLine);
  commands.push(ghLine);

  const result: OpenPrResult = {
    status: "failed",
    branch,
    base: opts.base ?? null,
    title,
    draft,
    committed: false,
    pushed: false,
    prUrl: null,
    bodyFile: bodyRel,
    commands,
    error: null,
    exitCode: 1,
  };

  if (opts.dryRun) {
    result.status = "dry_run";
    result.exitCode = 0;
    return result;
  }

  if (hasUncommitted) {
    const add = git(workdir, ["add", "-A"], true);
    if (add.code !== 0) {
      result.error = `git add failed: ${add.stderr.trim() || "exit " + add.code}`;
      return result;
    }
    git(workdir, ["reset", "-q", "--", ...NOISE_FILES, ...NOISE_DIRS], true);
    const staged = git(workdir, ["diff", "--cached", "--quiet"], true);
    if (staged.code !== 0) {
      let commit = git(workdir, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", commitMsg], true);
      if (commit.code !== 0) {
        commit = git(workdir, ["-c", "commit.gpgsign=false", "-c", "user.name=severance", "-c", "user.email=severance@localhost", "commit", "-q", "-m", commitMsg], true);
      }
      if (commit.code !== 0) {
        result.error = `git commit failed: ${commit.stderr.trim() || commit.stdout.toString().trim() || "exit " + commit.code}`;
        return result;
      }
      result.committed = true;
    }
  }

  const compareBase = findComparisonBase(repoRoot, workdir, branch, opts.base);
  if (compareBase) {
    const ahead = git(workdir, ["rev-list", "--count", `${compareBase}..HEAD`], true);
    if (ahead.code === 0 && Number(ahead.stdout.toString().trim()) === 0) {
      result.error = `branch "${branch}" has no commits ahead of ${compareBase}; refusing to open an empty PR`;
      return result;
    }
  }

  if (wantPush) {
    const push = spawnSync("git", ["push", "-u", "origin", branch], { cwd: workdir, encoding: "utf8", timeout: 5 * 60 * 1000 });
    if (push.status !== 0) {
      result.error = `git push failed: ${(push.stderr ?? "").trim() || push.error?.message || "exit " + push.status}`;
      return result;
    }
    result.pushed = true;
  }

  const gh = spawnSync(ghLine, { cwd: repoRoot, shell: true, encoding: "utf8", timeout: 5 * 60 * 1000 });
  const out = `${gh.stdout ?? ""}\n${gh.stderr ?? ""}`;
  if (gh.status !== 0) {
    result.error = `${ghCmd} pr create failed: ${out.trim() || gh.error?.message || "exit " + gh.status}`;
    return result;
  }
  const url = out.match(/https?:\/\/\S+\/pull\/\d+/)?.[0] ?? out.match(/https?:\/\/\S+/)?.[0] ?? null;
  result.prUrl = url;
  result.status = "created";
  result.exitCode = 0;
  return result;
}

export function formatOpenPr(r: OpenPrResult): string {
  const lines = [`sev open-pr: ${r.status}`];
  lines.push(`branch: ${r.branch}${r.base ? ` -> base ${r.base}` : ""}`);
  lines.push(`title: ${r.title}`);
  lines.push(`draft: ${r.draft ? "yes" : "no"}`);
  lines.push(`body: ${r.bodyFile} (from pr-summary)`);
  if (r.status === "dry_run") {
    lines.push("dry run: nothing pushed and no PR created. Commands that would run:");
    for (const c of r.commands) lines.push(`  ${c}`);
  }
  if (r.committed) lines.push("committed: yes");
  if (r.pushed) lines.push("pushed: yes");
  if (r.prUrl) lines.push(`pr: ${r.prUrl}`);
  if (r.error) lines.push(`error: ${r.error}`);
  return lines.join("\n");
}
