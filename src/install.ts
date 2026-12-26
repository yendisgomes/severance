import { existsSync, mkdirSync, readFileSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { SLASH_COMMANDS, TARGETS, templatesDir, type Target } from "./init.js";

export class InstallError extends Error {}

export const INSTALL_TARGETS = ["claude", "cursor", "codex"] as const;
export type InstallTarget = (typeof INSTALL_TARGETS)[number];

export const ROOT_SKILL_TEMPLATE = "skills/severance/SKILL.md";
const MANIFEST_REL = ".severance/install-manifest.json";

export type InstallAction = "install" | "status" | "uninstall";
export type FileState =
  | "created"
  | "overwritten"
  | "unchanged"
  | "kept"
  | "installed"
  | "modified"
  | "missing"
  | "removed"
  | "absent";

export interface InstallOptions {
  /** Project directory for local installs. */
  cwd: string;
  global: boolean;
  /** Home directory override (global mode). Default: os.homedir(). */
  home?: string;
  targets?: string;
  force: boolean;
  action: InstallAction;
}

export interface InstallFileResult {
  target: InstallTarget;
  /** Path relative to the home directory (global) or project directory (local). */
  path: string;
  absolutePath: string;
  state: FileState;
}

export interface InstallResult {
  mode: "global" | "project";
  action: InstallAction;
  root: string;
  targets: InstallTarget[];
  files: InstallFileResult[];
  notes: string[];
}

interface PlannedFile {
  target: InstallTarget;
  from: string;
  to: string;
}

/** Parse --targets for install. Accepts claude, cursor, codex (or all). */
export function parseInstallTargets(value: string | undefined): InstallTarget[] {
  if (value === undefined || value.trim() === "" || value.trim() === "all") return [...INSTALL_TARGETS];
  const out: InstallTarget[] = [];
  for (const raw of value.split(",")) {
    const t = raw.trim().toLowerCase();
    if (!t) continue;
    if (!(INSTALL_TARGETS as readonly string[]).includes(t)) {
      const hint = (TARGETS as readonly string[]).includes(t as Target) ? ` (${t} has no user-level skill directory; it reads AGENTS.md)` : "";
      throw new InstallError(`unknown install target "${t}"${hint}. Valid targets: ${INSTALL_TARGETS.join(", ")}`);
    }
    if (!out.includes(t as InstallTarget)) out.push(t as InstallTarget);
  }
  if (out.length === 0) return [...INSTALL_TARGETS];
  return out;
}

function globalFiles(target: InstallTarget): PlannedFile[] {
  const skill = { target, from: ROOT_SKILL_TEMPLATE, to: "" };
  if (target === "claude") {
    return [
      { ...skill, to: ".claude/skills/severance/SKILL.md" },
      ...SLASH_COMMANDS.map((n) => ({ target, from: `commands/claude/${n}`, to: `.claude/commands/${n}` })),
    ];
  }
  if (target === "cursor") {
    return [
      { ...skill, to: ".cursor/skills/severance/SKILL.md" },
      ...SLASH_COMMANDS.map((n) => ({ target, from: `commands/cursor/${n}`, to: `.cursor/commands/${n}` })),
    ];
  }
  return [{ ...skill, to: ".agents/skills/severance/SKILL.md" }];
}

function projectFiles(target: InstallTarget): PlannedFile[] {
  const dir = target === "claude" ? ".claude" : target === "cursor" ? ".cursor" : ".agents";
  return [{ target, from: ROOT_SKILL_TEMPLATE, to: `${dir}/skills/severance/SKILL.md` }];
}

function sha256(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

interface Manifest {
  version: 1;
  files: Record<string, { sha256: string; installedAt: string }>;
}

function readManifest(home: string): Manifest {
  const file = path.join(home, MANIFEST_REL);
  if (!existsSync(file)) return { version: 1, files: {} };
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<Manifest>;
    return { version: 1, files: raw.files && typeof raw.files === "object" ? raw.files : {} };
  } catch {
    return { version: 1, files: {} };
  }
}

function writeManifest(home: string, manifest: Manifest): void {
  const file = path.join(home, MANIFEST_REL);
  if (Object.keys(manifest.files).length === 0) {
    if (existsSync(file)) rmSync(file);
    removeEmptyDirs(home, path.dirname(file));
    return;
  }
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(manifest, null, 2) + "\n");
}

