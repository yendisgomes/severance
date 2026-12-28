import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ApprovalMinRisk, RiskLevelName } from "./config.js";
import { git, headCommit } from "./git.js";
import { runOnOldCode } from "./old-code.js";
import { runCommand, type CommandResult } from "./verify.js";

export class ContractError extends Error {}

/** Draft written by the architect or an agent. Only the locked copy counts for verification. */
export const CONTRACT_PATH = ".workflow/acceptance.json";
/** The locked copy, private to the worktree like the `sev start` base. */
const CONTRACT_REF = "refs/worktree/sev-contract";

export interface Criterion {
  id: string;
  statement: string;
  /** Exits 0 only when the criterion holds. */
  command?: string;
  /** What a person has to check, when no command can prove the criterion. */
  manual?: string;
  /** Existing behavior that must keep working: expected to pass before the change too. */
  regression?: boolean;
}

export interface Contract {
  version: 1;
  task: string;
  /** Estimated risk; `verify` compares again with the risk of the real diff. */
  risk: RiskLevelName;
  criteria: Criterion[];
}

export interface LockedContract {
  contract: Contract;
  lockedAt: string;
  approved: boolean;
  /** manual: locked through the CLI; plan: `sev plan`; run: planned by `sev run`. */
  source: "manual" | "plan" | "run";
  /** Evidence result before the change, by criterion id. */
  baseline: Record<string, "passed" | "failed" | "cannot-run">;
  changedAfterLock: boolean;
  /** Commit the evidence must still fail on; null without commits. Kept when the same task is locked again. */
  commit: string | null;
}

export type CriterionStatus = "proven" | "failed" | "confirmed" | "needs_confirmation";

export interface CriterionResult {
  id: string;
  statement: string;
  status: CriterionStatus;
  command?: string;
  manual?: string;
  exitCode?: number | null;
  baseline?: string;
  /** Why the evidence fails on the code before the change, for the reviewer. */
  baselineOutput?: string;
  output?: string;
}

export interface ContractResult {
  task: string;
  risk: RiskLevelName;
  approved: boolean;
  /** Why a person must approve the contract; empty when approval is not needed or already given. */
  approvalReasons: string[];
  criteria: CriterionResult[];
}

const RISKS: RiskLevelName[] = ["low", "medium", "high"];

