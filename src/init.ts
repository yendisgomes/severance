import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { detectStack } from "./detect.js";

export const TARGETS = ["cursor", "claude", "codex", "devin", "opencode"] as const;
export type Target = (typeof TARGETS)[number];

export interface InitOptions {
  cwd: string;
  targets: Target[];
  force: boolean;
  ci: boolean;
  /** Skip creating AGENTS.md, CLAUDE.md, and the Cursor pointer rule (no root docs). */
  isolated?: boolean;
}

export interface InitResult {
  created: string[];
  skipped: string[];
  overwritten: string[];
  notes: string[];
}

export class InitError extends Error {}

/** templates/ sits next to dist/ (and next to src/ when run from source). */
export function templatesDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [path.resolve(here, "..", "templates"), path.resolve(here, "..", "..", "templates")];
  for (const c of candidates) if (existsSync(c)) return c;
  throw new InitError("templates directory not found in the installed package");
}

const CORE_FILES: [string, string][] = [
  ["AGENTS.md", "AGENTS.md"],
  [".workflow/skills/implement/SKILL.md", ".workflow/skills/implement/SKILL.md"],
  [".workflow/skills/adversarial-review/SKILL.md", ".workflow/skills/adversarial-review/SKILL.md"],
  [".workflow/skills/risk-escalation/SKILL.md", ".workflow/skills/risk-escalation/SKILL.md"],
  [".workflow/skills/architect-plan/SKILL.md", ".workflow/skills/architect-plan/SKILL.md"],
  [".workflow/skills/specialist-security/SKILL.md", ".workflow/skills/specialist-security/SKILL.md"],
  [".workflow/skills/specialist-data/SKILL.md", ".workflow/skills/specialist-data/SKILL.md"],
  [".workflow/skills/specialist-architecture/SKILL.md", ".workflow/skills/specialist-architecture/SKILL.md"],
];

export const SLASH_COMMANDS = ["sev-run.md", "sev-plan.md", "sev-verify.md", "sev-pr.md"] as const;

/** Native slash commands per target: [template dir, destination dir]. */
const COMMAND_DIRS: Partial<Record<Target, [string, string]>> = {
  claude: ["commands/claude", ".claude/commands"],
  cursor: ["commands/cursor", ".cursor/commands"],
};

const ADAPTERS: Partial<Record<Target, [string, string]>> = {
  claude: ["adapters/CLAUDE.md", "CLAUDE.md"],
  cursor: ["adapters/severance.mdc", ".cursor/rules/severance.mdc"],
};

const NATIVE: Target[] = ["codex", "devin", "opencode"];

export const GITIGNORE_ENTRIES = [
  ".workflow/worktrees/",
  ".workflow/red-proof.json",
  ".workflow/run-report.json",
  ".workflow/run-report.md",
  ".workflow/prompts/",
  ".workflow/state.json",
  ".workflow/progress.md",
  ".workflow/plan.json",
  ".workflow/acceptance.json",
  ".workflow/telemetry.jsonl",
  ".workflow/e2e-server.log",
  ".workflow/pr-body.md",
];

export function parseTargets(value: string | undefined): Target[] {
  if (value === undefined || value.trim() === "" || value.trim() === "all") return [...TARGETS];
  const out: Target[] = [];
  for (const raw of value.split(",")) {
    const t = raw.trim().toLowerCase();
    if (!t) continue;
    if (!(TARGETS as readonly string[]).includes(t)) {
      throw new InitError(`unknown target "${t}". Valid targets: ${TARGETS.join(", ")}`);
    }
    if (!out.includes(t as Target)) out.push(t as Target);
  }
  return out;
}

/** Append missing workflow ignore entries to .gitignore. Returns true when the file changed. */
export function ensureGitignore(dir: string): "created" | "updated" | "unchanged" {
  const file = path.join(dir, ".gitignore");
  if (!existsSync(file)) {
    writeFileSync(file, GITIGNORE_ENTRIES.join("\n") + "\n");
    return "created";
  }
  const text = readFileSync(file, "utf8");
  const present = new Set(text.split(/\r?\n/).map((l) => l.trim()));
  const missing = GITIGNORE_ENTRIES.filter((e) => !present.has(e) && !present.has(e.replace(/\/$/, "")));
  if (missing.length === 0) return "unchanged";
  const prefix = text.length > 0 && !text.endsWith("\n") ? "\n" : "";
  appendFileSync(file, prefix + missing.join("\n") + "\n");
  return "updated";
}

export function init(opts: InitOptions): InitResult {
  const tpl = templatesDir();
  const result: InitResult = { created: [], skipped: [], overwritten: [], notes: [] };

  const place = (from: string, to: string) => {
    const src = path.join(tpl, from);
    const dest = path.join(opts.cwd, to);
    const exists = existsSync(dest);
    if (exists && !opts.force) {
      result.skipped.push(to);
      return;
    }
    if (exists && readFileSync(dest, "utf8") === readFileSync(src, "utf8")) {
      result.skipped.push(to);
      return;
    }
    mkdirSync(path.dirname(dest), { recursive: true });
    copyFileSync(src, dest);
    (exists ? result.overwritten : result.created).push(to);
  };

  for (const [from, to] of CORE_FILES) {
    if (opts.isolated && to === "AGENTS.md") continue;
    place(from, to);
  }

  // workflow.config.json: template plus auto-detected verifyCommands.
  const detection = detectStack(opts.cwd);
  const configDest = path.join(opts.cwd, "workflow.config.json");
  const configExists = existsSync(configDest);
  if (!configExists || opts.force) {
    const template = JSON.parse(readFileSync(path.join(tpl, "workflow.config.json"), "utf8")) as Record<string, unknown>;
    template.verifyCommands = detection.verifyCommands;
    writeFileSync(configDest, JSON.stringify(template, null, 2) + "\n");
    (configExists ? result.overwritten : result.created).push("workflow.config.json");
  } else {
    result.skipped.push("workflow.config.json");
  }
  result.notes.push(
    detection.stacks.length > 0
      ? `detected stack: ${detection.stacks.join(", ")}; verifyCommands: ${JSON.stringify(detection.verifyCommands)}`
      : `detected stack: unknown; verifyCommands set to a placeholder that fails until you edit workflow.config.json`,
  );
  if (configExists && !opts.force) result.notes.push("workflow.config.json already existed and was kept.");

  for (const target of opts.targets) {
    const adapter = ADAPTERS[target];
    if (adapter && !(opts.isolated && adapter[1] === "CLAUDE.md")) place(adapter[0], adapter[1]);
    const commands = COMMAND_DIRS[target];
    if (commands) for (const name of SLASH_COMMANDS) place(`${commands[0]}/${name}`, `${commands[1]}/${name}`);
  }

  if (opts.ci) place("ci/severance-verify.yml", ".github/workflows/severance-verify.yml");

  const gi = ensureGitignore(opts.cwd);
  if (gi === "created") result.created.push(".gitignore");
  else if (gi === "updated") result.notes.push(".gitignore updated with workflow entries.");

  const native = opts.targets.filter((t) => NATIVE.includes(t));
  if (opts.isolated) {
    result.notes.push("isolated: AGENTS.md and CLAUDE.md were not created. Use `sev install` to add the orchestrator skill in .claude/skills, .cursor/skills, and .agents/skills.");
  } else if (native.length > 0) {
    result.notes.push(`${native.join(", ")} read AGENTS.md natively; no adapter file is needed.`);
  }
  if (result.skipped.length > 0 && !opts.force) {
    result.notes.push("existing files were left unchanged; rerun with --force to overwrite them.");
  }
  return result;
}
