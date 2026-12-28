import { randomBytes } from "node:crypto";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  autoSpecialistsEnabled,
  loadConfig,
  type PhaseRouting,
  type ReviewRole,
  type RiskLevelName,
  type RunnerConfig,
  type WorkflowConfig,
} from "./config.js";
import { collectChanges, findRepoRoot, git, headCommit, pinBase, withGitLock } from "./git.js";
import { ensureGitignore } from "./init.js";
import { agentEnv, appendExtraArgs, invokeAdapter, parseReviewVerdict, resolveAdapterCommand, reviewedBySameModel, type ReviewVerdict } from "./adapters.js";
import { verify, type Receipt } from "./verify.js";
import { createPlan, loadPlanFile, shouldPlanTask, type Plan, type PlanSlice } from "./plan.js";
import { specialistSection, specialistTriggers } from "./specialists.js";
import { resumePlannedRun as resumePlanned, runPlanned as runPlannedSlices } from "./slices.js";
import { customSpecialistSection, customSpecialistTriggers } from "./specialists.js";
import type { CustomSpecialist, NotifyMode } from "./config.js";
import { approvalReasons, criteriaLines, readLocked, writeDraft, writeLocked, type LockedContract } from "./contract.js";
import { notifyCompletion, type NotificationResult } from "./notify.js";
import { appendTelemetry, type TelemetryPhase } from "./telemetry.js";
import { openPr, type OpenPrResult } from "./open-pr.js";

export type RunStatus = "passed" | "needs_human_approval" | "circuit_breaker_tripped" | "dry_run" | "error";

export interface RunOptions {
  cwd: string;
  task: string;
  adapter?: string;
  adapterCmd?: string;
  worktree?: boolean;
  maxCycles?: number;
  base?: string;
  previewUrl?: string;
  screenshots?: string[];
  ackHighRisk: boolean;
  dryRun: boolean;
  implementAdapter?: string;
  implementModel?: string;
  implementCmd?: string;
  reviewAdapter?: string;
  reviewModel?: string;
  reviewCmd?: string;
  /** true = --plan, false = --no-plan, undefined = execution.planMode. */
  plan?: boolean;
  planFile?: string;
  /** Resume a sliced run: true for the default state file, or a path to a state file/dir. */
  resume?: boolean | string;
  architectAdapter?: string;
  architectModel?: string;
  architectCmd?: string;
  /** Live progress sink (stderr). Undefined disables progress output. */
  progress?: (line: string) => void;
  notify?: NotifyMode;
  notifyUrl?: string;
  openPr?: boolean;
  prTitle?: string;
  prBase?: string;
  prDraft?: boolean;
  prPush?: boolean;
  ghCmd?: string;
  /** Set by run-parallel children: skip telemetry duplication? (kept for future use) */
  parallelChild?: boolean;
}

export interface ResolvedRoute {
  adapter: string;
  model: string | null;
  command: string;
  label: string;
  role?: string;
  /** Why an automatic specialist was added. */
  trigger?: string;
  /** Instructions for a custom specialist reviewer. */
  customInstructions?: string;
}

export interface RoutingPlan {
  implement: ResolvedRoute;
  review: ResolvedRoute;
  reviewPanel: ResolvedRoute[];
  reviewPanelMinRisk: RiskLevelName;
  /** True when --review-adapter or --review-cmd forces the single reviewer. */
  panelOverridden: boolean;
  autoSpecialists: boolean;
  architect?: ResolvedRoute;
}

export interface CycleRecord {
  cycle: number;
  /** Slice id when the run executed a plan. */
  slice?: string;
  implement: { exitCode: number | null; durationMs: number; costUsd: number | null; promptFile: string; stderrExcerpt?: string };
  verify: { exitCode: number; status: string; failures: string[] } | null;
  review: {
    exitCode: number | null;
    durationMs: number;
    verdict: ReviewVerdict;
    mode?: "single" | "panel";
    reviewers?: ReviewerRecord[];
    modifiedWorkingTree?: boolean;
  } | null;
}

export interface ReviewerRecord {
  label: string;
  adapter: string;
  model: string | null;
  exitCode: number | null;
  durationMs: number;
  costUsd: number | null;
  approved: boolean;
  criticalIssues: string[];
  summary: string;
  role?: string;
  nonBlockingNotes?: string[];
  custom?: boolean;
}

export interface SliceReport {
  id: string;
  title: string;
  status: RunStatus | "skipped";
  exitCode: number;
  cyclesUsed: number;
  reason: string;
  changedFiles: string[];
  checkpointCommit: string | null;
  receipt: Receipt | null;
  cycles: CycleRecord[];
}

export interface PlanningInfo {
  enabled: boolean;
  reason: string;
  planPath: string | null;
  resumed: boolean;
  statePath: string | null;
  slices: SliceReport[];
  /** Present when this run called the architect. */
  architect?: { adapter: string; model: string | null; durationMs: number; costUsd: number | null };
}

export interface RunReport {
  schemaVersion: 1;
  runId: string;
  task: string;
  status: RunStatus;
  exitCode: number;
  adapter: string;
  adapterCommand: string;
  startedAt: string;
  finishedAt: string;
  maxCycles: number;
  cyclesUsed: number;
  base: string | null;
  branch: string | null;
  workdir: string;
  worktree: string | null;
  reason: string;
  cycles: CycleRecord[];
  receipt: Receipt | null;
  routing: RoutingPlan | null;
  planning?: PlanningInfo | null;
  durationMs?: number;
  notification?: NotificationResult | null;
  prUrl?: string | null;
  openPr?: OpenPrResult | null;
}

export class RunError extends Error {}

const REPORT_JSON = ".workflow/run-report.json";
const REPORT_MD = ".workflow/run-report.md";

export function slugify(task: string): string {
  const s = task
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
    .replace(/-+$/g, "");
  return s || "task";
}

