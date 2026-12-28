import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { detectStack } from "./detect.js";
import { git } from "./git.js";

export interface VisualEvidenceConfig {
  enabled: boolean;
  previewUrl?: string;
  screenshots?: string[];
}

export type RiskLevelName = "low" | "medium" | "high";
export type ApprovalMinRisk = RiskLevelName | "never";

export interface AcceptanceConfig {
  /** Fail verification when no acceptance contract is locked. */
  required: boolean;
  /** Lowest risk at which a person must approve the contract. */
  approvalMinRisk: ApprovalMinRisk;
}

/** Per-phase routing. Every field is optional and falls back to the global runner settings. */
export interface PhaseRouting {
  adapter?: string;
  model?: string;
  adapterCmd?: string;
  /** Extra CLI arguments appended (shell-quoted) to the resolved adapter command. */
  extraArgs?: string[];
}

export const REVIEW_ROLES = ["general", "security", "data", "architecture"] as const;
export type ReviewRole = (typeof REVIEW_ROLES)[number];

export const PLAN_MODES = ["never", "auto", "always"] as const;
export type PlanMode = (typeof PLAN_MODES)[number];

/** Ergonomic defaults for run/plan. */
export interface ExecutionConfig {
  /** Adapter used when no --adapter and no runner.adapter is configured. */
  defaultAdapter?: string;
  /** Use an isolated worktree when neither --worktree nor --no-worktree is passed. Overrides runner.useWorktree when set. */
  defaultWorktree?: boolean;
  /** never: plan only with --plan; auto: plan complex tasks; always: plan every task. */
  planMode: PlanMode;
  /** Completion notification. Default "none". */
  notify?: NotifyMode;
  notifyWebhookUrl?: string;
}

export interface ReviewPanelMember {
  adapter: string;
  model?: string;
  adapterCmd?: string;
  label?: string;
  /** Specialist lens. Default "general". */
  role?: ReviewRole;
  extraArgs?: string[];
}

export interface RunnerConfig {
  adapter: string;
  adapterCmd?: string;
  useWorktree: boolean;
  timeoutMs: number;
  /** Credential variables agents may see besides their own login. "NAME" or "PREFIX_*". */
  passEnv: string[];
  implement?: PhaseRouting;
  review?: PhaseRouting;
  reviewPanel?: ReviewPanelMember[];
  reviewPanelMinRisk: RiskLevelName;
  architect?: PhaseRouting;
  /** Add risk-driven specialist reviewers (security, data, architecture). Default: true when reviewPanel is configured, else false. */
  autoSpecialists?: boolean;
  /** True when runner.adapter was set explicitly in workflow.config.json. */
  adapterExplicit?: boolean;
}


export interface E2eConfig {
  commands: string[];
  startServerCommand?: string;
  readyUrl?: string;
  readyTimeoutMs: number;
  screenshotPath?: string;
  previewUrl?: string;
  runWhenPathsMatch: string[];
}

export interface PackageConfig {
  name: string;
  path: string;
  verifyCommands: string[];
}

export type VerifyScope = "all" | "affected";

export interface CustomGuard {
  name: string;
  command: string;
  onFail: "block" | "warn";
  pathPatterns?: string[];
}

export interface CustomSpecialist {
  name: string;
  pathPatterns: string[];
  instructions: string;
  adapter?: string;
  model?: string;
  adapterCmd?: string;
}

export const NOTIFY_MODES = ["none", "os", "webhook"] as const;
export type NotifyMode = (typeof NOTIFY_MODES)[number];

export interface WorkflowConfig {
  verifyCommands: string[];
  protectedPaths: string[];
  highRiskPatterns: string[];
  forbidTestDeletion: boolean;
  forbidTestWeakening: boolean;
  maxFixCycles: number;
  requireRedProof: boolean;
  visualEvidence: VisualEvidenceConfig;
  runner: RunnerConfig;
  acceptance: AcceptanceConfig;
  execution: ExecutionConfig;
  phases: { architect?: PhaseRouting };
  /** Optional E2E / visual verification stage. */
  e2e?: E2eConfig;
  /** "affected" runs only the verifyCommands of packages touched by the diff. Default "all". */
  verifyScope: VerifyScope;
  packages?: PackageConfig[];
  customGuards: CustomGuard[];
  customSpecialists: CustomSpecialist[];
}

