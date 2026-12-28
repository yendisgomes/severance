import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { loadConfig, type WorkflowConfig } from "./config.js";
import { collectChanges, findRepoRoot, git, headCommit, NOISE_DIRS, NOISE_FILES, pinBase, withGitLock } from "./git.js";
import { lockContract, writeDraft, writeLocked } from "./contract.js";
import { ensureGitignore } from "./init.js";
import { createPlan, loadPlanFile, resolveArchitectRoute, PLAN_PATH, type Plan, type PlanSlice } from "./plan.js";
import { approvalRequest, contractForTask, contractSection, executeLoop, resolveRouting, RunError, slugify, type LoopContext, type RunOptions, type RunReport, type SliceReport } from "./run.js";
import type { Receipt } from "./verify.js";
import { progressLine } from "./run.js";

export const STATE_PATH = ".workflow/state.json";
export const PROGRESS_PATH = ".workflow/progress.md";

export interface SliceResult {
  id: string;
  title: string;
  status: string;
  exitCode: number;
  cyclesUsed: number;
  reason: string;
  changedFiles: string[];
  checkpointCommit: string | null;
  verifyStatus: string | null;
  finishedAt: string;
}

export interface RunState {
  version: 1;
  runId: string;
  task: string;
  planPath: string;
  worktreePath: string | null;
  branch: string | null;
  status: string;
  completedSlices: string[];
  failedSliceId: string | null;
  sliceResults: SliceResult[];
  base: string | null;
  startedAt: string;
  updatedAt: string;
}

function readJson<T>(file: string): T {
  return JSON.parse(readFileSync(file, "utf8")) as T;
}

function writeBoth(roots: string[], rel: string, content: string): void {
  for (const r of new Set(roots)) {
    const f = path.join(r, rel);
    mkdirSync(path.dirname(f), { recursive: true });
    writeFileSync(f, content);
  }
}

function rel(from: string, to: string): string {
  return path.relative(from, to).split(path.sep).join("/") || ".";
}

/** Create the isolated worktree for a planned run (same layout as a normal --worktree run). */
function createWorktree(repoRoot: string, task: string, runId: string, shortId: string, base: string): { branch: string; worktreeRel: string } {
  if (headCommit(repoRoot) === null) throw new RunError("--worktree requires at least one commit");
  ensureGitignore(repoRoot);
  const branch = ` sev/${slugify(task)}-${shortId} `.trim();
  const worktreeRel = ` .workflow/worktrees/${runId} `.trim();
  const wtAbs = path.join(repoRoot, worktreeRel);
  mkdirSync(path.dirname(wtAbs), { recursive: true });
  withGitLock(repoRoot, () => git(repoRoot, ["worktree", "add", "-q", "-b", branch, wtAbs, base]));
  for (const f of ["workflow.config.json", "AGENTS.md"]) {
    const src = path.join(repoRoot, f);
    const dest = path.join(wtAbs, f);
    if (existsSync(src) && !existsSync(dest)) copyFileSync(src, dest);
  }
  const skillsSrc = path.join(repoRoot, ".workflow", "skills");
  if (existsSync(skillsSrc) && !existsSync(path.join(wtAbs, ".workflow", "skills"))) {
    mkdirSync(path.join(wtAbs, ".workflow"), { recursive: true });
    cpSync(skillsSrc, path.join(wtAbs, ".workflow", "skills"), { recursive: true });
  }
  return { branch, worktreeRel };
}