function readIfExists(file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

function clip(text: string, limit: number): string {
  return text.length <= limit ? text : text.slice(0, limit) + `\n... [truncated ${text.length - limit} chars]`;
}

/** Identity of a failure across cycles: timings and timestamps differ even when nothing else does. */
function failureKey(failures: string[]): string {
  return failures
    .join("\n")
    .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z?/g, "<time>")
    .replace(/\b(duration_ms:?\s*)[\d.]+/g, "$1<ms>")
    .replace(/\b\d+(\.\d+)?\s?(ms|s)\b/g, "<ms>");
}

export function summarizeVerifyFailures(receipt: Receipt): string[] {
  const out: string[] = [];
  for (const [name, guard] of Object.entries(receipt.guards)) {
    for (const v of guard.violations) out.push(`guard ${name}: ${v.file}: ${v.detail}`);
  }
  for (const c of receipt.commands) {
    if (c.exitCode !== 0) {
      const output = [c.stdout.trim(), c.stderr.trim()].filter(Boolean).join("\n");
      out.push(`verify command \`${c.command}\` exited ${c.exitCode ?? "null"}${output ? `:\n${clip(output, 3000)}` : ""}`);
    }
  }
  for (const c of receipt.contract?.criteria ?? []) {
    if (c.status === "failed") out.push(`acceptance criterion "${c.id}" is not met: ${c.statement}\n\`${c.command}\` exited ${c.exitCode ?? "null"}${c.output ? `:\n${c.output}` : ""}`);
  }
  for (const c of receipt.e2e?.commands ?? []) {
    if (c.exitCode !== 0) {
      const output = [c.stdout.trim(), c.stderr.trim()].filter(Boolean).join("\n");
      out.push(`e2e command \`${c.command}\` exited ${c.exitCode ?? "null"}${output ? `:\n${clip(output, 3000)}` : ""}`);
    }
  }
  return out;
}

/**
 * The contract locked in the checkout, when it belongs to this task. One locked by hand covers
 * whatever is run next in the checkout, except the independent tasks of run-parallel.
 */
export function contractForTask(root: string, task: string): LockedContract | null {
  const locked = readLocked(root);
  if (!locked) return null;
  return locked.contract.task === task || (locked.source === "manual" && !process.env.AW_PARALLEL_CHILD) ? locked : null;
}

export function approvalRequest(locked: LockedContract, cfg: WorkflowConfig, repoRoot: string, workdir: string): string | null {
  const reasons = approvalReasons(locked, cfg.acceptance.approvalMinRisk);
  if (reasons.length === 0) return null;
  const where = path.relative(repoRoot, workdir);
  return `the acceptance contract needs human approval before implementation: ${reasons.join("; ")}. Review ${path.join(where, ".workflow/acceptance.json")} and run "sev contract --approve${where ? ` --cwd ${where}` : ""}"`;
}

/** Tell the implementer what will be checked. The runner evaluates its own copy. */
export function contractSection(locked: LockedContract, final: boolean): string[] {
  return [
    "## Acceptance contract (frozen; do not edit .workflow/acceptance.json)",
    final ? "The runner checks every criterion after you finish:" : "The runner checks these after the last slice:",
    ...criteriaLines(locked.contract),
  ];
}

function implementPrompt(workdir: string, task: string, cycle: number, maxCycles: number, failures: string[], base: string | undefined, extra: string[] = []): string {
  const agents = readIfExists(path.join(workdir, "AGENTS.md"));
  const lines = [
    "# sev: implement phase",
    "",
    `Cycle ${cycle} of ${maxCycles}. Work autonomously in this directory: ${workdir}`,
    "Do not ask for approval. Decide, record assumptions, and finish the task.",
    "",
    "## Goal",
    task,
    "",
    "## Repository rules (AGENTS.md)",
    agents.trim() || "(AGENTS.md not found)",
    "",
    "## Instructions",
    "- Implement the goal with the smallest correct change.",
    "- Prefer a failing test or reproduction first (record it with `sev record-red --cmd '<cmd>'`).",
    "- Do not delete, skip, or weaken tests, and do not touch protected paths.",
    `- The runner executes \`sev verify${base ? ` --base ${base}` : ""}\` after you finish; you do not need to.`,
    "- Leave your changes in the working tree.",
  ];
  if (extra.length > 0) lines.push("", ...extra);
  if (failures.length > 0) {
    lines.push("", "## Failures from the previous cycle (fix these)", ...failures.map((f, i) => `${i + 1}. ${f}`));
  }
  return lines.join("\n") + "\n";
}

function reviewPrompt(workdir: string, task: string, receipt: Receipt, base: string | undefined, role: string = "general", extra: string[] = [], customInstructions?: string): string {
  const changes = collectChanges(workdir, base);
  let diff = changes.trackedDiff;
  for (const u of changes.untracked) {
    diff += `\n--- untracked file: ${u} ---\n` + clip(readIfExists(path.join(workdir, u)), 4000) + "\n";
  }
  return [
    "# sev: adversarial review phase",
    "",
    "You are a fresh reviewer. You did not write this change. Your job is to try to break it.",
    "Do not modify any files.",
    "",
    "## Goal",
    task,
    "",
    "## Check",
    "- Every part of the goal is implemented and covered by a check that would fail without the change.",
    "- Edge cases, error paths, and regressions in callers or public contracts.",
    "- Tests were not deleted, skipped, or weakened; the receipt status is passed.",
    "",
    ...(receipt.contract
      ? ["- Acceptance contract (in the receipt): for each criterion, confirm that its evidence really proves the statement. A trivial, hard-coded, or unrelated check is a critical issue. baselineOutput shows how it failed on the old code: a missing file, dependency, or build step there, or a typo, is not evidence.", ""]
      : []),
    ...(extra.length > 0 ? [...extra, ""] : []),
    ...(customInstructions !== undefined ? customSpecialistSection(role, customInstructions) : specialistSection(role as ReviewRole, workdir)),
    "## Verification receipt (.workflow/last-receipt.json)",
    "```json",
    JSON.stringify(receipt, null, 2),
    "```",
    "",
    "## Diff",
    "```diff",
    clip(diff, 60000),
    "```",
    "",
    "## Output",
    "End your response with exactly one JSON object, optionally in a ```json fence:",
    '{ "approved": boolean, "criticalIssues": string[], "nonBlockingNotes": string[], "summary": string }',
    "Set approved to true only if there are no critical issues.",
    "",
  ].join("\n");
}