export function autoSpecialistsEnabled(runner: RunnerConfig): boolean {
  if (runner.autoSpecialists !== undefined) return runner.autoSpecialists;
  return (runner.reviewPanel?.length ?? 0) > 0;
}

export const CONFIG_FILE = "workflow.config.json";

export const DEFAULT_CONFIG: WorkflowConfig = {
  verifyCommands: ["npm test"],
  protectedPaths: [".env", ".env.*", "**/.env", "**/.env.*", "secrets/**", "**/secrets/**"],
  highRiskPatterns: ["migrations/**", "**/migrations/**", "auth/**", "**/auth/**", "**/*auth*", "payment/**", "**/payment/**", "payments/**", "**/payments/**", "billing/**", "**/billing/**", "**/*payment*", "**/*Payment*", "**/*billing*", "**/*Billing*", "**/schema.prisma", "**/*.sql", ".github/workflows/**"],
  forbidTestDeletion: true,
  forbidTestWeakening: true,
  maxFixCycles: 3,
  requireRedProof: false,
  visualEvidence: { enabled: false },
  acceptance: { required: false, approvalMinRisk: "medium" },
  runner: { adapter: "claude", useWorktree: false, timeoutMs: 30 * 60 * 1000, passEnv: [], reviewPanelMinRisk: "low" },
  execution: { planMode: "auto" },
  phases: {},
  verifyScope: "all",
  customGuards: [],
  customSpecialists: [],
};

export class ConfigError extends Error {}

function stringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) {
    throw new ConfigError(`${CONFIG_FILE}: "${field}" must be an array of strings`);
  }
  return value as string[];
}

const ADAPTER_NAMES = ["claude", "codex", "cursor", "opencode", "custom"];
const RISK_NAMES = ["low", "medium", "high"];

function optionalString(obj: Record<string, unknown>, key: string, field: string): string | undefined {
  if (obj[key] === undefined) return undefined;
  if (typeof obj[key] !== "string") throw new ConfigError(`${CONFIG_FILE}: "${field}" must be a string`);
  return obj[key] as string;
}

function parseRouting(value: unknown, field: string, requireAdapter: boolean): PhaseRouting {
  if (!isObject(value)) throw new ConfigError(`${CONFIG_FILE}: "${field}" must be an object`);
  const out: PhaseRouting = {};
  const adapter = optionalString(value, "adapter", `${field}.adapter`);
  if (adapter !== undefined) {
    if (!ADAPTER_NAMES.includes(adapter)) {
      throw new ConfigError(`${CONFIG_FILE}: "${field}.adapter" must be one of ${ADAPTER_NAMES.join(", ")}`);
    }
    out.adapter = adapter;
  } else if (requireAdapter) {
    throw new ConfigError(`${CONFIG_FILE}: "${field}.adapter" is required`);
  }
  const model = optionalString(value, "model", `${field}.model`);
  if (model !== undefined) out.model = model;
  const cmd = optionalString(value, "adapterCmd", `${field}.adapterCmd`);
  if (cmd !== undefined) out.adapterCmd = cmd;
  if (value.extraArgs !== undefined) out.extraArgs = stringArray(value.extraArgs, `${field}.extraArgs`);
  return out;
}

function optionalBoolean(obj: Record<string, unknown>, key: string, field: string): boolean | undefined {
  if (obj[key] === undefined) return undefined;
  if (typeof obj[key] !== "boolean") throw new ConfigError(`${CONFIG_FILE}: "${field}" must be a boolean`);
  return obj[key] as boolean;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}


function parseE2e(value: unknown): E2eConfig {
  if (!isObject(value)) throw new ConfigError(`${CONFIG_FILE}: "e2e" must be an object`);
  const out: E2eConfig = { commands: [], readyTimeoutMs: 15000, runWhenPathsMatch: [] };
  if (value.commands !== undefined) out.commands = stringArray(value.commands, "e2e.commands");
  for (const key of ["startServerCommand", "readyUrl", "screenshotPath", "previewUrl"] as const) {
    const v = optionalString(value, key, `e2e.${key}`);
    if (v !== undefined && v.trim() !== "") out[key] = v;
  }
  if (value.readyTimeoutMs !== undefined) {
    if (typeof value.readyTimeoutMs !== "number" || value.readyTimeoutMs <= 0) throw new ConfigError(`${CONFIG_FILE}: "e2e.readyTimeoutMs" must be a positive number`);
    out.readyTimeoutMs = value.readyTimeoutMs;
  }
  if (value.runWhenPathsMatch !== undefined) out.runWhenPathsMatch = stringArray(value.runWhenPathsMatch, "e2e.runWhenPathsMatch");
  return out;
}

