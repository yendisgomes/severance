import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { CustomSpecialist, ReviewRole } from "./config.js";
import { matchesAny } from "./glob.js";

export interface SpecialistInput {
  changedFiles: string[];
  riskLevel: "low" | "medium" | "high";
  diffChars: number;
}

export interface SpecialistTrigger {
  role: Exclude<ReviewRole, "general">;
  reason: string;
}

const SECURITY_RE = /(^|[\/._-])(auth|authn|authz|security|secrets?|credentials?|permissions?|payments?|billing|middleware|sessions?|jwt|oauth|crypto|passwords?|tokens?)([\/._-]|$)/i;
const DATA_RE = /(^|[\/._-])(migrations?|migrate|schema|schemas|sql|db|database|prisma|drizzle|knex|sequelize|typeorm|models?)([\/._-]|$)|\.(sql|prisma)$/i;

export const LARGE_DIFF_FILES = 10;
export const LARGE_DIFF_CHARS = 20000;

function topLevelModule(file: string): string {
  const parts = file.split("/");
  return parts.length > 1 ? parts[0]! : ".";
}

/** Decide which specialist reviewers a diff warrants. */
export function specialistTriggers(input: SpecialistInput): SpecialistTrigger[] {
  const files = input.changedFiles.filter((f) => !f.startsWith(".workflow/"));
  const out: SpecialistTrigger[] = [];
  const secHits = files.filter((f) => SECURITY_RE.test(f));
  if (secHits.length > 0) out.push({ role: "security", reason: `security-sensitive paths: ${secHits.slice(0, 5).join(", ")}` });
  else if (input.riskLevel === "high") out.push({ role: "security", reason: "receipt risk is high" });
  const dataHits = files.filter((f) => DATA_RE.test(f));
  if (dataHits.length > 0) out.push({ role: "data", reason: `data/schema paths: ${dataHits.slice(0, 5).join(", ")}` });
  const modules = new Set(files.map(topLevelModule));
  if (modules.size >= 3) out.push({ role: "architecture", reason: `changes span ${modules.size} top-level modules (${[...modules].slice(0, 6).join(", ")})` });
  else if (files.length >= LARGE_DIFF_FILES) out.push({ role: "architecture", reason: `large diff: ${files.length} files` });
  else if (input.diffChars >= LARGE_DIFF_CHARS) out.push({ role: "architecture", reason: `large diff: ${input.diffChars} chars` });
  return out;
}

export const SPECIALIST_RUBRICS: Record<ReviewRole, string[]> = {
  general: [],
  security: [
    "Authentication and authorization checks on every new or changed entry point; no bypass path.",
    "Secrets, tokens, and credentials are not hard-coded, logged, or returned in responses.",
    "Untrusted input is validated; injection (SQL, command, path, template), XSS/CSRF, and SSRF risks are handled.",
    "Permission changes fail closed; payment/billing flows are idempotent and cannot be tampered with client-side.",
  ],
  data: [
    "Schema changes and migrations are correct, reversible or safely forward-only, and consistent with the models/ORM.",
    "Queries are parameterized, transactional where needed, and do not lose or corrupt existing data.",
    "Indexes, constraints, nullability, and defaults match the intended invariants; no N+1 regressions introduced.",
    "Backfills and destructive operations (DROP, DELETE without WHERE, type narrowing) are explicitly safe.",
  ],
  architecture: [
    "The change respects existing module boundaries, layering, and public contracts; no unintended coupling.",
    "Cross-module changes are consistent: callers, types, and configuration are updated together.",
    "No duplicated logic or unnecessary abstractions; naming and structure match the codebase.",
    "Performance and scalability risks from the broader change are identified.",
  ],
};

const SKILL_NAMES: Record<ReviewRole, string | null> = {
  general: null,
  security: "specialist-security",
  data: "specialist-data",
  architecture: "specialist-architecture",
};

export function specialistSection(role: ReviewRole, workdir: string): string[] {
  if (role === "general") return [];
  const lines = [`## Specialist lens: ${role}`, "", `You are the ${role} specialist reviewer. Focus on the ${role} aspects below; still reject any critical issue you find.`, ""];
  for (const r of SPECIALIST_RUBRICS[role]) lines.push(`- ${r}`);
  const skill = SKILL_NAMES[role];
  if (skill) {
    const file = path.join(workdir, ".workflow", "skills", skill, "SKILL.md");
    if (existsSync(file)) lines.push("", readFileSync(file, "utf8").trim());
  }
  lines.push("");
  return lines;
}

/** Custom specialists (workflow.config.json customSpecialists) whose pathPatterns match a changed file. */
export function customSpecialistTriggers(specialists: readonly CustomSpecialist[] | undefined, changedFiles: string[]): { specialist: CustomSpecialist; reason: string }[] {
  if (!specialists || specialists.length === 0) return [];
  const files = changedFiles.filter((f) => !f.startsWith(".workflow/"));
  const out: { specialist: CustomSpecialist; reason: string }[] = [];
  for (const specialist of specialists) {
    const hits = files.filter((f) => matchesAny(f, specialist.pathPatterns));
    if (hits.length > 0) out.push({ specialist, reason: `custom specialist "${specialist.name}" matched: ${hits.slice(0, 5).join(", ")}` });
  }
  return out;
}

/** Prompt section for a custom specialist reviewer. */
export function customSpecialistSection(name: string, instructions: string): string[] {
  return [
    `## Specialist lens: ${name}`,
    "",
    `You are the "${name}" specialist reviewer configured by this repository. Apply the instructions below; still reject any critical issue you find.`,
    "",
    instructions.trim(),
    "",
  ];
}
