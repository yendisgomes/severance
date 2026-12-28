import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { appendExtraArgs, invokeAdapter, jsonCandidates, resolveAdapterCommand } from "./adapters.js";
import { loadConfig, type PlanMode, type WorkflowConfig } from "./config.js";
import { ContractError, criteriaLines, parseContract, type Contract } from "./contract.js";
import { findRepoRoot, git } from "./git.js";

export class PlanError extends Error {}

export const PLAN_PATH = ".workflow/plan.json";

export interface PlanSlice {
  id: string;
  title: string;
  goal: string;
  expectedFiles: string[];
  acceptanceCriteria: string[];
  verifyCommands?: string[];
}

export interface Plan {
  schemaVersion: 1;
  task: string;
  summary: string;
  architectureNotes: string[];
  slices: PlanSlice[];
  /** Acceptance contract proposed by the architect. */
  acceptance?: Contract;
  createdAt: string;
  architect?: { adapter: string; model: string | null; command: string };
}

export interface TriageResult {
  plan: boolean;
  reason: string;
}

const COMPLEX_KEYWORDS = [
  "architecture",
  "architectural",
  "redesign",
  "re-architect",
  "multi-module",
  "multiple modules",
  "across modules",
  "end-to-end",
  "end to end",
  "full-stack",
  "full stack",
  "subsystem",
  "microservice",
  "overhaul",
  "from scratch",
  "authentication system",
  "permission system",
];

/** Heuristic complexity check used by planMode "auto". */
export function assessComplexity(task: string): TriageResult {
  const text = task.trim();
  const reasons: string[] = [];
  if (text.length > 280) reasons.push(`long spec (${text.length} chars)`);
  const numbered = text.match(/(^|\n|;|\s)\d+[.)]\s+\S/g) ?? [];
  if (numbered.length >= 2) reasons.push(`${numbered.length} numbered steps`);
  const bullets = text.match(/(^|\n)\s*[-*]\s+\S/g) ?? [];
  if (bullets.length >= 3) reasons.push(`${bullets.length} bullet points`);
  const lower = text.toLowerCase();
  const hits = COMPLEX_KEYWORDS.filter((k) => new RegExp(`(^|[^a-z])${k.replace(/[-/\\^$*+?.()|[\]{}]/g, "\$&")}([^a-z]|$)`).test(lower));
  if (hits.length > 0) reasons.push(`keywords: ${hits.join(", ")}`);
  const sentences = text.split(/[.!?;\n]+/).map((s) => s.trim()).filter(Boolean);
  if (sentences.length >= 4) reasons.push(`${sentences.length} sentences/requirements`);
  const conjunctions = lower.match(/\b(and then|then|after that|afterwards|followed by)\b/g) ?? [];
  if (conjunctions.length >= 2) reasons.push("multiple sequential steps");
  if (reasons.length > 0) return { plan: true, reason: `complex task (${reasons.join("; ")})` };
  return { plan: false, reason: "simple task" };
}

/**
 * Decide whether the architect phase runs.
 * cliPlanFlag: true = --plan, false = --no-plan, undefined = use config.
 */
export function shouldPlanTask(task: string, config: Pick<WorkflowConfig, "execution"> | { planMode: PlanMode }, cliPlanFlag: boolean | undefined): TriageResult {
  if (cliPlanFlag === true) return { plan: true, reason: "forced by --plan" };
  if (cliPlanFlag === false) return { plan: false, reason: "disabled by --no-plan" };
  const mode: PlanMode = "execution" in config ? config.execution.planMode : config.planMode;
  if (mode === "never") return { plan: false, reason: "execution.planMode is never" };
  if (mode === "always") return { plan: true, reason: "execution.planMode is always" };
  const triage = assessComplexity(task);
  return { plan: triage.plan, reason: `planMode auto: ${triage.reason}` };
}

function strArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((v) => (typeof v === "string" ? v : JSON.stringify(v))).filter((v) => v.trim() !== "");
}

function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "slice";
}

