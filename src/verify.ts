import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { CONFIG_FILE, loadConfigAtBase, type ConfigSource, type WorkflowConfig } from "./config.js";
import { matchesAny } from "./glob.js";
import {
  addedLinesByFile,
  collectChanges,
  fileDiffLines,
  findRepoRoot,
  git,
  readRecordedBase,
  readUntrackedText,
  type ChangeSet,
  type FileChange,
} from "./git.js";
import { CONTRACT_PATH, draftDiffers, evaluateContract, readLocked, type ContractResult, type LockedContract } from "./contract.js";
import { runOnOldCode } from "./old-code.js";
import { RED_PROOF_PATH, readRedProof } from "./red.js";
import { selectAffected, type AffectedPackages } from "./monorepo.js";
import { runE2e, type E2eResult } from "./e2e.js";

export const EXIT = {
  PASSED: 0,
  COMMAND_FAILED: 1,
  GUARD_VIOLATION: 2,
  HIGH_RISK: 3,
  ERROR: 4,
} as const;

export type RiskLevel = "low" | "medium" | "high";
export type ReceiptStatus = "passed" | "command_failed" | "guard_violation" | "high_risk_unapproved" | "contract_unapproved" | "needs_confirmation";

export interface GuardResult {
  ok: boolean;
  violations: { file: string; rule: string; detail: string }[];
}

export interface CommandResult {
  command: string;
  /** Package name when the command ran for a monorepo package ("(root)" for root fallback). */
  package?: string;
  exitCode: number | null;
  signal: string | null;
  durationMs: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
  timedOut: boolean;
}

export interface RedToGreen {
  recorded: boolean;
  command?: string;
  recordedAt?: string;
  recordedExitCode?: number;
  required: boolean;
  passedNow: boolean;
  /** Whether the command, with the current tests, still fails on the code it was recorded against. Absent when it could not be checked. */
  failsOnOldCode?: boolean;
}

export interface ScreenshotEvidence {
  path: string;
  sha256: string;
  sizeBytes: number;
}

export interface VisualEvidence {
  enabled: boolean;
  previewUrl: string | null;
  screenshots: ScreenshotEvidence[];
}

export interface Receipt {
  schemaVersion: 1;
  timestamp: string;
  gitHead: string | null;
  base: string;
  /** Where the base came from: --base (or a run), `sev start`, or the default HEAD. */
  baseSource: "flag" | "start" | "head";
  diffSha256: string;
  /** Alias of diffSha256, used by ci-check. */
  diffHash: string;
  changedFiles: FileChange[];
  riskLevel: RiskLevel;
  riskReasons: string[];
  highRiskAcknowledged: boolean;
  guards: {
    protectedPaths: GuardResult;
    testDeletion: GuardResult;
    testWeakening: GuardResult;
    redProof: GuardResult;
    /** Present when customGuards are configured. ok is false only when a blocking custom guard failed. */
    customGuards?: CustomGuardsResult;
    /** Present when a contract is locked, drafted, or required. */
    acceptanceContract?: GuardResult;
  };
  redToGreen: RedToGreen;
  visualEvidence: VisualEvidence;
  commands: CommandResult[];
  status: ReceiptStatus;
  exitCode: number;
  /** "file" when workflow.config.json was used; "inferred" when defaults + detected commands were used. */
  configSource: ConfigSource;
  /** verifyCommands that were run (useful when configSource is "inferred"). */
  verifyCommands: string[];
  /** Present when an acceptance contract is locked: one result per criterion. */
  contract?: ContractResult;
  /** Present when verifyScope is "affected". */
  affectedPackages?: AffectedPackages;
  /** Present when an e2e block is configured. */
  e2e?: E2eResult;
}

export interface CustomGuardRecord {
  name: string;
  command: string;
  onFail: "block" | "warn";
  status: "passed" | "failed" | "warning" | "skipped";
  exitCode: number | null;
  durationMs: number;
  output?: string;
}

export interface CustomGuardsResult extends GuardResult {
  results: CustomGuardRecord[];
  warnings: { name: string; detail: string }[];
}