function parsePackages(value: unknown): PackageConfig[] {
  if (!Array.isArray(value)) throw new ConfigError(`${CONFIG_FILE}: "packages" must be an array`);
  return value.map((p, i) => {
    if (!isObject(p)) throw new ConfigError(`${CONFIG_FILE}: "packages[${i}]" must be an object`);
    const name = optionalString(p, "name", `packages[${i}].name`);
    const pkgPath = optionalString(p, "path", `packages[${i}].path`);
    if (!pkgPath) throw new ConfigError(`${CONFIG_FILE}: "packages[${i}].path" is required`);
    const verifyCommands = p.verifyCommands === undefined ? [] : stringArray(p.verifyCommands, `packages[${i}].verifyCommands`);
    return { name: name ?? pkgPath, path: pkgPath.replace(/^\.\//, "").replace(/\/+$/, ""), verifyCommands };
  });
}

function parseCustomGuards(value: unknown): CustomGuard[] {
  if (!Array.isArray(value)) throw new ConfigError(`${CONFIG_FILE}: "customGuards" must be an array`);
  return value.map((g, i) => {
    if (!isObject(g)) throw new ConfigError(`${CONFIG_FILE}: "customGuards[${i}]" must be an object`);
    const name = optionalString(g, "name", `customGuards[${i}].name`);
    const command = optionalString(g, "command", `customGuards[${i}].command`);
    if (!name || !command) throw new ConfigError(`${CONFIG_FILE}: "customGuards[${i}]" requires "name" and "command"`);
    const onFail = optionalString(g, "onFail", `customGuards[${i}].onFail`) ?? "block";
    if (onFail !== "block" && onFail !== "warn") throw new ConfigError(`${CONFIG_FILE}: "customGuards[${i}].onFail" must be "block" or "warn"`);
    const guard: CustomGuard = { name, command, onFail };
    if (g.pathPatterns !== undefined) guard.pathPatterns = stringArray(g.pathPatterns, `customGuards[${i}].pathPatterns`);
    return guard;
  });
}

function parseCustomSpecialists(value: unknown): CustomSpecialist[] {
  if (!Array.isArray(value)) throw new ConfigError(`${CONFIG_FILE}: "customSpecialists" must be an array`);
  return value.map((s, i) => {
    if (!isObject(s)) throw new ConfigError(`${CONFIG_FILE}: "customSpecialists[${i}]" must be an object`);
    const name = optionalString(s, "name", `customSpecialists[${i}].name`);
    const instructions = optionalString(s, "instructions", `customSpecialists[${i}].instructions`);
    if (!name || !instructions) throw new ConfigError(`${CONFIG_FILE}: "customSpecialists[${i}]" requires "name" and "instructions"`);
    if (s.pathPatterns === undefined) throw new ConfigError(`${CONFIG_FILE}: "customSpecialists[${i}].pathPatterns" is required`);
    const spec: CustomSpecialist = { name, instructions, pathPatterns: stringArray(s.pathPatterns, `customSpecialists[${i}].pathPatterns`) };
    const adapter = optionalString(s, "adapter", `customSpecialists[${i}].adapter`);
    if (adapter !== undefined) {
      if (!ADAPTER_NAMES.includes(adapter)) throw new ConfigError(`${CONFIG_FILE}: "customSpecialists[${i}].adapter" must be one of ${ADAPTER_NAMES.join(", ")}`);
      spec.adapter = adapter;
    }
    const model = optionalString(s, "model", `customSpecialists[${i}].model`);
    if (model !== undefined) spec.model = model;
    const cmd = optionalString(s, "adapterCmd", `customSpecialists[${i}].adapterCmd`);
    if (cmd !== undefined) spec.adapterCmd = cmd;
    return spec;
  });
}

export type ConfigSource = "file" | "inferred";

export interface LoadedConfig {
  config: WorkflowConfig;
  /** "file" when workflow.config.json exists, "inferred" when defaults + detected verifyCommands were used. */
  source: ConfigSource;
}

function cloneDefaults(): WorkflowConfig {
  return {
    ...DEFAULT_CONFIG,
    verifyCommands: [...DEFAULT_CONFIG.verifyCommands],
    protectedPaths: [...DEFAULT_CONFIG.protectedPaths],
    highRiskPatterns: [...DEFAULT_CONFIG.highRiskPatterns],
    visualEvidence: { ...DEFAULT_CONFIG.visualEvidence },
    acceptance: { ...DEFAULT_CONFIG.acceptance },
    runner: { ...DEFAULT_CONFIG.runner },
    execution: { ...DEFAULT_CONFIG.execution },
    phases: {},
    verifyScope: "all",
    customGuards: [],
    customSpecialists: [],
  };
}

/**
 * Load workflow.config.json, or, when it does not exist, fall back to the defaults with
 * verifyCommands detected from the repository stack (zero-config mode).
 */
export function loadConfigWithSource(root: string): LoadedConfig {
  if (!existsSync(path.join(root, CONFIG_FILE))) {
    const config = cloneDefaults();
    config.verifyCommands = [...detectStack(root).verifyCommands];
    return { config, source: "inferred" };
  }
  return { config: loadConfig(root), source: "file" };
}

/**
 * Load workflow.config.json from the git base commit (preventing an implementer from
 * weakening verifyCommands or guards in the working tree). Falls back to loadConfigWithSource
 * only when the repository has no commits yet (base === null).
 */
export function loadConfigAtBase(root: string, base: string | null): LoadedConfig {
  if (base === null) return loadConfigWithSource(root);
  const res = git(root, ["show", `${base}:${CONFIG_FILE}`], true);
  if (res.code === 0) {
    return { config: parseConfigJson(res.stdout.toString("utf8")), source: "file" };
  }
  // Absent at base commit: use inferred defaults, never an untracked working-tree config.
  const config = cloneDefaults();
  config.verifyCommands = [...detectStack(root).verifyCommands];
  return { config, source: "inferred" };
}

export function loadConfig(root: string): WorkflowConfig {
  const file = path.join(root, CONFIG_FILE);
  if (!existsSync(file)) return loadConfigWithSource(root).config;
  return parseConfigJson(readFileSync(file, "utf8"));
}

export function parseConfigJson(text: string): WorkflowConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new ConfigError(`${CONFIG_FILE} is not valid JSON: ${(err as Error).message}`);
  }
  if (!isObject(raw)) throw new ConfigError(`${CONFIG_FILE} must contain a JSON object`);
  const obj = raw;
  const cfg: WorkflowConfig = {
    ...DEFAULT_CONFIG,
    visualEvidence: { ...DEFAULT_CONFIG.visualEvidence },
    acceptance: { ...DEFAULT_CONFIG.acceptance },
    runner: { ...DEFAULT_CONFIG.runner },
    execution: { ...DEFAULT_CONFIG.execution },
    phases: {},
    verifyScope: "all",
    customGuards: [],
    customSpecialists: [],
  };
  if (obj.verifyCommands !== undefined) cfg.verifyCommands = stringArray(obj.verifyCommands, "verifyCommands");
  if (obj.protectedPaths !== undefined) cfg.protectedPaths = stringArray(obj.protectedPaths, "protectedPaths");
  if (obj.highRiskPatterns !== undefined) cfg.highRiskPatterns = stringArray(obj.highRiskPatterns, "highRiskPatterns");
  for (const key of ["forbidTestDeletion", "forbidTestWeakening", "requireRedProof"] as const) {
    if (obj[key] !== undefined) {
      if (typeof obj[key] !== "boolean") throw new ConfigError(`${CONFIG_FILE}: "${key}" must be a boolean`);
      cfg[key] = obj[key] as boolean;
    }
  }
  if (obj.maxFixCycles !== undefined) {
    if (typeof obj.maxFixCycles !== "number" || !Number.isInteger(obj.maxFixCycles) || obj.maxFixCycles < 1) {
      throw new ConfigError(`${CONFIG_FILE}: "maxFixCycles" must be a positive integer`);
    }
    cfg.maxFixCycles = obj.maxFixCycles;
  }
  if (obj.visualEvidence !== undefined) {
    if (!isObject(obj.visualEvidence)) throw new ConfigError(`${CONFIG_FILE}: "visualEvidence" must be an object`);
    const ve = obj.visualEvidence;
    if (ve.enabled !== undefined) {
      if (typeof ve.enabled !== "boolean") throw new ConfigError(`${CONFIG_FILE}: "visualEvidence.enabled" must be a boolean`);
      cfg.visualEvidence.enabled = ve.enabled;
    }
    if (ve.previewUrl !== undefined) {
      if (typeof ve.previewUrl !== "string") throw new ConfigError(`${CONFIG_FILE}: "visualEvidence.previewUrl" must be a string`);
      cfg.visualEvidence.previewUrl = ve.previewUrl;
    }
    if (ve.screenshots !== undefined) cfg.visualEvidence.screenshots = stringArray(ve.screenshots, "visualEvidence.screenshots");
  }
  if (obj.acceptance !== undefined) {
    if (!isObject(obj.acceptance)) throw new ConfigError(`${CONFIG_FILE}: "acceptance" must be an object`);
    const min = obj.acceptance.approvalMinRisk ?? DEFAULT_CONFIG.acceptance.approvalMinRisk;
    if (typeof min !== "string" || ![...RISK_NAMES, "never"].includes(min)) {
      throw new ConfigError(`${CONFIG_FILE}: "acceptance.approvalMinRisk" must be one of ${RISK_NAMES.join(", ")}, never`);
    }
    cfg.acceptance = { required: optionalBoolean(obj.acceptance, "required", "acceptance.required") ?? false, approvalMinRisk: min as ApprovalMinRisk };
  }
  if (obj.runner !== undefined) {
    if (!isObject(obj.runner)) throw new ConfigError(`${CONFIG_FILE}: "runner" must be an object`);
    const r = obj.runner;
    if (r.adapter !== undefined) {
      if (typeof r.adapter !== "string") throw new ConfigError(`${CONFIG_FILE}: "runner.adapter" must be a string`);
      cfg.runner.adapter = r.adapter;
      cfg.runner.adapterExplicit = true;
    }
    if (r.adapterCmd !== undefined) {
      if (typeof r.adapterCmd !== "string") throw new ConfigError(`${CONFIG_FILE}: "runner.adapterCmd" must be a string`);
      cfg.runner.adapterCmd = r.adapterCmd;
    }
    if (r.useWorktree !== undefined) {
      if (typeof r.useWorktree !== "boolean") throw new ConfigError(`${CONFIG_FILE}: "runner.useWorktree" must be a boolean`);
      cfg.runner.useWorktree = r.useWorktree;
    }
    if (r.timeoutMs !== undefined) {
      if (typeof r.timeoutMs !== "number" || r.timeoutMs <= 0) throw new ConfigError(`${CONFIG_FILE}: "runner.timeoutMs" must be a positive number`);
      cfg.runner.timeoutMs = r.timeoutMs;
    }
    if (r.passEnv !== undefined) cfg.runner.passEnv = stringArray(r.passEnv, "runner.passEnv");
    if (r.implement !== undefined) cfg.runner.implement = parseRouting(r.implement, "runner.implement", false);
    if (r.review !== undefined) cfg.runner.review = parseRouting(r.review, "runner.review", false);
    if (r.reviewPanel !== undefined) {
      if (!Array.isArray(r.reviewPanel)) throw new ConfigError(`${CONFIG_FILE}: "runner.reviewPanel" must be an array`);
      cfg.runner.reviewPanel = r.reviewPanel.map((m, i) => {
        const routing = parseRouting(m, `runner.reviewPanel[${i}]`, true);
        const member: ReviewPanelMember = { adapter: routing.adapter! };
        if (routing.model !== undefined) member.model = routing.model;
        if (routing.adapterCmd !== undefined) member.adapterCmd = routing.adapterCmd;
        const label = optionalString(m as Record<string, unknown>, "label", `runner.reviewPanel[${i}].label`);
        if (label !== undefined) member.label = label;
        if (routing.extraArgs !== undefined) member.extraArgs = routing.extraArgs;
        const role = optionalString(m as Record<string, unknown>, "role", `runner.reviewPanel[${i}].role`);
        if (role !== undefined) {
          if (!(REVIEW_ROLES as readonly string[]).includes(role)) {
            throw new ConfigError(`${CONFIG_FILE}: "runner.reviewPanel[${i}].role" must be one of ${REVIEW_ROLES.join(", ")}`);
          }
          member.role = role as ReviewRole;
        }
        return member;
      });
    }
    if (r.reviewPanelMinRisk !== undefined) {
      if (typeof r.reviewPanelMinRisk !== "string" || !RISK_NAMES.includes(r.reviewPanelMinRisk)) {
        throw new ConfigError(`${CONFIG_FILE}: "runner.reviewPanelMinRisk" must be one of ${RISK_NAMES.join(", ")}`);
      }
      cfg.runner.reviewPanelMinRisk = r.reviewPanelMinRisk as RiskLevelName;
    }
    if (r.architect !== undefined) cfg.runner.architect = parseRouting(r.architect, "runner.architect", false);
    const auto = optionalBoolean(r, "autoSpecialists", "runner.autoSpecialists");
    if (auto !== undefined) cfg.runner.autoSpecialists = auto;
  }
  if (obj.phases !== undefined) {
    if (!isObject(obj.phases)) throw new ConfigError(`${CONFIG_FILE}: "phases" must be an object`);
    if (obj.phases.architect !== undefined) cfg.phases.architect = parseRouting(obj.phases.architect, "phases.architect", false);
  }
  if (obj.execution !== undefined) {
    if (!isObject(obj.execution)) throw new ConfigError(`${CONFIG_FILE}: "execution" must be an object`);
    const e = obj.execution;
    const adapter = optionalString(e, "defaultAdapter", "execution.defaultAdapter");
    if (adapter !== undefined) {
      if (!ADAPTER_NAMES.includes(adapter)) throw new ConfigError(`${CONFIG_FILE}: "execution.defaultAdapter" must be one of ${ADAPTER_NAMES.join(", ")}`);
      cfg.execution.defaultAdapter = adapter;
    }
    const wt = optionalBoolean(e, "defaultWorktree", "execution.defaultWorktree");
    if (wt !== undefined) cfg.execution.defaultWorktree = wt;
    if (e.planMode !== undefined) {
      if (typeof e.planMode !== "string" || !(PLAN_MODES as readonly string[]).includes(e.planMode)) {
        throw new ConfigError(`${CONFIG_FILE}: "execution.planMode" must be one of ${PLAN_MODES.join(", ")}`);
      }
      cfg.execution.planMode = e.planMode as PlanMode;
    }
    const auto = optionalBoolean(e, "autoSpecialists", "execution.autoSpecialists");
    if (auto !== undefined && cfg.runner.autoSpecialists === undefined) cfg.runner.autoSpecialists = auto;
  }
  if (obj.e2e !== undefined) cfg.e2e = parseE2e(obj.e2e);
  if (obj.verifyScope !== undefined) {
    if (obj.verifyScope !== "all" && obj.verifyScope !== "affected") throw new ConfigError(`${CONFIG_FILE}: "verifyScope" must be "all" or "affected"`);
    cfg.verifyScope = obj.verifyScope;
  }
  if (obj.packages !== undefined) cfg.packages = parsePackages(obj.packages);
  if (obj.customGuards !== undefined) cfg.customGuards = parseCustomGuards(obj.customGuards);
  if (obj.customSpecialists !== undefined) cfg.customSpecialists = parseCustomSpecialists(obj.customSpecialists);
  if (obj.execution !== undefined && isObject(obj.execution)) {
    const e = obj.execution;
    if (e.notify !== undefined) {
      if (typeof e.notify !== "string" || !(NOTIFY_MODES as readonly string[]).includes(e.notify)) {
        throw new ConfigError(`${CONFIG_FILE}: "execution.notify" must be one of ${NOTIFY_MODES.join(", ")}`);
      }
      cfg.execution.notify = e.notify as NotifyMode;
    }
    const url = optionalString(e, "notifyWebhookUrl", "execution.notifyWebhookUrl");
    if (url !== undefined) cfg.execution.notifyWebhookUrl = url;
  }
  return cfg;
}
