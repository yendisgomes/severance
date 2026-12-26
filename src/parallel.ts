import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findRepoRoot, headCommit } from "./git.js";

export class ParallelError extends Error {}

export interface ParallelTask {
  task: string;
  plan?: boolean;
}

export interface ParallelTaskResult {
  index: number;
  task: string;
  status: string;
  exitCode: number;
  branch: string | null;
  worktree: string | null;
  durationMs: number;
  reason: string;
}

export interface ParallelOptions {
  cwd: string;
  tasksFile?: string;
  tasks?: string[];
  concurrency: number;
  passthrough: string[];
}

export interface ParallelResult {
  concurrency: number;
  total: number;
  passed: number;
  failed: number;
  durationMs: number;
  tasks: ParallelTaskResult[];
  exitCode: number;
}

export function parseTasksFile(file: string): ParallelTask[] {
  if (!existsSync(file)) throw new ParallelError(`tasks file not found: ${file}`);
  const text = readFileSync(file, "utf8");
  const trimmed = text.trim();
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      throw new ParallelError(`tasks file is not valid JSON: ${(err as Error).message}`);
    }
    const list = Array.isArray(parsed) ? parsed : typeof parsed === "object" && parsed !== null && Array.isArray((parsed as { tasks?: unknown }).tasks) ? (parsed as { tasks: unknown[] }).tasks : null;
    if (!list) throw new ParallelError("tasks file JSON must be an array of strings or objects");
    return list.map((item, i) => {
      if (typeof item === "string" && item.trim()) return { task: item.trim() };
      if (typeof item === "object" && item !== null && typeof (item as { task?: unknown }).task === "string") {
        const o = item as { task: string; plan?: unknown };
        const t: ParallelTask = { task: o.task.trim() };
        if (typeof o.plan === "boolean") t.plan = o.plan;
        return t;
      }
      throw new ParallelError(`tasks file entry ${i + 1} must be a string or { "task": "..." }`);
    });
  }
  const out: ParallelTask[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = line.match(/^(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.+)$/);
    if (m) out.push({ task: m[1]!.trim() });
  }
  if (out.length === 0) throw new ParallelError("tasks file has no tasks (expected a JSON array or a Markdown bullet/checklist)");
  return out;
}

function cliPath(): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), "cli.js");
}

function runOne(repoRoot: string, t: ParallelTask, index: number, passthrough: string[]): Promise<ParallelTaskResult> {
  const start = Date.now();
  const args = [cliPath(), "run", "--task", t.task, "--worktree", "--json", "--quiet", ...passthrough];
  if (t.plan === true) args.push("--plan");
  if (t.plan === false) args.push("--no-plan");
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd: repoRoot, env: { ...process.env, AW_PARALLEL_CHILD: "1" } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    child.on("error", (err) => {
      resolve({ index, task: t.task, status: "error", exitCode: 4, branch: null, worktree: null, durationMs: Date.now() - start, reason: err.message });
    });
    child.on("close", (code) => {
      let report: { status?: string; exitCode?: number; branch?: string | null; worktree?: string | null; reason?: string } | null = null;
      try {
        report = JSON.parse(stdout) as { status?: string; exitCode?: number; branch?: string | null; worktree?: string | null; reason?: string };
      } catch {
        report = null;
      }
      const exitCode = code ?? 4;
      resolve({
        index,
        task: t.task,
        status: report?.status ?? (exitCode === 0 ? "passed" : "error"),
        exitCode,
        branch: report?.branch ?? null,
        worktree: report?.worktree ?? null,
        durationMs: Date.now() - start,
        reason: report?.reason ?? (stderr.trim().slice(0, 500) || stdout.trim().slice(0, 500)),
      });
    });
  });
}

export async function runParallel(opts: ParallelOptions): Promise<ParallelResult> {
  const repoRoot = findRepoRoot(opts.cwd);
  if (headCommit(repoRoot) === null) throw new ParallelError("run-parallel requires at least one commit (tasks run in worktrees)");
  const tasks: ParallelTask[] = [];
  if (opts.tasksFile) tasks.push(...parseTasksFile(path.resolve(opts.cwd, opts.tasksFile)));
  for (const t of opts.tasks ?? []) if (t.trim()) tasks.push({ task: t.trim() });
  if (tasks.length === 0) throw new ParallelError('run-parallel requires --tasks-file <path> or at least one --task "..."');
  if (!Number.isInteger(opts.concurrency) || opts.concurrency < 1) throw new ParallelError("--concurrency must be a positive integer");

  const start = Date.now();
  const results: ParallelTaskResult[] = new Array(tasks.length);
  let next = 0;
  const worker = async () => {
    while (next < tasks.length) {
      const i = next++;
      results[i] = await runOne(repoRoot, tasks[i]!, i, opts.passthrough);
    }
  };
  await Promise.all(Array.from({ length: Math.min(opts.concurrency, tasks.length) }, () => worker()));
  const passed = results.filter((r) => r.exitCode === 0).length;
  return {
    concurrency: opts.concurrency,
    total: results.length,
    passed,
    failed: results.length - passed,
    durationMs: Date.now() - start,
    tasks: results,
    exitCode: passed === results.length ? 0 : 1,
  };
}

function cell(text: string, width: number): string {
  const t = text.length > width ? text.slice(0, width - 1) + "…" : text;
  return t.padEnd(width);
}

export function formatParallel(r: ParallelResult): string {
  const lines = [`sev run-parallel: ${r.passed}/${r.total} passed (concurrency ${r.concurrency}, ${r.durationMs}ms)`, ""];
  lines.push(`${cell("#", 3)} ${cell("status", 24)} ${cell("exit", 4)} ${cell("duration", 9)} ${cell("branch", 36)} task`);
  for (const t of r.tasks) {
    lines.push(`${cell(String(t.index + 1), 3)} ${cell(t.status, 24)} ${cell(String(t.exitCode), 4)} ${cell(t.durationMs + "ms", 9)} ${cell(t.branch ?? "-", 36)} ${t.task}`);
    if (t.worktree) lines.push(`    worktree: ${t.worktree}`);
    if (t.exitCode !== 0 && t.reason) lines.push(`    reason: ${t.reason.replace(/\n/g, " ").slice(0, 300)}`);
  }
  return lines.join("\n");
}