function sliceSection(plan: Plan, slice: PlanSlice, index: number, progress: string): { implement: string[]; review: string[] } {
  const common: string[] = [
    ` ## Slice ${index + 1} of ${plan.slices.length}: ${slice.id} — ${slice.title} `.trim(),
    "",
    "Overall task: " + plan.task,
    "",
    "### Slice goal",
    slice.goal,
  ];
  if (slice.expectedFiles.length > 0) common.push("", "### Expected files", ...slice.expectedFiles.map((f) => ` - ${f} `.trimEnd()));
  if (slice.acceptanceCriteria.length > 0) common.push("", "### Acceptance criteria", ...slice.acceptanceCriteria.map((c) => ` - ${c} `.trimEnd()));
  if (slice.verifyCommands?.length) common.push("", "### Slice verify commands (run by the runner)", ...slice.verifyCommands.map((c) => "- " + `\`` + c + `\``));
  if (plan.architectureNotes.length > 0) common.push("", "### Architecture notes", ...plan.architectureNotes.map((n) => ` - ${n} `.trimEnd()));
  const implement = [...common];
  if (progress.trim()) {
    implement.push("", "## Handoff from previous slices (.workflow/progress.md)", "", progress.trim());
  }
  implement.push("", "Implement only this slice. Do not start later slices. Keep earlier slices working.");
  const review = [...common, "", "Review only this slice against its goal and acceptance criteria, in the context of the overall task."];
  return { implement, review };
}

function runExtraVerify(workdir: string, commands: string[] | undefined): string[] {
  const failures: string[] = [];
  for (const cmd of commands ?? []) {
    const res = spawnSync(cmd, { cwd: workdir, shell: true, encoding: "utf8", timeout: 30 * 60 * 1000, maxBuffer: 64 * 1024 * 1024 });
    if (res.status !== 0) {
      const out = [res.stdout?.trim(), res.stderr?.trim()].filter(Boolean).join("\n").slice(0, 3000);
      failures.push("slice verify command " + `\`` + cmd + `\`` + " exited " + (res.status ?? "null") + (out ? ":\n" + out : ""));
    }
  }
  return failures;
}