/** Remove dir and empty parents, stopping at root. Never removes non-empty directories. */
function removeEmptyDirs(root: string, dir: string): void {
  let cur = dir;
  const stop = path.resolve(root);
  while (path.resolve(cur) !== stop && path.resolve(cur).startsWith(stop + path.sep)) {
    try {
      rmdirSync(cur);
    } catch {
      return;
    }
    cur = path.dirname(cur);
  }
}

export function install(opts: InstallOptions): InstallResult {
  const tpl = templatesDir();
  const mode = opts.global ? "global" : "project";
  const root = opts.global ? path.resolve(opts.home ?? os.homedir()) : path.resolve(opts.cwd);
  const targets = parseInstallTargets(opts.targets);
  const result: InstallResult = { mode, action: opts.action, root, targets, files: [], notes: [] };

  if (!opts.global && opts.action !== "install") {
    throw new InstallError(`--${opts.action} is only supported with --global`);
  }

  const planned = targets.flatMap((t) => (opts.global ? globalFiles(t) : projectFiles(t)));
  const manifest = opts.global ? readManifest(root) : { version: 1 as const, files: {} };
  let manifestChanged = false;

  for (const p of planned) {
    const abs = path.join(root, p.to);
    const template = readFileSync(path.join(tpl, p.from));
    const exists = existsSync(abs);
    const current = exists ? readFileSync(abs) : null;
    const same = current !== null && current.equals(template);
    const entry = (state: FileState) => result.files.push({ target: p.target, path: p.to, absolutePath: abs, state });

    if (opts.action === "status") {
      entry(!exists ? "missing" : same ? "installed" : "modified");
      continue;
    }

    if (opts.action === "uninstall") {
      if (!exists) {
        entry("absent");
        if (manifest.files[p.to]) {
          delete manifest.files[p.to];
          manifestChanged = true;
        }
        continue;
      }
      const recorded = manifest.files[p.to];
      const ours = same || (recorded !== undefined && recorded.sha256 === sha256(current!));
      if (!ours) {
        entry("kept");
        continue;
      }
      rmSync(abs);
      removeEmptyDirs(root, path.dirname(abs));
      if (recorded) {
        delete manifest.files[p.to];
        manifestChanged = true;
      }
      entry("removed");
      continue;
    }

    // install
    if (exists && same) {
      entry("unchanged");
    } else if (exists && !opts.force) {
      entry("kept");
      continue;
    } else {
      mkdirSync(path.dirname(abs), { recursive: true });
      writeFileSync(abs, template);
      entry(exists ? "overwritten" : "created");
    }
    if (opts.global) {
      manifest.files[p.to] = { sha256: sha256(template), installedAt: new Date().toISOString() };
      manifestChanged = true;
    }
  }

  if (opts.global && manifestChanged && opts.action !== "status") writeManifest(root, manifest);

  if (result.files.some((f) => f.state === "kept") && opts.action === "install") {
    result.notes.push("existing files with different content were left unchanged; rerun with --force to overwrite them.");
  }
  if (result.files.some((f) => f.state === "kept") && opts.action === "uninstall") {
    result.notes.push("files that differ from what sev installed were kept.");
  }
  if (opts.action === "install") {
    result.notes.push(
      opts.global
        ? "no repository files were touched. Open any project in Claude Code, Cursor, or Codex and describe the task."
        : "CLAUDE.md and AGENTS.md were not created or modified.",
    );
  }
  return result;
}

export function formatInstall(result: InstallResult): string {
  const lines: string[] = [];
  const verb = result.action === "status" ? "status" : result.action;
  lines.push(`sev install (${result.mode}, ${verb}) in ${result.root}`);
  const width = Math.max(...result.files.map((f) => f.state.length), 0);
  for (const f of result.files) lines.push(`${f.state.padEnd(width)}  ${f.path}  [${f.target}]`);
  for (const n of result.notes) lines.push(`note: ${n}`);
  return lines.join("\n");
}