export function parseContract(value: unknown, fallbackTask = ""): Contract {
  const fail = (msg: string): never => {
    throw new ContractError(`invalid acceptance contract: ${msg}`);
  };
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail("must be a JSON object");
  const v = value as Record<string, unknown>;
  const risk = v.risk as RiskLevelName;
  if (!RISKS.includes(risk)) fail(`"risk" must be one of ${RISKS.join(", ")}`);
  if (!Array.isArray(v.criteria) || v.criteria.length === 0) fail('"criteria" must be a non-empty array');
  const ids = new Set<string>();
  const criteria = (v.criteria as unknown[]).map((raw, i): Criterion => {
    const c = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
    const text = (key: string): string => (typeof c[key] === "string" ? (c[key] as string).trim() : "");
    const id = text("id") || `criterion-${i + 1}`;
    if (ids.has(id)) fail(`duplicate criterion id "${id}"`);
    ids.add(id);
    if (!text("statement")) fail(`criteria[${i}] needs a "statement"`);
    if (Boolean(text("command")) === Boolean(text("manual"))) fail(`criterion "${id}" needs either a "command" that proves it or a "manual" check`);
    return {
      id,
      statement: text("statement"),
      ...(text("command") ? { command: text("command") } : { manual: text("manual") }),
      ...(c.regression === true ? { regression: true } : {}),
    };
  });
  return { version: 1, task: typeof v.task === "string" && v.task.trim() ? v.task.trim() : fallbackTask, risk, criteria };
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** The draft in the working tree, or null when there is none. */
export function readDraft(root: string): Contract | null {
  const file = path.join(root, CONTRACT_PATH);
  if (!existsSync(file)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    throw new ContractError(`${CONTRACT_PATH} is not valid JSON: ${(err as Error).message}`);
  }
  return parseContract(raw);
}

export function writeDraft(root: string, contract: Contract): void {
  mkdirSync(path.join(root, ".workflow"), { recursive: true });
  writeFileSync(path.join(root, CONTRACT_PATH), JSON.stringify(contract, null, 2) + "\n");
}

export function readLocked(root: string): LockedContract | null {
  const res = git(root, ["cat-file", "blob", CONTRACT_REF], true);
  return res.code === 0 ? (JSON.parse(res.stdout.toString("utf8")) as LockedContract) : null;
}

export function writeLocked(root: string, locked: LockedContract): void {
  const blob = spawnSync("git", ["hash-object", "-w", "--stdin"], { cwd: root, input: JSON.stringify(locked), encoding: "utf8" });
  if (blob.status !== 0) throw new ContractError(`cannot store the acceptance contract: ${blob.stderr}`);
  git(root, ["update-ref", CONTRACT_REF, blob.stdout.trim()]);
}

export function clearContract(root: string): void {
  git(root, ["update-ref", "-d", CONTRACT_REF], true);
  rmSync(path.join(root, CONTRACT_PATH), { force: true });
}

function baselineOf(root: string, command: string): "passed" | "failed" | "cannot-run" {
  const res = runCommand(root, command);
  if (res.exitCode === 0) return "passed";
  return res.exitCode === null || res.exitCode === 126 || res.exitCode === 127 ? "cannot-run" : "failed";
}

/**
 * Freeze a contract and record whether each piece of evidence already passes. Evidence that passes
 * before the change proves nothing about it, so that is one of the reasons to ask a person.
 */
export function lockContract(root: string, contract: Contract, opts: { approve?: boolean; source: LockedContract["source"]; evidenceRoot?: string }): LockedContract {
  const previous = readLocked(root);
  const unchanged = previous !== null && same(previous.contract, contract);
  const sameTask = previous?.contract.task === contract.task;
  const baseline: LockedContract["baseline"] = {};
  for (const c of contract.criteria) {
    if (!c.command) continue;
    const known = sameTask && previous.contract.criteria.some((p) => p.id === c.id && p.command === c.command) ? previous.baseline[c.id] : undefined;
    baseline[c.id] = known ?? baselineOf(opts.evidenceRoot ?? root, c.command);
  }
  const locked: LockedContract = {
    contract,
    lockedAt: unchanged ? previous.lockedAt : new Date().toISOString(),
    approved: Boolean(opts.approve) || (unchanged && previous.approved),
    source: opts.source,
    baseline,
    // A plan or run starts its own contract; editing one that was locked by hand needs a person.
    changedAfterLock: previous !== null && opts.source === "manual" && (!unchanged || previous.changedAfterLock),
    commit: sameTask ? previous.commit : headCommit(root),
  };
  writeLocked(root, locked);
  return locked;
}

export function approvalReasons(locked: LockedContract, minRisk: ApprovalMinRisk, actualRisk?: RiskLevelName): string[] {
  if (locked.approved) return [];
  const reasons: string[] = [];
  const { contract, baseline } = locked;
  const reaches = (risk: RiskLevelName) => minRisk !== "never" && RISKS.indexOf(risk) >= RISKS.indexOf(minRisk);
  if (reaches(contract.risk)) reasons.push(`estimated risk is ${contract.risk}`);
  else if (actualRisk && reaches(actualRisk)) reasons.push(`the change turned out to be ${actualRisk} risk (estimated ${contract.risk})`);
  if (locked.changedAfterLock) reasons.push("the contract was changed after it was locked");
  for (const c of contract.criteria) {
    if (baseline[c.id] === "cannot-run") reasons.push(`"${c.id}": the evidence command could not run before the change`);
    else if (baseline[c.id] === "passed" && !c.regression) reasons.push(`"${c.id}": the evidence already passed before the change, so it does not prove it`);
    else if (baseline[c.id] === "failed" && c.regression) reasons.push(`"${c.id}": marked as a regression check, but it failed before the change`);
  }
  return reasons;
}

export function evaluateContract(root: string, locked: LockedContract, ran: CommandResult[], confirmed: string[], minRisk: ApprovalMinRisk, actualRisk: RiskLevelName): ContractResult {
  const { contract, baseline } = locked;
  const results = new Map<string, CommandResult>();
  for (const { command } of contract.criteria) {
    if (command && !results.has(command)) results.set(command, ran.find((r) => r.command === command && r.package === undefined) ?? runCommand(root, command));
  }
  // The baseline ran before the tests were written, so it may be red only because they were missing.
  const recheck = contract.criteria.filter((c) => c.command && !c.regression && baseline[c.id] === "failed" && results.get(c.command)!.exitCode === 0);
  const old = runOnOldCode(root, locked.commit, [...new Set(recheck.map((c) => c.command!))]);
  const text = (res: CommandResult) => [res.stdout.trim(), res.stderr.trim()].filter(Boolean).join("\n");
  const criteria = contract.criteria.map((c): CriterionResult => {
    const base = { id: c.id, statement: c.statement };
    if (!c.command) return { ...base, manual: c.manual, status: confirmed.includes(c.id) ? "confirmed" : "needs_confirmation" };
    const res = results.get(c.command)!;
    const output = text(res);
    const before = recheck.includes(c) ? old?.get(c.command) : undefined;
    if (before?.exitCode === 0) {
      return {
        ...base,
        command: c.command,
        status: "failed",
        exitCode: 0,
        baseline: "passed",
        output: "This evidence also passes on the code before the change, so it does not prove the criterion. Make the test fail without the change. If it covers behavior that already worked, a person has to approve the criterion as a regression check.",
      };
    }
    return {
      ...base,
      command: c.command,
      status: res.exitCode === 0 ? "proven" : "failed",
      exitCode: res.exitCode,
      baseline: baseline[c.id],
      ...(before ? { baselineOutput: text(before).slice(-1500) } : {}),
      ...(res.exitCode !== 0 && output ? { output: output.slice(-3000) } : {}),
    };
  });
  return { task: contract.task, risk: contract.risk, approved: locked.approved, approvalReasons: approvalReasons(locked, minRisk, actualRisk), criteria };
}

/** True when the draft in the working tree no longer says what was locked. */
export function draftDiffers(root: string, locked: LockedContract): boolean {
  try {
    const draft = readDraft(root);
    return draft !== null && !same({ ...draft, task: draft.task || locked.contract.task }, locked.contract);
  } catch {
    return true;
  }
}

export function criteriaLines(contract: Contract): string[] {
  return contract.criteria.map((c) => `- ${c.id}: ${c.statement} (${c.command ? `proof: \`${c.command}\`` : `checked by a person: ${c.manual}`}${c.regression ? "; must keep passing" : ""})`);
}

export function formatContract(locked: LockedContract, reasons: string[]): string {
  const lines = [`sev contract: ${locked.contract.task || "(no task)"}`, `estimated risk: ${locked.contract.risk}`, ...criteriaLines(locked.contract)];
  if (locked.approved) lines.push("status: locked and approved");
  else if (reasons.length === 0) lines.push("status: locked; no approval needed");
  else lines.push("status: waiting for human approval", ...reasons.map((r) => `  - ${r}`), "A person approves it with: sev contract --approve");
  return lines.join("\n");
}