export function writeReports(roots: string[], report: RunReport): void {
  const md = formatRunReport(report);
  for (const r of roots) {
    mkdirSync(path.join(r, ".workflow"), { recursive: true });
    writeFileSync(path.join(r, REPORT_JSON), JSON.stringify(report, null, 2) + "\n");
    writeFileSync(path.join(r, REPORT_MD), md);
  }
}

export function formatRunReport(report: RunReport): string {
  const lines: string[] = [];
  lines.push(`# sev run report`, "");
  lines.push(`- Status: **${report.status}** (exit ${report.exitCode})`);
  lines.push(`- Task: ${report.task}`);
  lines.push(`- Run: ${report.runId}`);
  lines.push(`- Adapter: ${report.adapter}`);
  if (report.routing) {
    lines.push(`- Implement routing: ${describeRoute(report.routing.implement)}`);
    lines.push(`- Review routing: ${describeRoute(report.routing.review)}`);
    if (report.routing.reviewPanel.length > 0) {
      lines.push(`- Review panel (risk >= ${report.routing.reviewPanelMinRisk}): ${report.routing.reviewPanel.map((r) => `${r.label}=${r.adapter}${r.model ? `/${r.model}` : ""}`).join(", ")}`);
    }
  }
  lines.push(`- Cycles: ${report.cyclesUsed} / ${report.maxCycles}`);
  if (report.branch) lines.push(`- Branch: \`${report.branch}\``);
  if (report.worktree) lines.push(`- Worktree: \`${report.worktree}\``);
  lines.push(`- Reason: ${report.reason}`);
  if (report.receipt) {
    lines.push(`- Last verify: ${report.receipt.status}, risk ${report.receipt.riskLevel}`);
  }
  const planning = report.planning;
  if (planning?.enabled) {
    lines.push(`- Planning: ${planning.reason}${planning.resumed ? " (resumed)" : ""}`);
    if (planning.planPath) lines.push(`- Plan: \`${planning.planPath}\``);
    if (planning.statePath) lines.push(`- State: \`${planning.statePath}\``);
    lines.push("", "## Slices", "");
    for (const s of planning.slices) {
      lines.push(`- \`${s.id}\` ${s.title}: **${s.status}** (${s.cyclesUsed} cycle(s)${s.checkpointCommit ? `, checkpoint ${s.checkpointCommit.slice(0, 10)}` : ""})`);
      if (s.changedFiles.length > 0) lines.push(`  - changed: ${s.changedFiles.join(", ")}`);
      if (s.status !== "passed" && s.status !== "skipped") lines.push(`  - ${s.reason}`);
    }
  }
  if (report.durationMs !== undefined) lines.push(`- Duration: ${report.durationMs}ms`);
  if (report.openPr) {
    const pr = report.openPr;
    lines.push(`- Pull request: ${pr.status}${pr.prUrl ? ` ${pr.prUrl}` : ""}${pr.draft ? " (draft)" : ""} on \`${pr.branch}\`${pr.error ? ` — ${pr.error}` : ""}`);
  } else if (report.prUrl) {
    lines.push(`- Pull request: ${report.prUrl}`);
  }
  if (report.notification) lines.push(`- Notification (${report.notification.mode}): ${report.notification.status} — ${report.notification.detail}`);
  if (report.receipt?.contract) {
    lines.push(`- Acceptance contract${report.receipt.contract.approved ? " (approved)" : ""}:`);
    for (const c of report.receipt.contract.criteria) lines.push(`  - ${c.id}: ${c.status} — ${c.statement}`);
  }
  if (report.receipt?.affectedPackages) {
    const a = report.receipt.affectedPackages;
    lines.push(`- Monorepo scope: affected (${a.source}); ${a.reason}`);
  }
  if (report.receipt?.e2e?.ran) {
    const e = report.receipt.e2e;
    lines.push(`- E2E: ${e.ok ? "passed" : "failed"} (${e.commands.length} command(s))${e.screenshotPath ? `, screenshot \`${e.screenshotPath}\`` : ""}${e.previewUrl ? `, preview ${e.previewUrl}` : ""}`);
  }
  lines.push("", "## Cycles", "");
  for (const c of report.cycles) {
    lines.push(`### ${c.slice ? `Slice ${c.slice}, ` : ""}Cycle ${c.cycle}`, "");
    lines.push(`- implement: adapter exit ${c.implement.exitCode ?? "null"} in ${c.implement.durationMs}ms`);
    if (c.verify) {
      lines.push(`- verify: ${c.verify.status} (exit ${c.verify.exitCode})`);
      for (const f of c.verify.failures) lines.push(`  - ${f.replace(/\n/g, "\n    ")}`);
    }
    if (c.review) {
      const v = c.review.verdict;
      lines.push(`- review${c.review.mode === "panel" ? " panel" : ""}: ${v.approved ? "approved" : "rejected"}${v.summary ? ` — ${v.summary}` : ""}`);
      for (const r of c.review.reviewers ?? []) {
        lines.push(`  - ${r.label}: ${r.adapter}${r.model ? ` (model ${r.model})` : ""} → ${r.approved ? "approved" : "rejected"}${r.summary ? ` — ${r.summary}` : ""} [${r.role ?? "general"}]`);
        for (const issue of r.criticalIssues) lines.push(`    - critical: ${issue}`);
        for (const note of r.nonBlockingNotes ?? []) lines.push(`    - note: ${note}`);
      }
      if (!c.review.reviewers) for (const issue of v.criticalIssues) lines.push(`  - ${issue}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}


const RISK_ORDER: Record<RiskLevelName, number> = { low: 0, medium: 1, high: 2 };

function firstDefined<T>(...values: (T | undefined)[]): T | undefined {
  for (const v of values) if (v !== undefined) return v;
  return undefined;
}

/**
 * Resolution order: phase CLI flag > global --adapter/--adapter-cmd >
 * phase config (runner.implement / runner.review) > global runner.adapter / runner.adapterCmd.
 */
function resolvePhase(
  phase: "implement" | "review",
  opts: RunOptions,
  runner: RunnerConfig,
  phaseCli: { adapter?: string; model?: string; cmd?: string },
  label: string,
): ResolvedRoute {
  const phaseCfg: PhaseRouting = (phase === "implement" ? runner.implement : runner.review) ?? {};
  const adapter = firstDefined(phaseCli.adapter, opts.adapter, phaseCfg.adapter, runner.adapter) ?? "claude";
  const model = firstDefined(phaseCli.model, phaseCfg.model);
  const cmd = firstDefined(phaseCli.cmd, opts.adapterCmd, phaseCfg.adapterCmd);
  const command = appendExtraArgs(resolveAdapterCommand(adapter, cmd, runner.adapterCmd, model), phaseCfg.extraArgs);
  return { adapter, model: model ?? null, command, label };
}

function resolvePanelMember(member: NonNullable<RunnerConfig["reviewPanel"]>[number], index: number, runner: RunnerConfig): ResolvedRoute {
  const command = appendExtraArgs(resolveAdapterCommand(member.adapter, member.adapterCmd, runner.adapterCmd, member.model), member.extraArgs);
  return { adapter: member.adapter, model: member.model ?? null, command, label: member.label ?? `reviewer-${index + 1}`, role: member.role ?? "general" };
}

export function resolveRouting(opts: RunOptions, runner: RunnerConfig, execution?: WorkflowConfig["execution"]): RoutingPlan {
  if (execution?.defaultAdapter) runner = { ...runner, adapter: execution.defaultAdapter };
  const implement = resolvePhase(
    "implement",
    opts,
    runner,
    { adapter: opts.implementAdapter, model: opts.implementModel, cmd: opts.implementCmd },
    "implement",
  );
  const review = resolvePhase(
    "review",
    opts,
    runner,
    { adapter: opts.reviewAdapter, model: opts.reviewModel, cmd: opts.reviewCmd },
    "review",
  );
  const panelOverridden = opts.reviewAdapter !== undefined || opts.reviewCmd !== undefined;
  const reviewPanel = panelOverridden ? [] : (runner.reviewPanel ?? []).map((m, i) => resolvePanelMember(m, i, runner));
  return { implement, review, reviewPanel, reviewPanelMinRisk: runner.reviewPanelMinRisk, panelOverridden, autoSpecialists: autoSpecialistsEnabled(runner) };
}

/**
 * Reviewers for one cycle. The configured panel (or single reviewer) is kept; when auto specialists
 * are enabled and the panel is active (or no panel is configured but autoSpecialists is explicit),
 * risk-driven specialists are appended unless that role is already present.
 */
export function selectReviewers(plan: RoutingPlan, receipt: Receipt, diffChars: number, custom?: { specialists: CustomSpecialist[]; runner: RunnerConfig }): { reviewers: ResolvedRoute[]; panel: boolean } {
  const active = panelActiveFor(plan, receipt.riskLevel);
  const base: ResolvedRoute[] = active ? plan.reviewPanel.map((r) => ({ ...r, role: r.role ?? "general" })) : [{ ...plan.review, label: "review", role: "general" }];
  const panelConfigured = plan.reviewPanel.length > 0;
  const autoAllowed = plan.autoSpecialists && !plan.panelOverridden && (panelConfigured ? active : true);
  if (!autoAllowed) return withCustomSpecialists(plan, receipt, base, active, custom);
  const roles = new Set(base.map((r) => r.role ?? "general"));
  const added: ResolvedRoute[] = [];
  for (const t of specialistTriggers({ changedFiles: receipt.changedFiles.map((f) => f.path), riskLevel: receipt.riskLevel, diffChars })) {
    if (roles.has(t.role)) continue;
    roles.add(t.role);
    added.push({ adapter: plan.review.adapter, model: plan.review.model, command: plan.review.command, label: `${t.role}-specialist`, role: t.role, trigger: t.reason });
  }
  return withCustomSpecialists(plan, receipt, [...base, ...added], active || added.length > 0, custom);
}

function withCustomSpecialists(
  plan: RoutingPlan,
  receipt: Receipt,
  baseReviewers: ResolvedRoute[],
  panel: boolean,
  custom?: { specialists: CustomSpecialist[]; runner: RunnerConfig },
): { reviewers: ResolvedRoute[]; panel: boolean } {
  const reviewers = [...baseReviewers];
  // Custom specialists are explicit configuration: they join whenever their pathPatterns match,
  // including single-reviewer runs, regardless of autoSpecialists.
  let customAdded = 0;
  if (custom && custom.specialists.length > 0) {
    const changed = receipt.changedFiles.flatMap((f) => (f.oldPath ? [f.path, f.oldPath] : [f.path]));
    for (const t of customSpecialistTriggers(custom.specialists, changed)) {
      const cs = t.specialist;
      if (reviewers.some((r) => r.role === cs.name)) continue;
      const adapter = cs.adapter ?? plan.review.adapter;
      const model = cs.model ?? (cs.adapter && cs.adapter !== plan.review.adapter ? undefined : plan.review.model ?? undefined);
      const command = cs.adapter || cs.adapterCmd || cs.model
        ? resolveAdapterCommand(adapter, cs.adapterCmd ?? (adapter === custom.runner.adapter ? custom.runner.adapterCmd : undefined), custom.runner.adapterCmd, model)
        : plan.review.command;
      reviewers.push({ adapter, model: model ?? null, command, label: cs.name, role: cs.name, trigger: t.reason, customInstructions: cs.instructions });
      customAdded++;
    }
  }
  return { reviewers, panel: panel || customAdded > 0 };
}

export function panelActiveFor(plan: RoutingPlan, risk: RiskLevelName): boolean {
  return plan.reviewPanel.length > 0 && RISK_ORDER[risk] >= RISK_ORDER[plan.reviewPanelMinRisk];
}

function describeRoute(r: ResolvedRoute): string {
  return `${r.adapter}${r.model ? ` (model ${r.model})` : ""}: ${r.command}`;
}

/** Internal controls used by sliced (planned) runs. */
export interface LoopContext {
  /** Existing working directory (worktree or repo root) to reuse instead of creating one. */
  workdir: string;
  repoRoot: string;
  branch: string | null;
  worktreeRel: string | null;
  runId: string;
  /** Verify diff base override (e.g. the slice start commit). */
  verifyBase?: string;
  implementExtra?: string[];
  reviewExtra?: string[];
  sliceId?: string;
  promptPrefix?: string;
  /** Extra verify commands required by the slice. */
  extraVerifyCommands?: string[];
  sliceIndex?: number;
  sliceCount?: number;
  contract?: LockedContract | "deferred" | "none";
}

export function run(opts: RunOptions): RunReport {
  const report = runCore(opts);
  return finalizeRun(opts, report);
}

function runCore(opts: RunOptions): RunReport {
  if (opts.resume !== undefined && opts.resume !== false) return resumePlannedRun(opts);
  const repoRoot = findRepoRoot(opts.cwd);
  const cfg = loadConfig(repoRoot);
  if (opts.planFile !== undefined) return runPlanned(opts, repoRoot, cfg, null, "plan file " + opts.planFile);
  const triage = shouldPlanTask(opts.task, cfg, opts.plan);
  if (triage.plan) {
    progressLine(opts, `planning: ${triage.reason}`);
    return runPlanned(opts, repoRoot, cfg, null, triage.reason);
  }
  const report = executeLoop(opts);
  report.planning = { enabled: false, reason: triage.reason, planPath: null, resumed: false, statePath: null, slices: [] };
  return report;
}

function stamp(): string {
  const d = new Date();
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
}

export function progressLine(opts: RunOptions, text: string): void {
  if (!opts.progress) return;
  try {
    opts.progress(`[sev] ${stamp()} ${text}`);
  } catch {
    // progress output must never break a run
  }
}

function scopeLabel(ctx: LoopContext | undefined, cycle: number, maxCycles: number): string {
  const slice = ctx?.sliceIndex && ctx.sliceCount ? `slice ${ctx.sliceIndex}/${ctx.sliceCount} · ` : "";
  return `${slice}cycle ${cycle}/${maxCycles}`;
}

export function executeLoop(opts: RunOptions, ctx?: LoopContext): RunReport {
  const startedAt = new Date().toISOString();
  const repoRoot = ctx?.repoRoot ?? findRepoRoot(opts.cwd);
  const cfg = loadConfig(repoRoot);
  const routing = resolveRouting(opts, cfg.runner, cfg.execution);
  const adapter = routing.implement.adapter;
  const adapterCommand = routing.implement.command;
  const maxCycles = opts.maxCycles ?? cfg.maxFixCycles;
  if (!Number.isInteger(maxCycles) || maxCycles < 1) throw new RunError("--max-cycles must be a positive integer");
  const useWorktree = ctx ? ctx.worktreeRel !== null : (opts.worktree ?? cfg.execution.defaultWorktree ?? cfg.runner.useWorktree);

  const verifyBase = ctx?.verifyBase ?? pinBase(repoRoot, opts.base);

  const shortId = randomBytes(3).toString("hex");
  const runId = ctx?.runId ?? `${new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z")}-${shortId}`;

  let workdir = ctx?.workdir ?? repoRoot;
  let branch: string | null = ctx?.branch ?? null;
  let worktreeRel: string | null = ctx?.worktreeRel ?? null;

  if (opts.dryRun) {
    const report: RunReport = {
      schemaVersion: 1,
      runId,
      task: opts.task,
      status: "dry_run",
      exitCode: 0,
      adapter,
      adapterCommand,
      startedAt,
      finishedAt: new Date().toISOString(),
      maxCycles,
      cyclesUsed: 0,
      base: opts.base ?? null,
      branch: useWorktree ? `sev/${slugify(opts.task)}-${shortId}` : null,
      workdir: repoRoot,
      worktree: useWorktree ? `.workflow/worktrees/${runId}` : null,
      reason: "dry run: no adapter invoked and no files changed",
      cycles: [],
      receipt: null,
      routing,
    };
    return report;
  }

  const own = ctx ? null : contractForTask(repoRoot, opts.task);
  const contract = ctx ? (ctx.contract ?? "none") : (own ?? "none");
  const blocked = own ? approvalRequest(own, cfg, repoRoot, repoRoot) : null;

  if (useWorktree && !ctx && !blocked) {
    if (headCommit(repoRoot) === null) throw new RunError("--worktree requires at least one commit");
    ensureGitignore(repoRoot);
    branch = `sev/${slugify(opts.task)}-${shortId}`;
    worktreeRel = `.workflow/worktrees/${runId}`;
    const wtAbs = path.join(repoRoot, worktreeRel);
    mkdirSync(path.dirname(wtAbs), { recursive: true });
    withGitLock(repoRoot, () => git(repoRoot, ["worktree", "add", "-q", "-b", branch!, wtAbs, verifyBase]));

    // Carry uncommitted workflow setup into the worktree when the branch does not have it yet.
    for (const rel of ["workflow.config.json", "AGENTS.md"]) {
      const src = path.join(repoRoot, rel);
      const dest = path.join(wtAbs, rel);
      if (existsSync(src) && !existsSync(dest)) copyFileSync(src, dest);
    }
    const skillsSrc = path.join(repoRoot, ".workflow", "skills");
    if (existsSync(skillsSrc) && !existsSync(path.join(wtAbs, ".workflow", "skills"))) {
      mkdirSync(path.join(wtAbs, ".workflow"), { recursive: true });
      cpSync(skillsSrc, path.join(wtAbs, ".workflow", "skills"), { recursive: true });
    }
    workdir = wtAbs;
    if (own) {
      writeLocked(workdir, own);
      writeDraft(workdir, own.contract);
    }
  }

  const promptDir = path.join(workdir, ".workflow", "prompts", ctx?.promptPrefix ? `${runId}-${ctx.promptPrefix}` : runId);
  mkdirSync(promptDir, { recursive: true });
  const receiptFile = path.join(workdir, ".workflow", "last-receipt.json");

  const cycles: CycleRecord[] = [];
  let failures: string[] = [];
  let status: RunStatus = "circuit_breaker_tripped";
  let exitCode = 1;
  let reason = "";
  let lastReceipt: Receipt | null = null;
  if (blocked) {
    status = "needs_human_approval";
    exitCode = 3;
    reason = `${blocked}, then run the task again.`;
  }
  const contractExtra = typeof contract === "string" ? [] : contractSection(contract, true);

  if (!blocked) {
    const withheld = new Set([routing.implement, routing.review, ...routing.reviewPanel].flatMap((x) => agentEnv(process.env, x.adapter, cfg.runner.passEnv).withheld));
    if (withheld.size > 0) progressLine(opts, `withheld from agents: ${[...withheld].join(", ")} (allow with runner.passEnv)`);
    if (reviewedBySameModel(routing.implement, [routing.review, ...routing.reviewPanel])) progressLine(opts, "the reviewer uses the same model as the implementer; set runner.review to another one for an independent opinion");
  }

  const seenFailures = new Map<string, number>();
  let repeated = "";
  for (let cycle = 1; cycle <= maxCycles && !blocked; cycle++) {
    if (failures.length > 0) {
      const key = failureKey(failures);
      const first = seenFailures.get(key);
      if (first !== undefined) {
        repeated = `stopped early: cycle ${cycle - 1} failed exactly like cycle ${first}`;
        break;
      }
      seenFailures.set(key, cycle - 1);
    }
    const implPrompt = implementPrompt(workdir, opts.task, cycle, maxCycles, failures, verifyBase, [...(ctx?.implementExtra ?? []), ...(ctx?.implementExtra && contractExtra.length > 0 ? [""] : []), ...contractExtra]);
    const implPromptFile = path.join(promptDir, `cycle-${cycle}-implement.md`);
    writeFileSync(implPromptFile, implPrompt);
    const scope = scopeLabel(ctx, cycle, maxCycles);
    progressLine(opts, `${scope} · implement (${routing.implement.adapter}${routing.implement.model ? "/" + routing.implement.model : ""})...`);
    const impl = invokeAdapter({
      command: adapterCommand,
      cwd: workdir,
      prompt: implPrompt,
      promptFile: implPromptFile,
      phase: "implement",
      cycle,
      task: opts.task,
      receiptFile,
      timeoutMs: cfg.runner.timeoutMs,
      model: routing.implement.model ?? undefined,
      adapter: routing.implement.adapter,
      passEnv: cfg.runner.passEnv,
    });
    const record: CycleRecord = {
      cycle,
      ...(ctx?.sliceId ? { slice: ctx.sliceId } : {}),
      implement: {
        exitCode: impl.exitCode,
        durationMs: impl.durationMs,
        costUsd: impl.costUsd,
        promptFile: path.relative(workdir, implPromptFile).split(path.sep).join("/"),
        ...(impl.exitCode !== 0 ? { stderrExcerpt: clip(impl.stderr.trim(), 1000) } : {}),
      },
      verify: null,
      review: null,
    };
    cycles.push(record);
    progressLine(opts, `${scope} · implement finished (exit ${impl.exitCode ?? "null"}, ${impl.durationMs}ms)`);

    if (impl.exitCode !== 0 || impl.timedOut) {
      const implFail = `implement adapter ${impl.timedOut ? "timed out" : `exited ${impl.exitCode ?? "null"}`}${impl.stderr.trim() ? `: ${clip(impl.stderr.trim(), 800)}` : ""}`;
      failures = [implFail];
      progressLine(opts, `${scope} · implement failed (${impl.timedOut ? "timeout" : `exit ${impl.exitCode ?? "null"}`}); skipping verify`);
      continue;
    }

    const verifyStart = Date.now();
    let v = verify({
      cwd: workdir,
      base: verifyBase,
      ackHighRisk: opts.ackHighRisk,
      previewUrl: opts.previewUrl,
      screenshots: opts.screenshots,
      contract,
    });
    lastReceipt = v.receipt;
    const vFailures = v.exitCode === 0 ? [] : summarizeVerifyFailures(v.receipt);
    const emptyDiff = v.receipt.changedFiles.length === 0;
    if (emptyDiff) {
      vFailures.unshift("implement phase produced no code changes");
    }
    record.verify = {
      exitCode: emptyDiff && v.exitCode === 0 ? 1 : v.exitCode,
      status: emptyDiff && v.exitCode === 0 ? "empty_diff" : v.receipt.status,
      failures: vFailures,
    };
    progressLine(
      opts,
      `${scope} · verify ${record.verify.exitCode === 0 ? "passed" : `failed (${record.verify.status}, exit ${record.verify.exitCode})`} (${Date.now() - verifyStart}ms)`,
    );

    // Manual criteria wait for a person, but only after the review below has approved the change.
    const awaitingConfirmation = v.receipt.status === "needs_confirmation";
    if (v.exitCode === 3 && !awaitingConfirmation) {
      status = "needs_human_approval";
      exitCode = 3;
      reason =
        v.receipt.status === "contract_unapproved"
          ? `the acceptance contract needs human approval: ${v.receipt.contract!.approvalReasons.join("; ")}`
          : `verify reported a high-risk change: ${v.receipt.riskReasons.join("; ")}`;
      break;
    }
    if ((v.exitCode !== 0 && !awaitingConfirmation) || emptyDiff) {
      failures = vFailures;
      continue;
    }

    const selection = selectReviewers(routing, v.receipt, collectChanges(workdir, verifyBase).trackedDiff.length, { specialists: cfg.customSpecialists, runner: cfg.runner });
    const usePanel = selection.panel;
    const reviewers: ResolvedRoute[] = selection.reviewers;
    const reviewerRecords: ReviewerRecord[] = [];

    for (let i = 0; i < reviewers.length; i++) {
      const route = reviewers[i]!;
      const suffix = usePanel ? `-review-${i + 1}` : "-review";
      const role = route.role ?? "general";
      const revPrompt = reviewPrompt(workdir, opts.task, v.receipt, verifyBase, role, ctx?.reviewExtra ?? [], route.customInstructions);
      const revPromptFile = path.join(promptDir, `cycle-${cycle}${suffix}.md`);
      writeFileSync(revPromptFile, revPrompt);
      progressLine(opts, `${scope} · review ${route.label} [${role}] (${route.adapter}${route.model ? "/" + route.model : ""})...`);
      // Each reviewer is a separate process, so each one starts from a fresh context.
      const rev = invokeAdapter({
        command: route.command,
        cwd: workdir,
        prompt: revPrompt,
        promptFile: revPromptFile,
        phase: "review",
        cycle,
        task: opts.task,
        receiptFile,
        timeoutMs: cfg.runner.timeoutMs,
        model: route.model ?? undefined,
        reviewer: route.label,
        adapter: route.adapter,
        role,
        passEnv: cfg.runner.passEnv,
      });
      const rv = parseReviewVerdict(rev.stdout);
      if (rev.exitCode !== 0 && rv.approved) {
        rv.approved = false;
        rv.criticalIssues.push(`review adapter exited ${rev.exitCode ?? "null"}`);
      }
      if (rv.approved && rv.criticalIssues.length > 0) rv.approved = false;
      reviewerRecords.push({
        label: route.label,
        adapter: route.adapter,
        model: route.model,
        exitCode: rev.exitCode,
        durationMs: rev.durationMs,
        costUsd: rev.costUsd,
        approved: rv.approved,
        criticalIssues: rv.criticalIssues,
        summary: rv.summary,
        role,
        nonBlockingNotes: rv.nonBlockingNotes ?? [],
        ...(route.customInstructions !== undefined ? { custom: true } : {}),
      });
      progressLine(opts, `${scope} · review ${route.label} ${rv.approved ? "approved" : "rejected"} (${rev.durationMs}ms)`);
    }

    const allApproved = reviewerRecords.every((r) => r.approved && r.criticalIssues.length === 0);
    const mergedIssues = usePanel
      ? reviewerRecords.flatMap((r) =>
          r.approved && r.criticalIssues.length === 0
            ? []
            : (r.criticalIssues.length > 0 ? r.criticalIssues : ["rejected without listed issues"]).map((issue) => `[${r.label}] ${issue}`),
        )
      : reviewerRecords[0]!.criticalIssues;
    const verdict: ReviewVerdict = {
      approved: allApproved,
      criticalIssues: mergedIssues,
      summary: usePanel
        ? `panel: ${reviewerRecords.filter((r) => r.approved).length}/${reviewerRecords.length} approved`
        : reviewerRecords[0]!.summary,
      parsed: true,
      nonBlockingNotes: reviewerRecords.flatMap((r) => r.nonBlockingNotes ?? []),
    };
    record.review = {
      exitCode: reviewerRecords.every((r) => r.exitCode === 0) ? 0 : (reviewerRecords.find((r) => r.exitCode !== 0)?.exitCode ?? null),
      durationMs: reviewerRecords.reduce((sum, r) => sum + r.durationMs, 0),
      verdict,
      mode: usePanel ? "panel" : "single",
      reviewers: reviewerRecords,
    };

    // The reviewer must never modify code; any working-tree change during review rejects the cycle.
    const after = collectChanges(workdir, verifyBase).diffSha256;
    if (after !== v.receipt.diffSha256) {
      const tamperIssue = "review phase modified the working tree (violates separation of builder and reviewer)";
      verdict.approved = false;
      verdict.criticalIssues = [tamperIssue, ...verdict.criticalIssues];
      verdict.summary = `rejected: ${tamperIssue}`;
      record.review.modifiedWorkingTree = true;
      progressLine(opts, `${scope} · review rejected: working tree modified during review`);
    }
    if (verdict.approved && verdict.criticalIssues.length === 0) {
      if (awaitingConfirmation) {
        const pending = v.receipt.contract!.criteria.filter((c) => c.status === "needs_confirmation");
        status = "needs_human_approval";
        exitCode = 3;
        reason = `verified and approved by review; a person still has to check: ${pending.map((c) => `${c.id} (${c.manual})`).join("; ")}. Then run "sev verify ${pending.map((c) => `--confirm ${c.id}`).join(" ")}" in ${workdir}`;
        break;
      }
      status = "passed";
      exitCode = 0;
      reason = `verified and approved by adversarial review on cycle ${cycle}`;
      break;
    }
    failures = verdict.criticalIssues.length > 0 ? verdict.criticalIssues.map((i) => `review: ${i}`) : ["review: rejected without listed issues"];
  }

  // Agents share this repository: put back the contract that was enforced, in case one replaced it.
  if (typeof contract !== "string") {
    writeLocked(workdir, contract);
    writeDraft(workdir, contract.contract);
  }

  if (status === "circuit_breaker_tripped") {
    exitCode = 1;
    reason = `circuit breaker tripped after ${cycles.length} cycle(s)${repeated ? `; ${repeated}` : ""}; last failures: ${failures.join(" | ") || "none"}`;
  }

  const report: RunReport = {
    schemaVersion: 1,
    runId,
    task: opts.task,
    status,
    exitCode,
    adapter,
    adapterCommand,
    startedAt,
    finishedAt: new Date().toISOString(),
    maxCycles,
    cyclesUsed: cycles.length,
    base: verifyBase,
    branch,
    workdir,
    worktree: worktreeRel,
    reason: clip(reason, 4000),
    cycles,
    receipt: lastReceipt,
    routing,
  };

  const roots = workdir === repoRoot ? [repoRoot] : [workdir, repoRoot];
  writeReports(roots, report);
  if (workdir !== repoRoot && existsSync(receiptFile)) {
    mkdirSync(path.join(repoRoot, ".workflow"), { recursive: true });
    copyFileSync(receiptFile, path.join(repoRoot, ".workflow", "last-receipt.json"));
  }
  return report;
}


function runPlanned(opts: RunOptions, repoRoot: string, cfg: WorkflowConfig, resume: null, reason: string): RunReport {
  return runPlannedSlices(opts, repoRoot, cfg, resume, reason, writeReports);
}

function resumePlannedRun(opts: RunOptions): RunReport {
  return resumePlanned(opts, writeReports);
}

function currentBranchOrNull(dir: string): string | null {
  try {
    const res = git(dir, ["rev-parse", "--abbrev-ref", "HEAD"], true);
    const name = res.stdout.toString().trim();
    return res.code === 0 && name && name !== "HEAD" ? name : null;
  } catch {
    return null;
  }
}

function guardViolationsOf(receipt: Receipt | null): string[] {
  if (!receipt) return [];
  const out = new Set<string>();
  for (const [name, g] of Object.entries(receipt.guards)) if (!g.ok) out.add(name);
  return [...out];
}

function phasesOf(report: RunReport): TelemetryPhase[] {
  const phases: TelemetryPhase[] = [];
  const routing = report.routing;
  const architect = report.planning?.architect;
  if (architect) phases.push({ phase: "architect", ...architect });
  for (const c of report.cycles) {
    phases.push({
      phase: "implement",
      adapter: routing?.implement.adapter ?? report.adapter,
      model: routing?.implement.model ?? null,
      durationMs: c.implement.durationMs,
      costUsd: c.implement.costUsd,
      ...(c.slice ? { slice: c.slice } : {}),
    });
    for (const rv of c.review?.reviewers ?? []) {
      phases.push({
        phase: "review",
        adapter: rv.adapter,
        model: rv.model,
        durationMs: rv.durationMs,
        costUsd: rv.costUsd,
        role: rv.role ?? "general",
        ...(c.slice ? { slice: c.slice } : {}),
      });
    }
  }
  return phases;
}

/** After a run: open PR (only on success), notify, record telemetry, and rewrite reports with the extra fields. */
function finalizeRun(opts: RunOptions, report: RunReport): RunReport {
  if (report.status === "dry_run") return report;
  let repoRoot: string;
  try {
    repoRoot = findRepoRoot(opts.cwd);
  } catch {
    repoRoot = opts.cwd;
  }
  let cfgNotify: NotifyMode = "none";
  let cfgUrl: string | undefined;
  try {
    const cfg = loadConfig(repoRoot);
    cfgNotify = cfg.execution.notify ?? "none";
    cfgUrl = cfg.execution.notifyWebhookUrl;
  } catch {
    // keep defaults
  }
  const durationMs = Math.max(0, Date.parse(report.finishedAt) - Date.parse(report.startedAt));
  report.durationMs = durationMs;

  if (opts.openPr) {
    if (report.exitCode === 0 && report.status === "passed") {
      progressLine(opts, "open-pr: pushing branch and creating pull request...");
      const workdir = report.worktree ? path.join(repoRoot, report.worktree) : repoRoot;
      try {
        const pr = openPr({
          cwd: repoRoot,
          workdir: existsSync(workdir) ? workdir : repoRoot,
          branch: report.branch ?? currentBranchOrNull(existsSync(workdir) ? workdir : repoRoot) ?? undefined,
          title: opts.prTitle ?? report.task.split("\n")[0],
          base: opts.prBase,
          draft: opts.prDraft,
          push: opts.prPush,
          ghCmd: opts.ghCmd,
        });
        report.openPr = pr;
        report.prUrl = pr.prUrl;
        progressLine(opts, pr.status === "created" ? `open-pr: created ${pr.prUrl ?? "(url not reported)"}` : `open-pr: ${pr.status}${pr.error ? " - " + pr.error : ""}`);
      } catch (err) {
        report.openPr = null;
        report.prUrl = null;
        report.reason += ` | open-pr failed: ${(err as Error).message}`;
        progressLine(opts, `open-pr: failed - ${(err as Error).message}`);
      }
    } else {
      progressLine(opts, `open-pr: skipped because the run did not pass (exit ${report.exitCode})`);
    }
  }

  const mode = opts.notify ?? cfgNotify;
  if (mode !== "none") {
    const res = notifyCompletion(mode, opts.notifyUrl ?? cfgUrl, {
      runId: report.runId,
      status: report.status,
      task: report.task,
      branch: report.branch,
      durationMs,
      cyclesUsed: report.cyclesUsed,
      prUrl: report.prUrl ?? null,
    });
    report.notification = res;
    progressLine(opts, `notification (${res.mode}): ${res.status} - ${res.detail}`);
  } else {
    report.notification = null;
  }
  if (report.prUrl === undefined) report.prUrl = null;

  appendTelemetry(repoRoot, {
    runId: report.runId,
    timestamp: report.finishedAt,
    status: report.status,
    exitCode: report.exitCode,
    durationMs,
    cyclesUsed: report.cyclesUsed,
    slicesCount: report.planning?.enabled ? report.planning.slices.length : 0,
    riskLevel: report.receipt?.riskLevel ?? null,
    guardViolations: guardViolationsOf(report.receipt),
    phases: phasesOf(report),
    ...(report.prUrl ? { prUrl: report.prUrl } : {}),
    task: report.task,
  });

  progressLine(opts, `run ${report.status} (exit ${report.exitCode}) in ${durationMs}ms, ${report.cyclesUsed} cycle(s)`);

  const roots = report.workdir === repoRoot || !existsSync(report.workdir) ? [repoRoot] : [report.workdir, repoRoot];
  try {
    writeReports(roots, report);
  } catch {
    // reports are best-effort here
  }
  return report;
}
