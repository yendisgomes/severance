import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { PackageConfig, WorkflowConfig } from "./config.js";
import { globToRegExp } from "./glob.js";
import type { FileChange } from "./git.js";
import { detectStack } from "./detect.js";

export interface AffectedPackages {
  scope: "affected";
  /** Where the package list came from. */
  source: "config" | "workspaces" | "none";
  /** Packages whose verifyCommands were selected. */
  affected: string[];
  /** Packages skipped because no changed file is inside them. */
  skipped: string[];
  /** True when root verifyCommands were used (root/shared files changed or nothing matched). */
  rootFallback: boolean;
  reason: string;
}

export interface PackageCommand {
  package: string;
  dir: string;
  command: string;
}

function readJson(file: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function listDirs(root: string, rel: string): string[] {
  try {
    return readdirSync(path.join(root, rel), { withFileTypes: true })
      .filter((d) => d.isDirectory() || d.isSymbolicLink())
      .map((d) => (rel ? rel + "/" + d.name : d.name));
  } catch {
    return [];
  }
}

function expandWorkspaceGlob(root: string, pattern: string): string[] {
  const p = pattern.replace(/^\.\//, "").replace(/\/+$/, "");
  if (p.startsWith("!")) return [];
  if (!/[*?]/.test(p)) return [p];
  const segments = p.split("/");
  let current = [""];
  for (const seg of segments) {
    const next: string[] = [];
    for (const base of current) {
      if (seg === "**") {
        // one or two levels is enough for typical workspace layouts
        for (const d of listDirs(root, base)) {
          next.push(d);
          next.push(...listDirs(root, d));
        }
      } else if (/[*?]/.test(seg)) {
        const re = globToRegExp(seg);
        for (const d of listDirs(root, base)) if (re.test(path.posix.basename(d))) next.push(d);
      } else {
        const d = base ? base + "/" + seg : seg;
        try {
          if (statSync(path.join(root, d)).isDirectory()) next.push(d);
        } catch {
          // missing
        }
      }
    }
    current = next;
  }
  return current;
}

function hasTestScript(root: string, dir: string): boolean {
  const pkg = readJson(path.join(root, dir, "package.json"));
  const scripts = pkg?.scripts;
  return typeof scripts === "object" && scripts !== null && typeof (scripts as Record<string, unknown>).test === "string";
}

/** Discover workspace packages from root package.json "workspaces" that have their own package.json with a test script. */
export function discoverWorkspacePackages(root: string): PackageConfig[] {
  const pkg = readJson(path.join(root, "package.json"));
  if (!pkg) return [];
  let globs: unknown = pkg.workspaces;
  if (typeof globs === "object" && globs !== null && !Array.isArray(globs)) globs = (globs as Record<string, unknown>).packages;
  if (!Array.isArray(globs)) return [];
  const dirs = new Set<string>();
  const excluded = new Set<string>();
  for (const g of globs) {
    if (typeof g !== "string") continue;
    if (g.startsWith("!")) {
      for (const d of expandWorkspaceGlob(root, g.slice(1))) excluded.add(d);
      continue;
    }
    for (const d of expandWorkspaceGlob(root, g)) dirs.add(d);
  }
  const out: PackageConfig[] = [];
  for (const dir of [...dirs].sort()) {
    if (excluded.has(dir) || !existsSync(path.join(root, dir, "package.json")) || !hasTestScript(root, dir)) continue;
    const meta = readJson(path.join(root, dir, "package.json"));
    const detected = detectStack(path.join(root, dir)).verifyCommands;
    out.push({ name: typeof meta?.name === "string" ? meta.name : dir, path: dir, verifyCommands: detected });
  }
  return out;
}

function inside(file: string, dir: string): boolean {
  const d = dir.replace(/^\.\//, "").replace(/\/+$/, "");
  if (d === "" || d === ".") return true;
  return file === d || file.startsWith(d + "/");
}

export function resolvePackages(root: string, cfg: WorkflowConfig): { packages: PackageConfig[]; source: AffectedPackages["source"] } {
  if (cfg.packages && cfg.packages.length > 0) return { packages: cfg.packages, source: "config" };
  const discovered = discoverWorkspacePackages(root);
  return { packages: discovered, source: discovered.length > 0 ? "workspaces" : "none" };
}

/**
 * Decide which package verify commands to run for verifyScope "affected".
 * Root verifyCommands are used when root/shared files changed or when no package matched.
 */
export function selectAffected(
  root: string,
  cfg: WorkflowConfig,
  files: FileChange[],
): { info: AffectedPackages; commands: PackageCommand[] } {
  const { packages, source } = resolvePackages(root, cfg);
  const changed: string[] = [];
  for (const f of files) {
    changed.push(f.path);
    if (f.oldPath) changed.push(f.oldPath);
  }
  const affected = new Set<string>();
  const rootFiles: string[] = [];
  // Longest package path wins for nested packages.
  const ordered = [...packages].sort((a, b) => b.path.length - a.path.length);
  for (const file of changed) {
    const owner = ordered.find((p) => inside(file, p.path) && p.path !== "." && p.path !== "");
    if (owner) affected.add(owner.name);
    else rootFiles.push(file);
  }
  const affectedList = packages.filter((p) => affected.has(p.name));
  const skipped = packages.filter((p) => !affected.has(p.name)).map((p) => p.name);
  let rootFallback = false;
  let reason: string;
  if (packages.length === 0) {
    rootFallback = true;
    reason = "no packages configured or discovered; using root verifyCommands";
  } else if (rootFiles.length > 0) {
    rootFallback = true;
    reason = `root/shared files changed (${rootFiles.slice(0, 5).join(", ")}); using root verifyCommands`;
  } else if (affectedList.length === 0) {
    rootFallback = true;
    reason = "no package matched the changed files; using root verifyCommands";
  } else {
    reason = `affected packages: ${affectedList.map((p) => p.name).join(", ")}`;
  }
  const commands: PackageCommand[] = [];
  if (rootFallback) {
    for (const c of cfg.verifyCommands) commands.push({ package: "(root)", dir: root, command: c });
    // Root commands usually cover the whole monorepo; when they are the fallback we do not add package commands.
  } else {
    for (const p of affectedList) {
      for (const c of p.verifyCommands) commands.push({ package: p.name, dir: path.join(root, p.path), command: c });
    }
  }
  return {
    info: {
      scope: "affected",
      source,
      affected: rootFallback ? affectedList.map((p) => p.name) : affectedList.map((p) => p.name),
      skipped,
      rootFallback,
      reason,
    },
    commands,
  };
}
