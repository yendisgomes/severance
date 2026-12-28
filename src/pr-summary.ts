import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { reviewedBySameModel } from "./adapters.js";
import { findRepoRoot } from "./git.js";
import type { Receipt } from "./verify.js";
import type { RunReport } from "./run.js";

export class PrSummaryError extends Error {}

export interface PrSummaryOptions {
  cwd: string;
  receipt?: string;
  report?: string;
  out?: string;
}

function readJson<T>(file: string): T {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch (err) {
    throw new PrSummaryError(`cannot read ${file}: ${(err as Error).message}`);
  }
}

function cell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\n/g, " ");
}

const DATA_FILE = /(^|\/)migrations?\/|\.sql$|(^|\/)schema\.prisma$/;
const DEPENDENCY_FILE = /(^|\/)(package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.(toml|lock)|go\.(mod|sum)|pyproject\.toml|requirements\.txt|Gemfile(\.lock)?)$/;

function undoNote(files: string[]): string {
  const data = files.filter((f) => DATA_FILE.test(f));
  let note = "revert the merge commit";
  if (files.some((f) => DEPENDENCY_FILE.test(f))) note += ", then reinstall dependencies";
  if (data.length > 0) note += `. ⚠️ A revert does not undo data changes; plan the rollback of ${data.map((f) => `\`${f}\``).join(", ")} before merging`;
  return note;
}

export function buildPrSummary(receipt: Receipt, report: RunReport | null): string {
  const lines: string[] = [];
  const passed = receipt.status === "passed";
  lines.push("## sev delivery", "");
  const why = receipt.contract?.task || report?.task;
  lines.push(`**Why:** ${why ? why.trim() : "not recorded; say what this is for before merging"}`);
  lines.push(`**Size:** ${receipt.changedFiles.length} file(s)`);
  lines.push(`**Undo:** ${undoNote(receipt.changedFiles.flatMap((f) => (f.oldPath ? [f.path, f.oldPath] : [f.path])))}`, "");
  lines.push(`**Status:** ${passed ? "✅ passed" : `❌ ${receipt.status}`} (verify exit ${receipt.exitCode})`);
  if (report) lines.push(`**Autonomous run:** ${report.status} — ${report.cyclesUsed}/${report.maxCycles} cycle(s), adapter \`${report.adapter}\``);
  lines.push(`**Blast-radius risk:** ${receipt.riskLevel}${receipt.highRiskAcknowledged ? " (acknowledged by a human)" : ""}`);
  for (const r of receipt.riskReasons) lines.push(`- ${r}`);

  const rtg = receipt.redToGreen;
  if (rtg) {
    const label = rtg.recorded
      ? `recorded (\`${rtg.command}\` failed with exit ${rtg.recordedExitCode ?? "?"}) → ${rtg.passedNow ? "passes now ✅" : "still failing ❌"}${rtg.failsOnOldCode === false ? ", but also passes on the old code ❌" : ""}`
      : `not recorded${rtg.required ? " (required)" : ""}`;
    lines.push(`**Red → green:** ${label}`);
  }
  lines.push(`**Diff hash:** \`${receipt.diffHash ?? receipt.diffSha256}\``, "");

  if (receipt.contract) {
    const ct = receipt.contract;
    const approval = ct.approved ? "approved by a human" : ct.approvalReasons.length > 0 ? "**waiting for human approval**" : "approval not required";
    const label = { proven: "✅ proven", failed: "❌ failed", confirmed: "✅ confirmed by a person", needs_confirmation: "⏳ needs confirmation" };
    lines.push("### Acceptance contract", "", `${ct.task} — estimated risk ${ct.risk}, ${approval}`, "");
    lines.push("| Criterion | Result | Evidence | Before the change |", "| --- | --- | --- | --- |");
    for (const c of ct.criteria) lines.push(`| ${cell(c.statement)} | ${label[c.status]} | ${c.command ? `\`${cell(c.command)}\`` : cell(c.manual ?? "")} | ${c.baseline ?? ""} |`);
    lines.push("");
  }

  lines.push("### Verify commands", "", "| Command | Exit | Duration |", "| --- | --- | --- |");
  if (receipt.commands.length === 0) lines.push("| (none) | | |");
  for (const c of receipt.commands) lines.push(`| \`${cell(c.command)}\` | ${c.exitCode ?? "null"} | ${c.durationMs} ms |`);
  lines.push("");

  lines.push("### Guards", "", "| Guard | Result | Details |", "| --- | --- | --- |");
  for (const [name, g] of Object.entries(receipt.guards)) {
    const details = g.violations.map((v) => `${v.file}: ${v.detail}`).join("; ");
    lines.push(`| ${name} | ${g.ok ? "ok" : "VIOLATION"} | ${cell(details)} |`);
  }
  lines.push("");

  const cg = receipt.guards.customGuards;
  if (cg && cg.warnings.length > 0) {
    lines.push("Custom guard warnings (non-blocking):", "");
    for (const w of cg.warnings) lines.push(`- ${w.name}: ${w.detail}`);
    lines.push("");
  }
  if (receipt.affectedPackages) {
    const a = receipt.affectedPackages;
    lines.push(`**Monorepo scope:** affected (${a.source}); ${a.reason}. Skipped packages: ${a.skipped.join(", ") || "(none)"}`, "");
  }
  if (receipt.e2e) {
    const e = receipt.e2e;
    lines.push("### E2E verification", "");
    if (!e.ran) lines.push(`Skipped: ${e.skippedReason}`);
    else {
      lines.push(`Result: ${e.ok ? "✅ passed" : "❌ failed"}`, "");
      lines.push("| Command | Exit | Duration |", "| --- | --- | --- |");
      for (const c of e.commands) lines.push(`| \`${cell(c.command)}\` | ${c.exitCode ?? "null"} | ${c.durationMs} ms |`);
    }
    lines.push("");
  }

  const reviews = report?.cycles.filter((c) => c.review) ?? [];
  if (reviews.length > 0) {
    lines.push("### Adversarial review", "");
    const routing = report?.routing;
    if (routing) {
      const who = (r: { adapter: string; model: string | null }) => `\`${r.adapter}\`${r.model ? ` (model \`${r.model}\`)` : ""}`;
      lines.push(`- Implementer: ${who(routing.implement)}`);
      if (routing.reviewPanel.length > 0) {
        lines.push(`- Review panel (risk >= ${routing.reviewPanelMinRisk}): ${routing.reviewPanel.map((r) => `${r.label}: ${who(r)}`).join(", ")}`);
      } else {
        lines.push(`- Reviewer: ${who(routing.review)}`);
      }
      lines.push("");
    }
    if (routing && reviewedBySameModel(routing.implement, reviews.at(-1)!.review!.reviewers ?? [])) {
      lines.push("⚠️ Reviewed by the same model as the implementer, which tends to miss its own mistakes.", "");
    }
    for (const c of reviews) {
      const v = c.review!.verdict;
      const panel = c.review!.mode === "panel" ? " (panel)" : "";
      lines.push(`- Cycle ${c.cycle}${panel}: ${v.approved ? "approved" : "rejected"}${v.summary ? ` — ${v.summary}` : ""}`);
      const reviewers = c.review!.reviewers ?? [];
      if (reviewers.length > 0) {
        for (const r of reviewers) {
          lines.push(`  - ${r.label}: \`${r.adapter}\`${r.model ? ` (model \`${r.model}\`)` : ""} → ${r.approved ? "approved" : "rejected"}${r.summary ? ` — ${r.summary}` : ""} [${r.role ?? "general"}]`);
          for (const issue of r.criticalIssues) lines.push(`    - critical: ${issue}`);
          for (const note of r.nonBlockingNotes ?? []) lines.push(`    - note: ${note}`);
        }
      } else {
        for (const issue of v.criticalIssues) lines.push(`  - ${issue}`);
      }
    }
    lines.push("");
  }

  const planning = report?.planning;
  if (planning?.enabled && planning.slices.length > 0) {
    lines.push("### Planned slices", "");
    if (planning.planPath) lines.push(`Plan: \`${planning.planPath}\`${planning.resumed ? " (resumed)" : ""}`, "");
    lines.push("| Slice | Title | Status | Cycles | Checkpoint |", "| --- | --- | --- | --- | --- |");
    for (const sl of planning.slices) {
      lines.push(`| \`${cell(sl.id)}\` | ${cell(sl.title)} | ${sl.status} | ${sl.cyclesUsed} | ${sl.checkpointCommit ? `\`${sl.checkpointCommit.slice(0, 10)}\`` : ""} |`);
    }
    lines.push("");
  }

  if (report?.openPr) {
    const pr = report.openPr;
    lines.push(`**Pull request:** ${pr.status}${pr.prUrl ? ` ${pr.prUrl}` : ""}${pr.draft ? " (draft)" : ""}`, "");
  }

  const ve = receipt.visualEvidence;
  if (ve && (ve.previewUrl || ve.screenshots.length > 0)) {
    lines.push("### Visual evidence", "");
    if (ve.previewUrl) lines.push(`- Preview: ${ve.previewUrl}`);
    for (const s of ve.screenshots) lines.push(`- Screenshot: \`${s.path}\` (${s.sizeBytes} bytes, sha256 \`${s.sha256.slice(0, 12)}\`)`);
    lines.push("");
  }

  lines.push(`_Receipt generated ${receipt.timestamp} at git HEAD \`${receipt.gitHead ?? "none"}\`._`, "");
  return lines.join("\n");
}

export function prSummary(opts: PrSummaryOptions): { markdown: string; outPath: string | null } {
  let root: string;
  try {
    root = findRepoRoot(opts.cwd);
  } catch {
    root = opts.cwd;
  }
  const receiptPath = path.resolve(opts.cwd, opts.receipt ?? ".workflow/last-receipt.json");
  if (!existsSync(receiptPath)) throw new PrSummaryError(`receipt not found: ${receiptPath}. Run "sev verify" first.`);
  const receipt = readJson<Receipt>(receiptPath);

  const reportPath = opts.report ? path.resolve(opts.cwd, opts.report) : path.join(root, ".workflow", "run-report.json");
  const report = existsSync(reportPath) ? readJson<RunReport>(reportPath) : null;
  if (opts.report && !report) throw new PrSummaryError(`report not found: ${reportPath}`);

  const markdown = buildPrSummary(receipt, report);
  let outPath: string | null = null;
  if (opts.out) {
    outPath = path.resolve(opts.cwd, opts.out);
    mkdirSync(path.dirname(outPath), { recursive: true });
    writeFileSync(outPath, markdown);
  }
  return { markdown, outPath };
}