export interface VerifyOptions {
  cwd: string;
  base?: string;
  ackHighRisk: boolean;
  previewUrl?: string;
  screenshots?: string[];
  /** Manual criteria a person has checked. */
  confirm?: string[];
  /**
   * Set by `run`, which keeps the contract out of the agent's reach. "deferred": evaluated in a
   * later slice; "none": no contract applies to this task. Default: the one locked in the worktree.
   */
  contract?: LockedContract | "deferred" | "none";
}

export class VerifyInputError extends Error {}

const OUTPUT_LIMIT = 4000;
const COMMAND_TIMEOUT_MS = 30 * 60 * 1000;

const TEST_FILE = /(^|\/)(tests?|__tests__|spec)\/|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)test_[^/]+\.py$|_test\.(py|go|rb|rs)$|(^|\/)[^/]+_spec\.rb$|(^|\/)[^/]*Test\.java$/;
const WEAKENING = [
  /\.skip\b/,
  /\.only\b/,
  /\bxit\s*\(/,
  /\bxtest\s*\(/,
  /\bxdescribe\s*\(/,
  /@pytest\.mark\.(skip|skipif|xfail)\b/,
  /@unittest\.(skip|skipIf|skipUnless|expectedFailure)\b/,
  /\bpytest\.(skip|xfail)\s*\(/,
  /\bself\.skipTest\s*\(/,
  /#\[ignore\b/,
  /\b[tb]\.Skip(f|Now)?\s*\(/,
];
const ASSERTION = /^\s*assert\s+\S|\bexpect\s*\(|\bassert\w*!?\s*\(|\bassert\.|\bt\.assert\b|\bassertEquals\b|\bassert_\w+\s*\(|\bshould\b|\.to(Be|Equal|Throw|Have|Match|Contain)\w*\s*\(/;
const TEST_CASE = /(^|[^\w.])(it|test|specify)\s*(\.(each|concurrent|sequential))?\s*[(<]|^\s*(async\s+)?def\s+test\w*\s*\(|^\s*func\s+Test\w*\s*\(|#\[test\]|@Test\b/;
const MANIFEST = /(^|\/)(package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.toml|Cargo\.lock|go\.mod|go\.sum|pyproject\.toml|requirements\.txt|Gemfile|Gemfile\.lock|Dockerfile|docker-compose\.ya?ml|\.github\/workflows\/.*)$/;
const MEDIUM_FILE_COUNT = 10;
const MEDIUM_LINE_COUNT = 400;

export function isTestFile(file: string): boolean {
  return TEST_FILE.test(file);
}

export function truncate(text: string, limit = OUTPUT_LIMIT): { text: string; truncated: boolean } {
  if (text.length <= limit) return { text, truncated: false };
  const half = Math.floor(limit / 2);
  return {
    text: text.slice(0, half) + `\n... [truncated ${text.length - limit} chars] ...\n` + text.slice(-half),
    truncated: true,
  };
}

export function runCommand(root: string, command: string, timeoutMs = COMMAND_TIMEOUT_MS, extraEnv: NodeJS.ProcessEnv = {}): CommandResult {
  const start = Date.now();
  const res = spawnSync(command, {
    cwd: root,
    shell: true,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, AGENT_WORKFLOW_VERIFY: "1", ...extraEnv },
  });
  const durationMs = Date.now() - start;
  const out = truncate(res.stdout ?? "");
  const errText = (res.stderr ?? "") + (res.error ? `\n${res.error.message}` : "");
  const err = truncate(errText);
  const timedOut = (res.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
  return {
    command,
    exitCode: res.status,
    signal: res.signal ?? null,
    durationMs,
    stdout: out.text,
    stderr: err.text,
    truncated: out.truncated || err.truncated,
    timedOut,
  };
}

function touchedPaths(change: FileChange): string[] {
  return change.oldPath ? [change.path, change.oldPath] : [change.path];
}

export function checkProtectedPaths(files: FileChange[], cfg: WorkflowConfig): GuardResult {
  const violations: GuardResult["violations"] = [];
  for (const change of files) {
    for (const p of touchedPaths(change)) {
      const pattern = matchesAny(p, cfg.protectedPaths);
      if (pattern) violations.push({ file: p, rule: "protectedPaths", detail: `matches "${pattern}" (${change.status})` });
    }
  }
  return { ok: violations.length === 0, violations };
}

export function checkTestDeletion(files: FileChange[], cfg: WorkflowConfig): GuardResult {
  const violations: GuardResult["violations"] = [];
  if (cfg.forbidTestDeletion) {
    for (const change of files) {
      if (change.status === "deleted" && isTestFile(change.path)) {
        violations.push({ file: change.path, rule: "forbidTestDeletion", detail: "test file deleted" });
      }
      if (change.status === "renamed" && change.oldPath && isTestFile(change.oldPath) && !isTestFile(change.path)) {
        violations.push({ file: change.oldPath, rule: "forbidTestDeletion", detail: `test file renamed to non-test path ${change.path}` });
      }
    }
  }
  return { ok: violations.length === 0, violations };
}

function countMatches(lines: string[], re: RegExp): number {
  let n = 0;
  for (const line of lines) {
    const g = new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g");
    n += (line.match(g) ?? []).length;
  }
  return n;
}

export function checkTestWeakening(
  root: string,
  files: FileChange[],
  trackedDiff: string,
  cfg: WorkflowConfig,
): GuardResult {
  const violations: GuardResult["violations"] = [];
  if (!cfg.forbidTestWeakening) return { ok: true, violations };
  const added = addedLinesByFile(trackedDiff);
  const scan = (file: string, lines: string[]) => {
    if (!isTestFile(file)) return;
    lines.forEach((line, idx) => {
      const hit = WEAKENING.find((re) => re.test(line));
      if (hit) {
        violations.push({
          file,
          rule: "forbidTestWeakening",
          detail: `added line ${idx + 1} matches ${hit.source}: ${line.trim().slice(0, 160)}`,
        });
      }
    });
  };
  for (const [file, lines] of added) scan(file, lines);
  for (const change of files) {
    if (change.status === "untracked") scan(change.path, readUntrackedText(root, change.path).split("\n"));
  }

  // Net assertion drop in modified test files that did not add new test cases.
  for (const fd of fileDiffLines(trackedDiff)) {
    if (fd.status !== "modified" && fd.status !== "renamed") continue;
    if (!isTestFile(fd.file)) continue;
    const removedAsserts = countMatches(fd.removed, ASSERTION);
    const addedAsserts = countMatches(fd.added, ASSERTION);
    const addedCases = fd.added.filter((l) => TEST_CASE.test(l)).length;
    if (removedAsserts > addedAsserts && addedCases === 0) {
      violations.push({
        file: fd.file,
        rule: "forbidTestWeakening",
        detail: `net assertion drop: ${removedAsserts} assertion(s) removed, ${addedAsserts} added, 0 new test cases`,
      });
    }
  }
  return { ok: violations.length === 0, violations };
}

function parseScripts(text: string): Record<string, unknown> {
  try {
    const scripts = (JSON.parse(text) as { scripts?: unknown } | null)?.scripts;
    return typeof scripts === "object" && scripts !== null ? (scripts as Record<string, unknown>) : {};
  } catch {
    return {}; // unreadable manifest: every base script counts as removed
  }
}

/**
 * verifyCommands such as "npm test" only name a script, so editing that script changes what the
 * gate proves. Reports existing scripts that were changed or removed, and new pre/post hooks
 * around them. Unrelated new scripts are not reported.
 */
export function scriptChangeReasons(root: string, base: string, files: FileChange[]): string[] {
  const reasons: string[] = [];
  const manifests = new Set(files.filter((f) => f.status !== "untracked").map((f) => f.oldPath ?? f.path));
  for (const file of manifests) {
    if (path.posix.basename(file) !== "package.json") continue;
    const shown = git(root, ["show", `${base}:${file}`], true);
    if (shown.code !== 0) continue; // not in the base: nothing to weaken
    const before = parseScripts(shown.stdout.toString("utf8"));
    const abs = path.join(root, file);
    const after = parseScripts(existsSync(abs) ? readFileSync(abs, "utf8") : "");
    for (const name of Object.keys(before)) {
      if (!Object.hasOwn(after, name)) reasons.push(`${file} removes script "${name}"`);
      else if (after[name] !== before[name]) reasons.push(`${file} changes script "${name}"`);
    }
    for (const name of Object.keys(after)) {
      const target = /^(?:pre|post)(.+)$/.exec(name)?.[1];
      if (target && Object.hasOwn(before, target) && !Object.hasOwn(before, name)) reasons.push(`${file} adds script "${name}", which runs with "${target}"`);
    }
  }
  return reasons;
}

/** Added plus removed lines. Test files are left out, so writing more tests never raises the risk. */
function countChangedLines(root: string, changes: ChangeSet): number {
  let total = 0;
  for (const f of fileDiffLines(changes.trackedDiff)) if (!isTestFile(f.file)) total += f.added.length + f.removed.length;
  for (const file of changes.untracked) {
    if (isTestFile(file)) continue;
    const text = readUntrackedText(root, file);
    if (text !== "" && !text.includes("\0")) total += text.replace(/\n$/, "").split("\n").length;
  }
  return total;
}

export function classifyRisk(files: FileChange[], cfg: WorkflowConfig, scriptReasons: string[] = [], changedLines = 0): { level: RiskLevel; reasons: string[] } {
  const reasons: string[] = [...scriptReasons];
  for (const change of files) {
    for (const p of touchedPaths(change)) {
      const pattern = matchesAny(p, cfg.highRiskPatterns);
      if (pattern) reasons.push(`${p} matches high-risk pattern "${pattern}"`);
    }
  }
  if (reasons.length > 0) return { level: "high", reasons };

  for (const change of files) {
    if (MANIFEST.test(change.path)) reasons.push(`${change.path} changes dependencies, build, or CI`);
  }
  if (files.length >= MEDIUM_FILE_COUNT) reasons.push(`${files.length} files changed (>= ${MEDIUM_FILE_COUNT})`);
  if (changedLines > MEDIUM_LINE_COUNT) reasons.push(`${changedLines} lines changed outside tests (> ${MEDIUM_LINE_COUNT})`);
  if (reasons.length > 0) return { level: "medium", reasons };
  return { level: "low", reasons };
}

export function evaluateRedProof(root: string, cfg: WorkflowConfig): { redToGreen: RedToGreen; guard: GuardResult } {
  const proof = readRedProof(root);
  const violations: GuardResult["violations"] = [];
  if (!proof) {
    if (cfg.requireRedProof) {
      violations.push({ file: RED_PROOF_PATH, rule: "requireRedProof", detail: "no red proof recorded; run record-red before implementing" });
    }
    return {
      redToGreen: { recorded: false, required: cfg.requireRedProof, passedNow: false },
      guard: { ok: violations.length === 0, violations },
    };
  }
  const rerun = runCommand(root, proof.command);
  const passedNow = rerun.exitCode === 0;
  if (cfg.requireRedProof && !passedNow) {
    violations.push({
      file: RED_PROOF_PATH,
      rule: "requireRedProof",
      detail: `red proof command still fails (exit ${rerun.exitCode ?? "null"}): ${proof.command}`,
    });
  }
  const old = passedNow ? runOnOldCode(root, proof.head, [proof.command])?.get(proof.command) : undefined;
  if (cfg.requireRedProof && old?.exitCode === 0) {
    violations.push({ file: RED_PROOF_PATH, rule: "requireRedProof", detail: `red proof command also passes on the code before the change, so it does not prove it: ${proof.command}` });
  }
  return {
    redToGreen: {
      recorded: true,
      command: proof.command,
      recordedAt: proof.timestamp,
      recordedExitCode: proof.exitCode,
      required: cfg.requireRedProof,
      passedNow,
      ...(old ? { failsOnOldCode: old.exitCode !== 0 } : {}),
    },
    guard: { ok: violations.length === 0, violations },
  };
}

function resolveScreenshot(root: string, cwd: string, p: string): string | null {
  const candidates = path.isAbsolute(p) ? [p] : [path.resolve(cwd, p), path.resolve(root, p)];
  for (const c of candidates) {
    try {
      if (statSync(c).isFile()) return c;
    } catch {
      // try next
    }
  }
  return null;
}

export function collectVisualEvidence(root: string, opts: VerifyOptions, cfg: WorkflowConfig): VisualEvidence {
  const cliShots = opts.screenshots ?? [];
  const cfgShots = cfg.visualEvidence.enabled ? (cfg.visualEvidence.screenshots ?? []) : [];
  const previewUrl = opts.previewUrl ?? (cfg.visualEvidence.enabled ? cfg.visualEvidence.previewUrl : undefined) ?? null;
  const enabled = cfg.visualEvidence.enabled || cliShots.length > 0 || opts.previewUrl !== undefined;
  const screenshots: ScreenshotEvidence[] = [];
  const seen = new Set<string>();
  for (const [list, fromCli] of [
    [cliShots, true],
    [cfgShots, false],
  ] as const) {
    for (const p of list) {
      const abs = resolveScreenshot(root, opts.cwd, p);
      if (!abs) {
        if (fromCli) throw new VerifyInputError(`screenshot not found: ${p}`);
        continue;
      }
      const rel = path.relative(root, abs).split(path.sep).join("/") || path.basename(abs);
      const key = abs;
      if (seen.has(key)) continue;
      seen.add(key);
      const buf = readFileSync(abs);
      screenshots.push({ path: rel, sha256: createHash("sha256").update(buf).digest("hex"), sizeBytes: buf.byteLength });
    }
  }
  return { enabled, previewUrl, screenshots };
}

export function verify(opts: VerifyOptions): { receipt: Receipt; exitCode: number; root: string } {
  const root = findRepoRoot(opts.cwd);
  const recordedBase = opts.base === undefined ? readRecordedBase(root) : null;
  const changes = collectChanges(root, opts.base ?? recordedBase ?? undefined);
  const locked = opts.contract === undefined ? readLocked(root) : typeof opts.contract === "string" ? null : opts.contract;
  const confirmed = opts.confirm ?? [];
  const unknown = confirmed.find((id) => !locked?.contract.criteria.some((c) => c.id === id && c.manual));
  if (unknown !== undefined) throw new VerifyInputError(`--confirm ${unknown}: no manual criterion with that id in the locked contract`);
  const { config: cfg, source: configSource } = loadConfigAtBase(root, changes.head ? changes.base : null);
  const visualEvidence = collectVisualEvidence(root, opts, cfg);

  const red = evaluateRedProof(root, cfg);
  const protectedPaths = checkProtectedPaths(changes.files, cfg);
  const humanReasons: string[] = [];
  if (changes.head !== null) {
    const configTouched = changes.files.find((f) => f.path === CONFIG_FILE || f.oldPath === CONFIG_FILE);
    if (configTouched && opts.ackHighRisk) {
      // Verification still uses the base config; a person accepts the new one for later changes.
      humanReasons.push(`${CONFIG_FILE} was ${configTouched.status}; it takes effect once merged`);
    } else if (configTouched && !protectedPaths.violations.some((v) => v.file === CONFIG_FILE)) {
      protectedPaths.violations.push({
        file: CONFIG_FILE,
        rule: "configImmutability",
        detail: `${CONFIG_FILE} was ${configTouched.status} relative to ${changes.base}; verification config cannot be altered by the change under test (a person can accept it with --ack-high-risk)`,
      });
      protectedPaths.ok = false;
    }
  }
  const guards: Receipt["guards"] = {
    protectedPaths,
    testDeletion: checkTestDeletion(changes.files, cfg),
    testWeakening: checkTestWeakening(root, changes.files, changes.trackedDiff, cfg),
    redProof: red.guard,
  };
  const risk = classifyRisk(changes.files, cfg, [...humanReasons, ...scriptChangeReasons(root, changes.base, changes.files)], countChangedLines(root, changes));
  let commands: CommandResult[];
  let affectedPackages: AffectedPackages | undefined;
  if (cfg.verifyScope === "affected") {
    const selected = selectAffected(root, cfg, changes.files);
    affectedPackages = selected.info;
    commands = selected.commands.map((pc) => ({ ...runCommand(pc.dir, pc.command), package: pc.package }));
  } else {
    commands = cfg.verifyCommands.map((cmd) => runCommand(root, cmd));
  }

  let customGuards: CustomGuardsResult | undefined;
  if (cfg.customGuards.length > 0) {
    customGuards = { ok: true, violations: [], results: [], warnings: [] };
    const changed = changes.files.flatMap((f) => (f.oldPath ? [f.path, f.oldPath] : [f.path]));
    for (const g of cfg.customGuards) {
      if (g.pathPatterns && g.pathPatterns.length > 0 && !changed.some((f) => matchesAny(f, g.pathPatterns!))) {
        customGuards.results.push({ name: g.name, command: g.command, onFail: g.onFail, status: "skipped", exitCode: null, durationMs: 0 });
        continue;
      }
      const r = runCommand(root, g.command);
      if (r.exitCode === 0) {
        customGuards.results.push({ name: g.name, command: g.command, onFail: g.onFail, status: "passed", exitCode: 0, durationMs: r.durationMs });
        continue;
      }
      const output = [r.stdout.trim(), r.stderr.trim()].filter(Boolean).join("\n");
      const detail = `custom guard "${g.name}" failed (exit ${r.exitCode ?? "null"}): ${g.command}${output ? ` — ${output.slice(0, 600)}` : ""}`;
      if (g.onFail === "warn") {
        customGuards.warnings.push({ name: g.name, detail });
        customGuards.results.push({ name: g.name, command: g.command, onFail: g.onFail, status: "warning", exitCode: r.exitCode, durationMs: r.durationMs, ...(output ? { output: output.slice(0, 2000) } : {}) });
      } else {
        customGuards.ok = false;
        customGuards.violations.push({ file: g.name, rule: "customGuard", detail });
        customGuards.results.push({ name: g.name, command: g.command, onFail: g.onFail, status: "failed", exitCode: r.exitCode, durationMs: r.durationMs, ...(output ? { output: output.slice(0, 2000) } : {}) });
      }
    }
  }

  const e2e = runE2e(root, cfg.e2e, changes.files);

  let contract: ContractResult | undefined;
  if (locked) contract = evaluateContract(root, locked, commands, confirmed, cfg.acceptance.approvalMinRisk, risk.level);
  if (opts.contract !== "deferred") {
    const problem = (detail: string) => {
      guards.acceptanceContract = { ok: false, violations: [{ file: CONTRACT_PATH, rule: "acceptanceContract", detail }] };
    };
    if (locked) guards.acceptanceContract = { ok: true, violations: [] };
    if (!locked && opts.contract === undefined && existsSync(path.join(root, CONTRACT_PATH))) problem("the contract is not locked; run `sev contract --lock` before implementing");
    else if (!locked && cfg.acceptance.required) problem("acceptance.required is true and no contract is locked; write one and run `sev contract --lock`");
    else if (locked && opts.contract === undefined && draftDiffers(root, locked)) problem("the contract was edited after it was locked; restore it, or have a person approve the new one with `sev contract --approve`");
  }

  const allGuards = customGuards ? { ...guards, customGuards } : guards;
  const guardFailed = Object.values(allGuards).some((g) => !g.ok);
  const commandFailed = commands.some((c) => c.exitCode !== 0) || (e2e !== null && e2e.ran && !e2e.ok) || Boolean(contract?.criteria.some((c) => c.status === "failed"));
  let status: ReceiptStatus;
  let exitCode: number;
  if (guardFailed) {
    status = "guard_violation";
    exitCode = EXIT.GUARD_VIOLATION;
  } else if (commandFailed) {
    status = "command_failed";
    exitCode = EXIT.COMMAND_FAILED;
  } else if (risk.level === "high" && !opts.ackHighRisk) {
    status = "high_risk_unapproved";
    exitCode = EXIT.HIGH_RISK;
  } else if (contract && contract.approvalReasons.length > 0) {
    status = "contract_unapproved";
    exitCode = EXIT.HIGH_RISK;
  } else if (contract?.criteria.some((c) => c.status === "needs_confirmation")) {
    status = "needs_confirmation";
    exitCode = EXIT.HIGH_RISK;
  } else {
    status = "passed";
    exitCode = EXIT.PASSED;
  }

  const receipt: Receipt = {
    schemaVersion: 1,
    timestamp: new Date().toISOString(),
    gitHead: changes.head,
    base: changes.base,
    baseSource: opts.base !== undefined ? "flag" : recordedBase !== null ? "start" : "head",
    diffSha256: changes.diffSha256,
    diffHash: changes.diffSha256,
    changedFiles: changes.files,
    riskLevel: risk.level,
    riskReasons: risk.reasons,
    highRiskAcknowledged: risk.level === "high" && opts.ackHighRisk,
    guards: allGuards,
    redToGreen: red.redToGreen,
    visualEvidence,
    commands,
    status,
    exitCode,
    configSource,
    verifyCommands: [...cfg.verifyCommands],
  };
  if (contract) receipt.contract = contract;
  if (affectedPackages) receipt.affectedPackages = affectedPackages;
  if (e2e) {
    receipt.e2e = e2e;
    if (e2e.ran) {
      if (e2e.screenshotPath) {
        const abs = path.isAbsolute(e2e.screenshotPath) ? e2e.screenshotPath : path.join(root, e2e.screenshotPath);
        const rel = path.relative(root, abs).split(path.sep).join("/") || path.basename(abs);
        if (!receipt.visualEvidence.screenshots.some((x) => x.path === rel)) {
          const buf = readFileSync(abs);
          receipt.visualEvidence.screenshots.push({ path: rel, sha256: createHash("sha256").update(buf).digest("hex"), sizeBytes: buf.byteLength });
        }
        receipt.visualEvidence.enabled = true;
      }
      if (e2e.previewUrl && !receipt.visualEvidence.previewUrl) {
        receipt.visualEvidence.previewUrl = e2e.previewUrl;
        receipt.visualEvidence.enabled = true;
      }
    }
  }

  mkdirSync(path.join(root, ".workflow"), { recursive: true });
  writeFileSync(path.join(root, ".workflow", "last-receipt.json"), JSON.stringify(receipt, null, 2) + "\n");
  return { receipt, exitCode, root };
}

export function formatReceipt(receipt: Receipt): string {
  const lines: string[] = [];
  lines.push(`sev verify: ${receipt.status} (exit ${receipt.exitCode})`);
  if (receipt.configSource === "inferred") {
    lines.push(`config: inferred (no workflow.config.json; verifyCommands auto-detected: ${receipt.verifyCommands.join(", ")})`);
  }
  const baseId = /^[0-9a-f]{40,64}$/.test(receipt.base) ? receipt.base.slice(0, 12) : receipt.base;
  if (receipt.baseSource === "start") lines.push(`base: ${baseId} (recorded by sev start)`);
  else if (receipt.baseSource === "head") lines.push(`base: HEAD ${baseId} (earlier commits are not checked; run sev start before a task, or pass --base)`);
  else lines.push(`base: ${baseId}`);
  lines.push(`risk: ${receipt.riskLevel}${receipt.highRiskAcknowledged ? " (acknowledged)" : ""}`);
  for (const reason of receipt.riskReasons) lines.push(`  - ${reason}`);
  lines.push(`changed files: ${receipt.changedFiles.length}`);
  for (const [name, guard] of Object.entries(receipt.guards)) {
    lines.push(`guard ${name}: ${guard.ok ? "ok" : "VIOLATION"}`);
    for (const v of guard.violations) lines.push(`  - ${v.file}: ${v.detail}`);
  }
  if (receipt.contract) lines.push(...contractLines(receipt.contract));
  const rtg = receipt.redToGreen;
  lines.push(
    `red -> green: ${rtg.recorded ? `recorded (${rtg.command}), passes now: ${rtg.passedNow ? "yes" : "no"}${rtg.failsOnOldCode === false ? ", but it also passes on the old code" : ""}` : "not recorded"}${rtg.required ? " (required)" : ""}`,
  );
  if (receipt.affectedPackages) {
    const a = receipt.affectedPackages;
    lines.push(`monorepo scope: affected (${a.source}); ${a.reason}; skipped: ${a.skipped.join(", ") || "(none)"}`);
  }
  for (const c of receipt.commands) {
    lines.push(`command \`${c.command}\`${c.package ? ` [${c.package}]` : ""}: exit ${c.exitCode ?? "null"}${c.signal ? ` (${c.signal})` : ""} in ${c.durationMs}ms`);
    if (c.exitCode !== 0) {
      if (c.stdout.trim()) lines.push(indent(c.stdout.trimEnd()));
      if (c.stderr.trim()) lines.push(indent(c.stderr.trimEnd()));
    }
  }
  const cg = receipt.guards.customGuards;
  if (cg) {
    for (const g of cg.results) lines.push(`custom guard ${g.name}: ${g.status}`);
  }
  if (receipt.e2e) {
    const e = receipt.e2e;
    if (!e.ran) lines.push(`e2e: skipped (${e.skippedReason})`);
    else {
      lines.push(`e2e: ${e.ok ? "passed" : "FAILED"}${e.server ? `; server ${e.server.ready === false ? "not ready" : "started"}, stopped: ${e.server.stopped ? "yes" : "no"}` : ""}`);
      for (const c of e.commands) {
        lines.push(`  command \`${c.command}\`: exit ${c.exitCode ?? "null"} in ${c.durationMs}ms`);
        if (c.exitCode !== 0) {
          if (c.stdout.trim()) lines.push(indent(c.stdout.trimEnd()));
          if (c.stderr.trim()) lines.push(indent(c.stderr.trimEnd()));
        }
      }
    }
  }
  if (receipt.visualEvidence.enabled) {
    lines.push(`visual evidence: preview ${receipt.visualEvidence.previewUrl ?? "(none)"}, ${receipt.visualEvidence.screenshots.length} screenshot(s)`);
  }
  if (receipt.status === "high_risk_unapproved") {
    lines.push("high-risk change requires human approval; see .workflow/skills/risk-escalation/SKILL.md");
  }
  lines.push("receipt: .workflow/last-receipt.json");
  return lines.join("\n");
}

const CRITERION_LABEL = { proven: "PROVEN", failed: "FAILED", confirmed: "CONFIRMED by a person", needs_confirmation: "NEEDS CONFIRMATION" } as const;

function contractLines(c: ContractResult): string[] {
  const lines = [`acceptance contract: ${c.criteria.filter((x) => x.status === "proven" || x.status === "confirmed").length}/${c.criteria.length} criteria met${c.approved ? ", approved" : ""}`];
  for (const x of c.criteria) {
    lines.push(`  - ${x.id}: ${CRITERION_LABEL[x.status]} — ${x.statement} (${x.command ? `\`${x.command}\`` : x.manual})`);
    if (x.output) lines.push(indent(x.output));
  }
  if (c.approvalReasons.length > 0) lines.push("  the contract needs human approval (sev contract --approve):", ...c.approvalReasons.map((r) => `    - ${r}`));
  const pending = c.criteria.filter((x) => x.status === "needs_confirmation");
  if (pending.length > 0) lines.push(`  after checking, a person confirms with: sev verify ${pending.map((x) => `--confirm ${x.id}`).join(" ")}`);
  return lines;
}

function indent(text: string): string {
  return text
    .split("\n")
    .map((l) => "    " + l)
    .join("\n");
}

export function receiptExists(root: string): boolean {
  return existsSync(path.join(root, ".workflow", "last-receipt.json"));
}