/** Validate and normalize architect output. Throws PlanError when unusable. */
export function normalizePlan(value: unknown, task: string): Omit<Plan, "createdAt" | "architect" | "schemaVersion"> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new PlanError("plan must be a JSON object");
  const v = value as Record<string, unknown>;
  if (!Array.isArray(v.slices) || v.slices.length === 0) throw new PlanError("plan must contain a non-empty slices array");
  const used = new Set<string>();
  const slices: PlanSlice[] = v.slices.map((raw, i) => {
    if (typeof raw === "string") raw = { title: raw, goal: raw };
    if (typeof raw !== "object" || raw === null) throw new PlanError(`slices[${i}] must be an object`);
    const s = raw as Record<string, unknown>;
    const title = typeof s.title === "string" && s.title.trim() ? s.title.trim() : typeof s.goal === "string" ? s.goal.trim().slice(0, 60) : "";
    const goal = typeof s.goal === "string" && s.goal.trim() ? s.goal.trim() : title;
    if (!goal) throw new PlanError(`slices[${i}] needs a goal or title`);
    let id = typeof s.id === "string" || typeof s.id === "number" ? String(s.id).trim() : "";
    id = id ? slug(id) : `slice-${i + 1}`;
    let unique = id;
    let n = 2;
    while (used.has(unique)) unique = `${id}-${n++}`;
    used.add(unique);
    const slice: PlanSlice = {
      id: unique,
      title: title || goal,
      goal,
      expectedFiles: strArray(s.expectedFiles),
      acceptanceCriteria: strArray(s.acceptanceCriteria),
    };
    const vc = strArray(s.verifyCommands);
    if (vc.length > 0) slice.verifyCommands = vc;
    return slice;
  });
  return {
    task,
    summary: typeof v.summary === "string" ? v.summary : "",
    architectureNotes: strArray(v.architectureNotes),
    slices,
    ...(v.acceptance !== undefined ? { acceptance: planContract(v.acceptance, task) } : {}),
  };
}

function planContract(value: unknown, task: string): Contract {
  try {
    return { ...parseContract(value), task };
  } catch (err) {
    if (err instanceof ContractError) throw new PlanError(err.message);
    throw err;
  }
}

export function parsePlanOutput(stdout: string, task: string): Omit<Plan, "createdAt" | "architect" | "schemaVersion"> {
  let lastError = "no JSON object found";
  for (const c of jsonCandidates(stdout)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(c);
    } catch {
      continue;
    }
    try {
      return normalizePlan(parsed, task);
    } catch (err) {
      lastError = (err as Error).message;
    }
  }
  const excerpt = stdout.trim().slice(0, 600) || "(empty)";
  throw new PlanError(`architect did not return a valid plan JSON (${lastError}). Raw output: ${excerpt}`);
}

export function loadPlanFile(file: string, task?: string): Plan {
  if (!existsSync(file)) throw new PlanError(`plan file not found: ${file}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    throw new PlanError(`plan file ${file} is not valid JSON: ${(err as Error).message}`);
  }
  const obj = (parsed ?? {}) as Record<string, unknown>;
  const planTask = task ?? (typeof obj.task === "string" ? obj.task : "");
  const norm = normalizePlan(parsed, planTask);
  return {
    schemaVersion: 1,
    ...norm,
    createdAt: typeof obj.createdAt === "string" ? obj.createdAt : new Date().toISOString(),
    ...(typeof obj.architect === "object" && obj.architect !== null ? { architect: obj.architect as Plan["architect"] } : {}),
  };
}

export function repoSummary(root: string, limit = 200): string {
  const files = git(root, ["ls-files", "-z"], true).stdout.toString("utf8").split("\0").filter(Boolean);
  const shown = files.slice(0, limit);
  const lines = shown.map((f) => `- ${f}`);
  if (files.length > limit) lines.push(`- ... (${files.length - limit} more)`);
  const pkg = path.join(root, "package.json");
  if (existsSync(pkg)) lines.unshift("package.json:", readFileSync(pkg, "utf8").slice(0, 1500), "");
  return lines.join("\n") || "(no tracked files)";
}

export interface ArchitectRouteOptions {
  adapter?: string;
  adapterCmd?: string;
  architectAdapter?: string;
  architectModel?: string;
  architectCmd?: string;
}

export interface ArchitectRoute {
  adapter: string;
  model: string | null;
  command: string;
}

export function resolveArchitectRoute(opts: ArchitectRouteOptions, cfg: WorkflowConfig): ArchitectRoute {
  const phase = cfg.phases.architect ?? cfg.runner.architect ?? {};
  const adapter = opts.architectAdapter ?? opts.adapter ?? phase.adapter ?? cfg.execution.defaultAdapter ?? cfg.runner.adapter ?? "claude";
  const model = opts.architectModel ?? phase.model;
  const cmd = opts.architectCmd ?? opts.adapterCmd ?? phase.adapterCmd;
  const command = appendExtraArgs(resolveAdapterCommand(adapter, cmd, cfg.runner.adapterCmd, model), phase.extraArgs);
  return { adapter, model: model ?? null, command };
}

export function architectPrompt(root: string, task: string): string {
  const skillPath = path.join(root, ".workflow", "skills", "architect-plan", "SKILL.md");
  const skill = existsSync(skillPath) ? readFileSync(skillPath, "utf8").trim() : "";
  return [
    "# sev: architect phase",
    "",
    "You are the architect. Do not modify any files and do not implement anything.",
    "Design the solution and split the task into small, independently verifiable slices (each slice should be reviewable on its own and leave the project passing verification).",
    "",
    "## Task",
    task,
    "",
    "## Repository files",
    repoSummary(root),
    ...(skill ? ["", "## Architect skill", skill] : []),
    "",
    "## Output",
    "End your response with exactly one JSON object, optionally in a ```json fence:",
    "{",
    '  "summary": string,',
    '  "architectureNotes": string[],',
    '  "slices": [',
    '    { "id": string, "title": string, "goal": string, "expectedFiles": string[], "acceptanceCriteria": string[], "verifyCommands"?: string[] }',
    "  ],",
    '  "acceptance": { "risk": "low" | "medium" | "high", "criteria": [ { "id": string, "statement": string, "command"?: string, "manual"?: string, "regression"?: boolean } ] }',
    "}",
    "The acceptance contract says when the whole task is done, and is frozen before implementation:",
    "- Write 2-7 criteria about behavior the requester can observe. Do not restate the slices.",
    "- Give each one a command, run from the repository root, that exits 0 only when the criterion holds. Prefer one focused test per criterion; the test file may not exist yet.",
    "- The command must fail today. If it checks existing behavior that must keep working, set regression to true.",
    '- Use "manual" (what a person must check) instead of "command" only when no command can prove it.',
    "- Risk is medium or high when the change touches authentication, data, money, public contracts, dependencies, or many files.",
    "Order slices so each depends only on earlier ones. Use 1 slice for a small task.",
    "",
  ].join("\n");
}