function checkpoint(workdir: string, slice: PlanSlice): string | null {
  git(workdir, ["add", "-A"]);
  // Keep runtime artifacts (including .workflow/prompts and .workflow/worktrees) out of checkpoint commits.
  git(workdir, ["reset", "-q", "--", ...NOISE_FILES, ...NOISE_DIRS], true);
  const staged = git(workdir, ["diff", "--cached", "--quiet"], true);
  if (staged.code === 0) return headCommit(workdir);
  const msg = ` sev(${slice.id}): ${slice.title} `.trim();
  const res = git(workdir, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", msg], true);
  if (res.code !== 0) {
    // No git identity configured: fall back to a workflow identity.
    const retry = git(workdir, ["-c", "commit.gpgsign=false", "-c", "user.name=severance", "-c", "user.email=severance@localhost", "commit", "-q", "-m", msg], true);
    if (retry.code !== 0) throw new RunError(` checkpoint commit failed: ${retry.stderr.trim()} `.trim());
  }
  return headCommit(workdir);
}

function progressHeader(task: string, plan: Plan): string {
  return [` # Progress: ${task} `.trim(), "", ` Plan: ${plan.slices.length} slice(s). ${plan.summary} `.trim(), ""].join("\n");
}

function progressEntry(slice: PlanSlice, result: SliceResult, notes: string[]): string {
  const lines = [` ## ${slice.id}: ${slice.title} — ${result.status} `.trim(), ""];
  lines.push(` - Goal: ${slice.goal} `.trim());
  lines.push(` - Changed files: ${result.changedFiles.length > 0 ? result.changedFiles.join(", ") : "(none)"} `.trim());
  lines.push(` - Verification: ${result.verifyStatus ?? "n/a"}; cycles: ${result.cyclesUsed} `.trim());
  if (result.checkpointCommit) lines.push(` - Checkpoint commit: ${result.checkpointCommit.slice(0, 12)} `.trim());
  for (const n of notes) lines.push(` - Note: ${n} `.trim());
  if (result.status !== "passed") lines.push(` - Failure: ${result.reason.replace(/\n/g, " ")} `.trim());
  lines.push("");
  return lines.join("\n");
}

function reviewNotes(report: RunReport): string[] {
  const notes: string[] = [];
  for (const c of report.cycles) {
    for (const r of c.review?.reviewers ?? []) for (const n of r.nonBlockingNotes ?? []) notes.push(` [${r.role ?? "general"}] ${n} `.trim());
  }
  return [...new Set(notes)].slice(0, 8);
}

interface PlannedContext {
  plan: Plan;
  planPath: string;
  reason: string;
  resumed: boolean;
  state: RunState | null;
  workdir: string;
  branch: string | null;
  worktreeRel: string | null;
  runId: string;
}

function aggregate(
  opts: RunOptions,
  repoRoot: string,
  cfg: WorkflowConfig,
  pc: PlannedContext,
  startedAt: string,
  sliceReports: SliceReport[],
  final: { status: RunReport["status"]; exitCode: number; reason: string; receipt: Receipt | null },
  cycles: RunReport["cycles"],
): RunReport {
  const routing = resolveRouting(opts, cfg.runner, cfg.execution);
  return {
    schemaVersion: 1,
    runId: pc.runId,
    task: pc.state?.task ?? opts.task,
    status: final.status,
    exitCode: final.exitCode,
    adapter: routing.implement.adapter,
    adapterCommand: routing.implement.command,
    startedAt,
    finishedAt: new Date().toISOString(),
    maxCycles: opts.maxCycles ?? cfg.maxFixCycles,
    cyclesUsed: cycles.length,
    base: opts.base ?? null,
    branch: pc.branch,
    workdir: pc.workdir,
    worktree: pc.worktreeRel,
    reason: final.reason,
    cycles,
    receipt: final.receipt,
    routing,
    planning: {
      enabled: true,
      reason: pc.reason,
      planPath: rel(repoRoot, pc.planPath),
      resumed: pc.resumed,
      statePath: STATE_PATH,
      slices: sliceReports,
    },
  };
}

function finishReports(repoRoot: string, workdir: string, report: RunReport, writeReports: (roots: string[], report: RunReport) => void): void {
  const roots = workdir === repoRoot ? [repoRoot] : [workdir, repoRoot];
  writeReports(roots, report);
  const receiptFile = path.join(workdir, ".workflow", "last-receipt.json");
  if (workdir !== repoRoot && existsSync(receiptFile)) {
    mkdirSync(path.join(repoRoot, ".workflow"), { recursive: true });
    copyFileSync(receiptFile, path.join(repoRoot, ".workflow", "last-receipt.json"));
  }
}

export function runPlanned(
  opts: RunOptions,
  repoRoot: string,
  cfg: WorkflowConfig,
  resume: { state: RunState; stateDir: string } | null,
  reason: string,
  writeReports: (roots: string[], report: RunReport) => void,
): RunReport {
  const startedAt = new Date().toISOString();
  let plan: Plan;
  let architect: NonNullable<RunReport["planning"]>["architect"];
  let workdir = repoRoot;
  let branch: string | null = null;
  let worktreeRel: string | null = null;
  let runId: string;
  let state: RunState | null = resume?.state ?? null;
  // Pinned before the architect or any implementer runs; a resumed run keeps its original base.
  const base = state?.base ?? pinBase(repoRoot, opts.base);

  if (state) {
    runId = state.runId;
    if (state.worktreePath) {
      const wt = path.resolve(repoRoot, state.worktreePath);
      if (!existsSync(wt)) throw new RunError(` cannot resume: worktree ${state.worktreePath} no longer exists `.trim());
      workdir = wt;
      worktreeRel = state.worktreePath;
      branch = state.branch;
    }
    const candidates = [path.resolve(resume!.stateDir, state.planPath), path.join(workdir, state.planPath), path.join(repoRoot, state.planPath)];
    const found = candidates.find((c) => existsSync(c));
    if (!found) throw new RunError(` cannot resume: plan file ${state.planPath} not found `.trim());
    plan = loadPlanFile(found, state.task);
  } else {
    const shortId = randomBytes(3).toString("hex");
    runId = `${new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z")}-${shortId}`;
    const useWorktree = opts.worktree ?? cfg.execution.defaultWorktree ?? cfg.runner.useWorktree;
    if (opts.dryRun) {
      const routing = resolveRouting(opts, cfg.runner, cfg.execution);
      const architect = resolveArchitectRoute(opts, cfg);
      return {
        schemaVersion: 1,
        runId,
        task: opts.task,
        status: "dry_run",
        exitCode: 0,
        adapter: routing.implement.adapter,
        adapterCommand: routing.implement.command,
        startedAt,
        finishedAt: new Date().toISOString(),
        maxCycles: opts.maxCycles ?? cfg.maxFixCycles,
        cyclesUsed: 0,
        base: opts.base ?? null,
        branch: useWorktree ? ` sev/${slugify(opts.task)}-${shortId} `.trim() : null,
        workdir: repoRoot,
        worktree: useWorktree ? ` .workflow/worktrees/${runId} `.trim() : null,
        reason: ` dry run: planning active (${reason}); no adapter invoked and no files changed `.trim(),
        cycles: [],
        receipt: null,
        routing: { ...routing, architect: { ...architect, label: "architect" } },
        planning: { enabled: true, reason, planPath: opts.planFile ?? PLAN_PATH, resumed: false, statePath: null, slices: [] },
      };
    }
    if (useWorktree) {
      const wt = createWorktree(repoRoot, opts.task, runId, shortId, base);
      branch = wt.branch;
      worktreeRel = wt.worktreeRel;
      workdir = path.join(repoRoot, worktreeRel);
    }
    if (opts.planFile !== undefined) {
      const src = path.resolve(opts.cwd, opts.planFile);
      plan = loadPlanFile(src, opts.task || undefined);
      const dest = path.join(workdir, PLAN_PATH);
      mkdirSync(path.dirname(dest), { recursive: true });
      if (path.resolve(src) !== path.resolve(dest)) writeFileSync(dest, JSON.stringify(plan, null, 2) + "\n");
    } else {
      const created = createPlan({
        cwd: repoRoot,
        task: opts.task,
        adapter: opts.adapter,
        adapterCmd: opts.adapterCmd,
        architectAdapter: opts.architectAdapter,
        architectModel: opts.architectModel,
        architectCmd: opts.architectCmd,
        outRoot: workdir,
      });
      plan = created.plan;
      architect = { adapter: created.route.adapter, model: created.route.model, durationMs: created.durationMs, costUsd: created.costUsd };
    }
  }

  const task = state?.task || opts.task || plan.task;
  const roots = workdir === repoRoot ? [repoRoot] : [workdir, repoRoot];
  const planPath = path.join(workdir, PLAN_PATH);
  if (!existsSync(planPath)) writeFileSync(planPath, JSON.stringify(plan, null, 2) + "\n");

  if (!state) {
    state = {
      version: 1,
      runId,
      task,
      planPath: PLAN_PATH,
      worktreePath: worktreeRel,
      branch,
      status: "running",
      completedSlices: [],
      failedSliceId: null,
      sliceResults: [],
      base,
      startedAt,
      updatedAt: new Date().toISOString(),
    };
  }
  state.status = "running";
  state.failedSliceId = null;
  const saveState = () => {
    state!.updatedAt = new Date().toISOString();
    writeBoth(roots, STATE_PATH, JSON.stringify(state, null, 2) + "\n");
  };
  saveState();

  const progressFile = path.join(workdir, PROGRESS_PATH);
  let progress = existsSync(progressFile) && resume ? readFileSync(progressFile, "utf8") : progressHeader(task, plan);
  writeBoth(roots, PROGRESS_PATH, progress);

  // The contract lives in the run's own worktree, so parallel runs do not overwrite each other's.
  let contract = contractForTask(resume ? workdir : repoRoot, task);
  const proposed = resume ? undefined : plan.acceptance;
  if (proposed && contract?.source !== "manual" && JSON.stringify(contract?.contract) !== JSON.stringify(proposed)) {
    contract = lockContract(workdir, proposed, { source: "run" });
  } else if (contract && !resume && workdir !== repoRoot) {
    writeLocked(workdir, contract);
  }
  if (contract && !resume) writeDraft(workdir, contract.contract);
  const blocked = contract ? approvalRequest(contract, cfg, repoRoot, workdir) : null;

  const sliceReports: SliceReport[] = [];
  const cycles: RunReport["cycles"] = [];
  let lastReceipt: Receipt | null = null;
  let finalStatus: RunReport["status"] = "passed";
  let finalExit = 0;
  let finalReason = "";
  const completed = new Set(state.completedSlices);

  if (blocked) {
    finalStatus = "needs_human_approval";
    finalExit = 3;
    finalReason = `${blocked}, then continue with "sev run --resume".`;
    state.status = finalStatus;
    saveState();
  }

  for (let i = 0; i < plan.slices.length && !blocked; i++) {
    const slice = plan.slices[i]!;
    if (completed.has(slice.id)) {
      const prev = state.sliceResults.find((r) => r.id === slice.id);
      sliceReports.push({
        id: slice.id,
        title: slice.title,
        status: "skipped",
        exitCode: 0,
        cyclesUsed: prev?.cyclesUsed ?? 0,
        reason: "already completed in a previous run",
        changedFiles: prev?.changedFiles ?? [],
        checkpointCommit: prev?.checkpointCommit ?? null,
        receipt: null,
        cycles: [],
      });
      continue;
    }
    progressLine(opts, `slice ${i + 1}/${plan.slices.length} · ${slice.id} (${slice.title}) starting...`);
    // Worktree slices diff against the last verified checkpoint, never the current HEAD: a failed
    // slice may have left commits that --resume must not treat as already verified.
    const lastCheckpoint = state.sliceResults.filter((r) => completed.has(r.id) && r.checkpointCommit).at(-1)?.checkpointCommit;
    const sliceBase = worktreeRel !== null ? (lastCheckpoint ?? base) : base;
    const sections = sliceSection(plan, slice, i, progress);
    const last = i === plan.slices.length - 1;
    if (contract && !last) sections.implement.push("", ...contractSection(contract, false));
    const sliceTask = `${task}\n\nSlice ${slice.id}: ${slice.goal}`;
    const report = executeLoop(
      { ...opts, task: sliceTask, dryRun: false, base: sliceBase },
      {
        workdir,
        repoRoot,
        branch,
        worktreeRel,
        runId,
        verifyBase: sliceBase,
        implementExtra: sections.implement,
        reviewExtra: sections.review,
        sliceId: slice.id,
        promptPrefix: ` slice-${slice.id} `.trim(),
        sliceIndex: i + 1,
        sliceCount: plan.slices.length,
        contract: !last ? "deferred" : (contract ?? "none"),
      } satisfies LoopContext,
    );
    cycles.push(...report.cycles);
    let status = report.status;
    let exitCode = report.exitCode;
    let sliceReason = report.reason;
    const receipt = report.receipt;

    if (status === "passed") {
      const extraFailures = runExtraVerify(workdir, slice.verifyCommands);
      if (extraFailures.length > 0) {
        status = "circuit_breaker_tripped";
        exitCode = 1;
        sliceReason = extraFailures.join(" | ");
      }
    }

    const changedFiles = collectChanges(workdir, sliceBase).files.map((f) => f.path);
    let checkpointCommit: string | null = null;
    if (status === "passed" && worktreeRel !== null) checkpointCommit = checkpoint(workdir, slice);

    const result: SliceResult = {
      id: slice.id,
      title: slice.title,
      status,
      exitCode,
      cyclesUsed: report.cyclesUsed,
      reason: sliceReason,
      changedFiles,
      checkpointCommit,
      verifyStatus: receipt?.status ?? null,
      finishedAt: new Date().toISOString(),
    };
    state.sliceResults = [...state.sliceResults.filter((r) => r.id !== slice.id), result];
    sliceReports.push({ id: slice.id, title: slice.title, status, exitCode, cyclesUsed: report.cyclesUsed, reason: sliceReason, changedFiles, checkpointCommit, receipt, cycles: report.cycles });
    progressLine(opts, `slice ${i + 1}/${plan.slices.length} · ${slice.id} ${status} (${report.cyclesUsed} cycle(s))`);
    progress += progressEntry(slice, result, reviewNotes(report));
    writeBoth(roots, PROGRESS_PATH, progress);
    lastReceipt = receipt ?? lastReceipt;

    if (status === "passed") {
      completed.add(slice.id);
      if (!state.completedSlices.includes(slice.id)) state.completedSlices.push(slice.id);
      saveState();
      continue;
    }
    state.failedSliceId = slice.id;
    state.status = status;
    saveState();
    finalStatus = status;
    finalExit = exitCode;
    finalReason = ` slice ${slice.id} (${slice.title}) failed: ${sliceReason}. Resume with "sev run --resume". `.trim();
    break;
  }

  if (finalStatus === "passed") {
    state.status = "passed";
    saveState();
    finalReason = ` all ${plan.slices.length} slice(s) verified and approved${resume ? " (resumed)" : ""} `.trim();
  }

  const pc: PlannedContext = { plan, planPath, reason, resumed: resume !== null, state, workdir, branch, worktreeRel, runId };
  const agg = aggregate({ ...opts, task, base }, repoRoot, cfg, pc, startedAt, sliceReports, { status: finalStatus, exitCode: finalExit, reason: finalReason, receipt: lastReceipt }, cycles);
  if (architect && agg.planning) agg.planning.architect = architect;
  finishReports(repoRoot, workdir, agg, writeReports);
  return agg;
}

export function resolveStateFile(cwd: string, resume: boolean | string): { file: string; dir: string } {
  let repoRoot: string;
  try {
    repoRoot = findRepoRoot(cwd);
  } catch {
    repoRoot = cwd;
  }
  if (resume === true || resume === "") {
    const main = path.join(repoRoot, STATE_PATH);
    if (existsSync(main)) return { file: main, dir: repoRoot };
    return { file: path.join(cwd, STATE_PATH), dir: cwd };
  }
  const target = path.resolve(cwd, resume as string);
  if (existsSync(target) && statSync(target).isDirectory()) {
    const a = path.join(target, STATE_PATH);
    const b = path.join(target, "state.json");
    if (existsSync(a) || !existsSync(b)) return { file: a, dir: target };
    return { file: b, dir: path.dirname(target) };
  }
  const parent = path.dirname(target);
  return { file: target, dir: path.basename(parent) === ".workflow" ? path.dirname(parent) : parent };
}

export function loadState(file: string): RunState {
  if (!existsSync(file)) throw new RunError(` no run state found at ${file}. Run a planned task first. `.trim());
  let parsed: unknown;
  try {
    parsed = readJson<unknown>(file);
  } catch (err) {
    throw new RunError(` cannot read state ${file}: ${(err as Error).message} `.trim());
  }
  const s = parsed as Partial<RunState>;
  if (!s || typeof s !== "object" || typeof s.runId !== "string" || !Array.isArray(s.completedSlices)) {
    throw new RunError(` invalid state file ${file} `.trim());
  }
  return {
    version: 1,
    runId: s.runId,
    task: s.task ?? "",
    planPath: s.planPath ?? PLAN_PATH,
    worktreePath: s.worktreePath ?? null,
    branch: s.branch ?? null,
    status: s.status ?? "running",
    completedSlices: s.completedSlices,
    failedSliceId: s.failedSliceId ?? null,
    sliceResults: s.sliceResults ?? [],
    base: s.base ?? null,
    startedAt: s.startedAt ?? new Date().toISOString(),
    updatedAt: s.updatedAt ?? new Date().toISOString(),
  };
}

export function resumePlannedRun(opts: RunOptions, writeReports: (roots: string[], report: RunReport) => void): RunReport {
  const { file, dir } = resolveStateFile(opts.cwd, opts.resume ?? true);
  const state = loadState(file);
  // The state dir is the checkout that owns .workflow/state.json (main checkout or a worktree).
  let repoRoot: string;
  try {
    repoRoot = findRepoRoot(dir);
  } catch {
    repoRoot = dir;
  }
  const cfg = loadConfig(repoRoot);
  if (state.status === "passed" && state.failedSliceId === null) {
    // Still re-enter: completed slices are skipped, nothing re-runs.
  }
  return runPlanned({ ...opts, task: opts.task || state.task, cwd: repoRoot }, repoRoot, cfg, { state, stateDir: dir }, "resume from " + rel(repoRoot, file), writeReports);
}
