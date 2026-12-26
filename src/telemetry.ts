import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { findRepoRoot } from "./git.js";

export const TELEMETRY_PATH = ".workflow/telemetry.jsonl";

export interface TelemetryPhase {
  phase: string;
  adapter: string;
  model: string | null;
  durationMs: number;
  role?: string;
  slice?: string;
}

export interface TelemetryEntry {
  runId: string;
  timestamp: string;
  status: string;
  exitCode: number;
  durationMs: number;
  cyclesUsed: number;
  slicesCount: number;
  riskLevel: string | null;
  guardViolations: string[];
  phases: TelemetryPhase[];
  prUrl?: string;
  task?: string;
}

export function appendTelemetry(repoRoot: string, entry: TelemetryEntry): void {
  try {
    mkdirSync(path.join(repoRoot, ".workflow"), { recursive: true });
    appendFileSync(path.join(repoRoot, TELEMETRY_PATH), JSON.stringify(entry) + "\n");
  } catch {
    // telemetry is best-effort
  }
}

export function readTelemetry(repoRoot: string): TelemetryEntry[] {
  const file = path.join(repoRoot, TELEMETRY_PATH);
  if (!existsSync(file)) return [];
  const out: TelemetryEntry[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as TelemetryEntry);
    } catch {
      // skip corrupt lines
    }
  }
  return out;
}

export interface StatsSummary {
  file: string;
  totalRuns: number;
  passed: number;
  passRate: number;
  averageDurationMs: number;
  averageCycles: number;
  byStatus: Record<string, number>;
  topGuardCatches: { guard: string; count: number }[];
  byAdapterModel: { adapter: string; model: string | null; phases: number; runs: number; averageDurationMs: number }[];
  pullRequests: number;
}

export function summarizeTelemetry(cwd: string): StatsSummary {
  let root: string;
  try {
    root = findRepoRoot(cwd);
  } catch {
    root = cwd;
  }
  const entries = readTelemetry(root);
  const total = entries.length;
  const passed = entries.filter((e) => e.status === "passed").length;
  const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
  const byStatus: Record<string, number> = {};
  const guards = new Map<string, number>();
  const routes = new Map<string, { adapter: string; model: string | null; phases: number; runs: Set<string>; duration: number }>();
  for (const e of entries) {
    byStatus[e.status] = (byStatus[e.status] ?? 0) + 1;
    for (const g of e.guardViolations ?? []) guards.set(g, (guards.get(g) ?? 0) + 1);
    for (const p of e.phases ?? []) {
      const key = `${p.adapter}\u0000${p.model ?? ""}`;
      const r = routes.get(key) ?? { adapter: p.adapter, model: p.model ?? null, phases: 0, runs: new Set<string>(), duration: 0 };
      r.phases++;
      r.runs.add(e.runId);
      r.duration += p.durationMs ?? 0;
      routes.set(key, r);
    }
  }
  return {
    file: TELEMETRY_PATH,
    totalRuns: total,
    passed,
    passRate: total === 0 ? 0 : Math.round((passed / total) * 1000) / 1000,
    averageDurationMs: total === 0 ? 0 : Math.round(sum(entries.map((e) => e.durationMs ?? 0)) / total),
    averageCycles: total === 0 ? 0 : Math.round((sum(entries.map((e) => e.cyclesUsed ?? 0)) / total) * 100) / 100,
    byStatus,
    topGuardCatches: [...guards.entries()].map(([guard, count]) => ({ guard, count })).sort((a, b) => b.count - a.count || a.guard.localeCompare(b.guard)),
    byAdapterModel: [...routes.values()]
      .map((r) => ({ adapter: r.adapter, model: r.model, phases: r.phases, runs: r.runs.size, averageDurationMs: Math.round(r.duration / r.phases) }))
      .sort((a, b) => b.phases - a.phases),
    pullRequests: entries.filter((e) => e.prUrl).length,
  };
}

export function formatStats(s: StatsSummary): string {
  const lines = [`sev stats (${s.file})`];
  lines.push(`runs: ${s.totalRuns}`);
  lines.push(`passed: ${s.passed} (${(s.passRate * 100).toFixed(1)}%)`);
  lines.push(`average duration: ${s.averageDurationMs}ms`);
  lines.push(`average cycles: ${s.averageCycles}`);
  const statuses = Object.entries(s.byStatus).map(([k, v]) => `${k}=${v}`).join(", ");
  if (statuses) lines.push(`by status: ${statuses}`);
  if (s.pullRequests > 0) lines.push(`pull requests opened: ${s.pullRequests}`);
  lines.push("top guard catches:");
  if (s.topGuardCatches.length === 0) lines.push("  (none)");
  for (const g of s.topGuardCatches) lines.push(`  - ${g.guard}: ${g.count}`);
  lines.push("by adapter/model:");
  if (s.byAdapterModel.length === 0) lines.push("  (none)");
  for (const r of s.byAdapterModel) lines.push(`  - ${r.adapter}${r.model ? "/" + r.model : ""}: ${r.phases} phase(s) across ${r.runs} run(s), avg ${r.averageDurationMs}ms`);
  return lines.join("\n");
}