export interface PlanOptions extends ArchitectRouteOptions {
  cwd: string;
  task: string;
  /** Where to write .workflow/plan.json. Default: repository root. */
  outRoot?: string;
}

export interface PlanResult {
  plan: Plan;
  planPath: string;
  route: ArchitectRoute;
  durationMs: number;
  costUsd: number | null;
}

export function createPlan(opts: PlanOptions): PlanResult {
  const repoRoot = findRepoRoot(opts.cwd);
  const cfg = loadConfig(repoRoot);
  const route = resolveArchitectRoute(opts, cfg);
  const outRoot = opts.outRoot ?? repoRoot;
  const promptDir = path.join(outRoot, ".workflow", "prompts");
  mkdirSync(promptDir, { recursive: true });
  const promptFile = path.join(promptDir, `architect-${randomBytes(3).toString("hex")}.md`);
  const prompt = architectPrompt(repoRoot, opts.task);
  writeFileSync(promptFile, prompt);
  const res = invokeAdapter({
    command: route.command,
    cwd: repoRoot,
    prompt,
    promptFile,
    phase: "architect",
    cycle: 0,
    task: opts.task,
    receiptFile: path.join(repoRoot, ".workflow", "last-receipt.json"),
    timeoutMs: cfg.runner.timeoutMs,
    model: route.model ?? undefined,
    adapter: route.adapter,
    passEnv: cfg.runner.passEnv,
  });
  if (res.exitCode !== 0 || res.timedOut) {
    throw new PlanError(`architect adapter ${res.timedOut ? "timed out" : `exited ${res.exitCode ?? "null"}`}${res.stderr.trim() ? `: ${res.stderr.trim().slice(0, 800)}` : ""}`);
  }
  const norm = parsePlanOutput(res.stdout, opts.task);
  const plan: Plan = {
    schemaVersion: 1,
    ...norm,
    createdAt: new Date().toISOString(),
    architect: { adapter: route.adapter, model: route.model, command: route.command },
  };
  const planPath = path.join(outRoot, PLAN_PATH);
  mkdirSync(path.dirname(planPath), { recursive: true });
  writeFileSync(planPath, JSON.stringify(plan, null, 2) + "\n");
  return { plan, planPath, route, durationMs: res.durationMs, costUsd: res.costUsd };
}

export function formatPlan(plan: Plan): string {
  const lines = [`# Plan: ${plan.task}`, ""];
  if (plan.summary) lines.push(plan.summary, "");
  if (plan.architectureNotes.length > 0) {
    lines.push("## Architecture notes", ...plan.architectureNotes.map((n) => `- ${n}`), "");
  }
  lines.push(`## Slices (${plan.slices.length})`, "");
  if (plan.acceptance) {
    lines.splice(lines.length - 2, 0, `## Acceptance contract (estimated risk: ${plan.acceptance.risk})`, "", ...criteriaLines(plan.acceptance), "");
  }
  for (const s of plan.slices) {
    lines.push(`### ${s.id}: ${s.title}`, "", s.goal);
    if (s.expectedFiles.length > 0) lines.push("", `Expected files: ${s.expectedFiles.join(", ")}`);
    for (const c of s.acceptanceCriteria) lines.push(`- [ ] ${c}`);
    if (s.verifyCommands) lines.push("Verify: " + s.verifyCommands.map((c) => "`" + c + "`").join(", "));
    lines.push("");
  }
  return lines.join("\n");
}
