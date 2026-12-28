#!/usr/bin/env node
import { parseArgs } from "node:util";
import { readSync } from "node:fs";
import path from "node:path";
import { init, parseTargets, InitError } from "./init.js";
import { schema, CLI_NAME } from "./schema.js";
import { verify, formatReceipt, EXIT, VerifyInputError } from "./verify.js";
import { ConfigError, loadConfig } from "./config.js";
import { findRepoRoot, GitError } from "./git.js";
import { recordRed } from "./red.js";
import { start, formatStart } from "./start.js";
import { run, formatRunReport, RunError } from "./run.js";
import { AdapterError } from "./adapters.js";
import { prSummary, PrSummaryError } from "./pr-summary.js";
import { createPlan, formatPlan, PlanError } from "./plan.js";
import { approvalReasons, ContractError, criteriaLines, formatContract, lockContract, readDraft, readLocked, writeDraft } from "./contract.js";
import { ciCheck } from "./ci-check.js";
import { install, formatInstall, InstallError } from "./install.js";
import { doctor, formatDoctor } from "./doctor.js";
import { openPr, formatOpenPr, OpenPrError } from "./open-pr.js";
import { summarizeTelemetry, formatStats } from "./telemetry.js";
import { runParallel, formatParallel, ParallelError } from "./parallel.js";
import type { NotifyMode } from "./config.js";

const HELP = `Severance (${CLI_NAME}) - Separating who builds from who verifies. CLI-agnostic coding-agent workflow gates

Usage:
  ${CLI_NAME} init [--targets cursor,claude,codex,devin,opencode] [--ci] [--force] [--isolated] [--cwd <dir>]
  ${CLI_NAME} install [--global] [--targets claude,cursor,codex] [--force] [--home <dir>] [--json] [--cwd <dir>]
  ${CLI_NAME} install --global (--status | --uninstall) [--targets claude,cursor,codex] [--home <dir>] [--json]
  ${CLI_NAME} start [--reset] [--json] [--cwd <dir>]
  ${CLI_NAME} record-red --cmd "<test-or-repro-command>" [--json] [--cwd <dir>]
  ${CLI_NAME} verify [--base <ref>] [--json] [--ack-high-risk] [--preview-url <url>] [--screenshot <path>]... [--confirm <id>]... [--cwd <dir>]
  ${CLI_NAME} contract [--lock | --approve [--yes]] [--json] [--cwd <dir>]
  ${CLI_NAME} run ["<goal>" | --task "<goal>"] [--adapter claude|codex|cursor|opencode|custom] [--adapter-cmd "<cmd>"]
                 [--implement-adapter <name>] [--implement-model <model>] [--implement-cmd <cmd>]
                 [--review-adapter <name>] [--review-model <model>] [--review-cmd <cmd>]
                 [--worktree | --no-worktree] [--max-cycles <n>] [--base <ref>] [--preview-url <url>]
                 [--ack-high-risk] [--dry-run] [--json] [--cwd <dir>]
                 [--plan | --no-plan] [--plan-file <path>] [--resume [<state-file-or-dir>]]
                 [--architect-adapter <name>] [--architect-model <model>] [--architect-cmd <cmd>]
                 [--quiet] [--notify [os|webhook]] [--notify-url <url>]
                 [--open-pr] [--pr-title "..."] [--pr-base <branch>] [--draft | --ready] [--no-push] [--gh-cmd <cmd>]
  ${CLI_NAME} plan ["<goal>" | --task "<goal>"] [--adapter <name>] [--adapter-cmd "<cmd>"]
                 [--architect-adapter <name>] [--architect-model <model>] [--architect-cmd <cmd>] [--json] [--cwd <dir>]
  ${CLI_NAME} pr-summary [--receipt <path>] [--report <path>] [--out <path>] [--cwd <dir>]
  ${CLI_NAME} ci-check [--base <ref>] [--receipt <path>] [--json] [--cwd <dir>]
  ${CLI_NAME} doctor [--home <dir>] [--json] [--cwd <dir>]
  ${CLI_NAME} open-pr [--title "..."] [--base <branch>] [--draft | --ready] [--dry-run] [--no-push] [--gh-cmd <cmd>] [--json] [--cwd <dir>]
  ${CLI_NAME} stats [--prs [--gh-cmd <cmd>]] [--json] [--cwd <dir>]
  ${CLI_NAME} run-parallel (--tasks-file <path> | --task "<goal>"...) [--concurrency <n>] [--adapter ...] [--json] [--cwd <dir>]
  ${CLI_NAME} schema

Run "${CLI_NAME} schema" for the machine-readable contract.

"severance" is the full alias of "${CLI_NAME}"; both run the same CLI.
`;

function fail(message: string): number {
  process.stderr.write(`${CLI_NAME}: ${message}\n`);
  return EXIT.ERROR;
}

function describeRouting(routing: import("./run.js").RoutingPlan | null): string[] {
  if (!routing) return [];
  const route = (r: import("./run.js").ResolvedRoute) => `${r.adapter}${r.model ? ` model=${r.model}` : ""} -> ${r.command}`;
  const lines = [`implement: ${route(routing.implement)}`, `review: ${route(routing.review)}`];
  if (routing.reviewPanel.length > 0) {
    lines.push(`reviewPanel (used when receipt risk >= ${routing.reviewPanelMinRisk}):`);
    for (const r of routing.reviewPanel) lines.push(`  - ${r.label}: ${route(r)}`);
  } else if (routing.panelOverridden) {
    lines.push("reviewPanel: disabled by --review-adapter/--review-cmd");
  }
  return lines;
}

/** Pull an optional-value --resume out of argv before parseArgs (which cannot express optional values). */
function extractResume(args: string[]): { args: string[]; resume: boolean | string | undefined } {
  const out: string[] = [];
  let resume: boolean | string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") {
      out.push(...args.slice(i));
      break;
    }
    if (a === "--resume") {
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith("-")) {
        resume = next;
        i++;
      } else {
        resume = true;
      }
      continue;
    }
    if (a.startsWith("--resume=")) {
      resume = a.slice("--resume=".length);
      continue;
    }
    out.push(a);
  }
  return { args: out, resume };
}

/** Pull an optional-value --notify out of argv before parseArgs. Bare --notify means "os". */
function extractNotify(args: string[]): { args: string[]; notify: string | undefined } {
  const out: string[] = [];
  let notify: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") {
      out.push(...args.slice(i));
      break;
    }
    if (a === "--notify") {
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith("-")) {
        notify = next;
        i++;
      } else {
        notify = "os";
      }
      continue;
    }
    if (a.startsWith("--notify=")) {
      notify = a.slice("--notify=".length);
      continue;
    }
    out.push(a);
  }
  return { args: out, notify };
}

function parseNotify(value: string | undefined): NotifyMode | undefined {
  if (value === undefined) return undefined;
  if (value === "os" || value === "webhook" || value === "none") return value;
  throw new RunError(`--notify must be "os" or "webhook" (got "${value}")`);
}

function resolveTask(flag: string | undefined, positionals: string[], command: string, required: boolean): string {
  const positional = positionals.join(" ").trim();
  if (flag !== undefined && positional) {
    if (flag.trim() !== positional) throw new PlanError(` ${command}: task given both as an argument and with --task, and they differ `.trim());
    return flag;
  }
  const task = (flag ?? positional).trim();
  if (!task && required) throw new PlanError(` ${command} requires a task: ${command} "<goal>" or --task "<goal>" `.trim());
  return task;
}

function cwdOf(value: string | undefined): string {
  return path.resolve(value ?? process.cwd());
}

export async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === "--help" || command === "-h" || command === "help") {
    process.stdout.write(HELP);
    return command ? 0 : EXIT.ERROR;
  }

  try {
    switch (command) {
      case "schema": {
        if (rest.length > 0) return fail("schema takes no arguments");
        process.stdout.write(JSON.stringify(schema(), null, 2) + "\n");
        return 0;
      }

      case "init": {
        const { values } = parseArgs({
          args: rest,
          options: {
            targets: { type: "string" },
            force: { type: "boolean", default: false },
            ci: { type: "boolean", default: false },
            isolated: { type: "boolean", default: false },
            "no-root-docs": { type: "boolean", default: false },
            cwd: { type: "string" },
          },
          strict: true,
        });
        const result = init({
          cwd: cwdOf(values.cwd),
          targets: parseTargets(values.targets),
          force: Boolean(values.force),
          ci: Boolean(values.ci),
          isolated: Boolean(values.isolated) || Boolean(values["no-root-docs"]),
        });
        for (const f of result.created) process.stdout.write(`created   ${f}\n`);
        for (const f of result.overwritten) process.stdout.write(`overwrote ${f}\n`);
        for (const f of result.skipped) process.stdout.write(`skipped   ${f}\n`);
        for (const n of result.notes) process.stdout.write(`note: ${n}\n`);
        return 0;
      }

      case "install": {
        const { values } = parseArgs({
          args: rest,
          options: {
            global: { type: "boolean", default: false },
            targets: { type: "string" },
            force: { type: "boolean", default: false },
            home: { type: "string" },
            status: { type: "boolean", default: false },
            uninstall: { type: "boolean", default: false },
            json: { type: "boolean", default: false },
            cwd: { type: "string" },
          },
          strict: true,
        });
        if (values.status && values.uninstall) return fail("install: --status and --uninstall cannot be combined");
        if (values.home && !values.global) return fail("install: --home requires --global");
        const result = install({
          cwd: cwdOf(values.cwd),
          global: Boolean(values.global),
          home: values.home,
          targets: values.targets,
          force: Boolean(values.force),
          action: values.status ? "status" : values.uninstall ? "uninstall" : "install",
        });
        process.stdout.write(values.json ? JSON.stringify(result, null, 2) + "\n" : formatInstall(result) + "\n");
        return 0;
      }

      case "start": {
        const { values } = parseArgs({
          args: rest,
          options: { reset: { type: "boolean", default: false }, json: { type: "boolean", default: false }, cwd: { type: "string" } },
          strict: true,
        });
        const result = start(cwdOf(values.cwd), Boolean(values.reset));
        process.stdout.write((values.json ? JSON.stringify(result, null, 2) : formatStart(result)) + "\n");
        return 0;
      }

      case "record-red": {
        const { values } = parseArgs({
          args: rest,
          options: { cmd: { type: "string" }, json: { type: "boolean", default: false }, cwd: { type: "string" } },
          strict: true,
        });
        if (!values.cmd) return fail('record-red requires --cmd "<command>"');
        const result = recordRed(cwdOf(values.cwd), values.cmd);
        if (values.json) process.stdout.write(JSON.stringify(result, null, 2) + "\n");
        else {
          process.stdout.write(`sev record-red: ${result.message}\n`);
          if (!result.recorded && result.output.trim()) process.stdout.write(result.output.trimEnd() + "\n");
        }
        return result.exitCode;
      }

      case "verify": {
        const { values } = parseArgs({
          args: rest,
          options: {
            base: { type: "string" },
            json: { type: "boolean", default: false },
            "ack-high-risk": { type: "boolean", default: false },
            "preview-url": { type: "string" },
            screenshot: { type: "string", multiple: true },
            confirm: { type: "string", multiple: true },
            cwd: { type: "string" },
          },
          strict: true,
        });
        const { receipt, exitCode } = verify({
          cwd: cwdOf(values.cwd),
          base: values.base,
          ackHighRisk: Boolean(values["ack-high-risk"]),
          previewUrl: values["preview-url"],
          screenshots: values.screenshot,
          confirm: values.confirm,
        });
        process.stdout.write(values.json ? JSON.stringify(receipt, null, 2) + "\n" : formatReceipt(receipt) + "\n");
        return exitCode;
      }

      case "contract": {
        const { values } = parseArgs({
          args: rest,
          options: {
            lock: { type: "boolean", default: false },
            approve: { type: "boolean", default: false },
            yes: { type: "boolean", default: false },
            json: { type: "boolean", default: false },
            cwd: { type: "string" },
          },
          strict: true,
        });
        if (values.lock && values.approve) return fail("contract: --lock and --approve cannot be combined");
        const root = findRepoRoot(cwdOf(values.cwd));
        let locked = readLocked(root);
        if (values.lock || values.approve) {
          const draft = readDraft(root) ?? locked?.contract;
          if (!draft) return fail("contract: write .workflow/acceptance.json first (see `sev schema`)");
          const contract = { ...draft, task: draft.task || locked?.contract.task || "" };
          if (values.approve && !values.yes) {
            if (!process.stdin.isTTY) return fail("contract: approval is a human decision. Run it in a terminal, or pass --yes only after the person explicitly approved this contract");
            process.stdout.write([`Task: ${contract.task}`, `Estimated risk: ${contract.risk}`, ...criteriaLines(contract), "Approve this contract? [y/N] "].join("\n"));
            const answer = Buffer.alloc(16);
            const size = readSync(0, answer);
            if (!/^y(es)?$/i.test(answer.toString("utf8", 0, size).trim())) return fail("contract: not approved");
          }
          const unchanged = locked !== null && JSON.stringify(locked.contract) === JSON.stringify(contract);
          locked = lockContract(root, contract, { approve: Boolean(values.approve), source: unchanged ? locked!.source : "manual" });
          writeDraft(root, contract);
        }
        if (!locked) return fail("contract: nothing is locked; write .workflow/acceptance.json and run `sev contract --lock`");
        const reasons = approvalReasons(locked, loadConfig(root).acceptance.approvalMinRisk);
        process.stdout.write((values.json ? JSON.stringify({ ...locked, approvalReasons: reasons }, null, 2) : formatContract(locked, reasons)) + "\n");
        return reasons.length > 0 ? EXIT.HIGH_RISK : EXIT.PASSED;
      }

      case "plan": {
        const { values, positionals } = parseArgs({
          args: rest,
          options: {
            task: { type: "string" },
            adapter: { type: "string" },
            "adapter-cmd": { type: "string" },
            "architect-adapter": { type: "string" },
            "architect-model": { type: "string" },
            "architect-cmd": { type: "string" },
            json: { type: "boolean", default: false },
            cwd: { type: "string" },
          },
          allowPositionals: true,
          strict: true,
        });
        const task = resolveTask(values.task, positionals, "plan", true);
        const result = createPlan({
          cwd: cwdOf(values.cwd),
          task,
          adapter: values.adapter,
          adapterCmd: values["adapter-cmd"],
          architectAdapter: values["architect-adapter"],
          architectModel: values["architect-model"],
          architectCmd: values["architect-cmd"],
        });
        let locked = null;
        if (result.plan.acceptance) {
          const root = findRepoRoot(cwdOf(values.cwd));
          locked = lockContract(root, result.plan.acceptance, { source: "plan" });
          writeDraft(root, result.plan.acceptance);
        }
        if (values.json) process.stdout.write(JSON.stringify(result.plan, null, 2) + "\n");
        else {
          process.stdout.write(formatPlan(result.plan));
          process.stdout.write("\nplan: " + (path.relative(process.cwd(), result.planPath) || result.planPath) + " (architect: " + result.route.adapter + (result.route.model ? " model=" + result.route.model : "") + ")\n");
          if (locked) process.stdout.write(formatContract(locked, approvalReasons(locked, loadConfig(findRepoRoot(cwdOf(values.cwd))).acceptance.approvalMinRisk)) + "\n");
        }
        return 0;
      }

      case "run": {
        const notifyExtracted = extractNotify(rest);
        const extracted = extractResume(notifyExtracted.args);
        const { values, positionals } = parseArgs({
          args: extracted.args,
          allowPositionals: true,
          options: {
            task: { type: "string" },
            plan: { type: "boolean" },
            "no-plan": { type: "boolean" },
            "plan-file": { type: "string" },
            "architect-adapter": { type: "string" },
            "architect-model": { type: "string" },
            "architect-cmd": { type: "string" },
            adapter: { type: "string" },
            "adapter-cmd": { type: "string" },
            "implement-adapter": { type: "string" },
            "implement-model": { type: "string" },
            "implement-cmd": { type: "string" },
            "review-adapter": { type: "string" },
            "review-model": { type: "string" },
            "review-cmd": { type: "string" },
            worktree: { type: "boolean" },
            "no-worktree": { type: "boolean" },
            "max-cycles": { type: "string" },
            base: { type: "string" },
            "preview-url": { type: "string" },
            screenshot: { type: "string", multiple: true },
            "ack-high-risk": { type: "boolean", default: false },
            "dry-run": { type: "boolean", default: false },
            json: { type: "boolean", default: false },
            quiet: { type: "boolean", default: false },
            "notify-url": { type: "string" },
            "open-pr": { type: "boolean", default: false },
            "pr-title": { type: "string" },
            "pr-base": { type: "string" },
            draft: { type: "boolean", default: false },
            ready: { type: "boolean", default: false },
            "no-push": { type: "boolean", default: false },
            "gh-cmd": { type: "string" },
            cwd: { type: "string" },
          },
          strict: true,
        });
        const resuming = extracted.resume !== undefined;
        const task = resolveTask(values.task, positionals, "run", !resuming);
        if (values.worktree && values["no-worktree"]) return fail("use either --worktree or --no-worktree, not both");
        if (values.plan && values["no-plan"]) return fail("use either --plan or --no-plan, not both");
        if (resuming && (values.plan || values["plan-file"])) return fail("--resume cannot be combined with --plan or --plan-file");
        const planFlag = values.plan ? true : values["no-plan"] ? false : undefined;
        let maxCycles: number | undefined;
        if (values["max-cycles"] !== undefined) {
          maxCycles = Number(values["max-cycles"]);
          if (!Number.isInteger(maxCycles) || maxCycles < 1) return fail("--max-cycles must be a positive integer");
        }
        const worktree = values.worktree ? true : values["no-worktree"] ? false : undefined;
        if (values.draft && values.ready) return fail("use either --draft or --ready, not both");
        const notify = parseNotify(notifyExtracted.notify ?? (values["notify-url"] ? "webhook" : undefined));
        const liveProgress = !values.json && !values.quiet;
        const report = run({
          cwd: cwdOf(values.cwd),
          task,
          plan: planFlag,
          planFile: values["plan-file"],
          resume: extracted.resume,
          architectAdapter: values["architect-adapter"],
          architectModel: values["architect-model"],
          architectCmd: values["architect-cmd"],
          adapter: values.adapter,
          adapterCmd: values["adapter-cmd"],
          implementAdapter: values["implement-adapter"],
          implementModel: values["implement-model"],
          implementCmd: values["implement-cmd"],
          reviewAdapter: values["review-adapter"],
          reviewModel: values["review-model"],
          reviewCmd: values["review-cmd"],
          worktree,
          maxCycles,
          base: values.base,
          previewUrl: values["preview-url"],
          screenshots: values.screenshot,
          ackHighRisk: Boolean(values["ack-high-risk"]),
          dryRun: Boolean(values["dry-run"]),
          progress: liveProgress ? (line) => process.stderr.write(line + "\n") : undefined,
          notify,
          notifyUrl: values["notify-url"],
          openPr: Boolean(values["open-pr"]),
          prTitle: values["pr-title"],
          prBase: values["pr-base"],
          prDraft: values.ready ? false : true,
          prPush: !values["no-push"],
          ghCmd: values["gh-cmd"],
        });
        if (values.json) process.stdout.write(JSON.stringify(report, null, 2) + "\n");
        else if (report.status === "dry_run") {
          process.stdout.write(
            [
              "sev run: dry run",
              `adapter: ${report.adapter}`,
              `command: ${report.adapterCommand}`,
              ...describeRouting(report.routing),
              `max cycles: ${report.maxCycles}`,
              `worktree: ${report.worktree ?? "disabled"}`,
              `branch: ${report.branch ?? "(current)"}`,
              "",
            ].join("\n"),
          );
        } else {
          process.stdout.write(formatRunReport(report));
          process.stdout.write(`\nreport: .workflow/run-report.json, .workflow/run-report.md\n`);
        }
        if (report.openPr && report.openPr.status === "failed") return report.exitCode === 0 ? 1 : report.exitCode;
        return report.exitCode;
      }

      case "pr-summary": {
        const { values } = parseArgs({
          args: rest,
          options: { receipt: { type: "string" }, report: { type: "string" }, out: { type: "string" }, cwd: { type: "string" } },
          strict: true,
        });
        const result = prSummary({ cwd: cwdOf(values.cwd), receipt: values.receipt, report: values.report, out: values.out });
        if (result.outPath) process.stdout.write(`wrote ${result.outPath}\n`);
        else process.stdout.write(result.markdown);
        return 0;
      }

      case "ci-check": {
        const { values } = parseArgs({
          args: rest,
          options: { base: { type: "string" }, receipt: { type: "string" }, json: { type: "boolean", default: false }, cwd: { type: "string" } },
          strict: true,
        });
        const result = ciCheck({ cwd: cwdOf(values.cwd), base: values.base, receipt: values.receipt });
        if (values.json) process.stdout.write(JSON.stringify(result, null, 2) + "\n");
        else process.stdout.write(`sev ci-check: ${result.ok ? "valid" : "invalid"}: ${result.reason}\n`);
        return result.exitCode;
      }

      case "doctor": {
        const { values } = parseArgs({
          args: rest,
          options: { home: { type: "string" }, json: { type: "boolean", default: false }, cwd: { type: "string" } },
          strict: true,
        });
        const result = doctor({ cwd: cwdOf(values.cwd), home: values.home });
        process.stdout.write(values.json ? JSON.stringify(result, null, 2) + "\n" : formatDoctor(result) + "\n");
        return result.exitCode;
      }

      case "open-pr": {
        const { values } = parseArgs({
          args: rest,
          options: {
            title: { type: "string" },
            base: { type: "string" },
            draft: { type: "boolean", default: false },
            ready: { type: "boolean", default: false },
            "dry-run": { type: "boolean", default: false },
            "no-push": { type: "boolean", default: false },
            "gh-cmd": { type: "string" },
            json: { type: "boolean", default: false },
            cwd: { type: "string" },
          },
          strict: true,
        });
        if (values.draft && values.ready) return fail("use either --draft or --ready, not both");
        const result = openPr({
          cwd: cwdOf(values.cwd),
          title: values.title,
          base: values.base,
          draft: !values.ready,
          dryRun: Boolean(values["dry-run"]),
          push: !values["no-push"],
          ghCmd: values["gh-cmd"],
        });
        process.stdout.write(values.json ? JSON.stringify(result, null, 2) + "\n" : formatOpenPr(result) + "\n");
        return result.exitCode;
      }

      case "stats": {
        const { values } = parseArgs({
          args: rest,
          options: { json: { type: "boolean", default: false }, prs: { type: "boolean", default: false }, "gh-cmd": { type: "string" }, cwd: { type: "string" } },
          strict: true,
        });
        const stats = summarizeTelemetry(cwdOf(values.cwd), { prs: values.prs, ghCmd: values["gh-cmd"] });
        process.stdout.write(values.json ? JSON.stringify(stats, null, 2) + "\n" : formatStats(stats) + "\n");
        return 0;
      }

      case "run-parallel": {
        const { values } = parseArgs({
          args: rest,
          options: {
            "tasks-file": { type: "string" },
            task: { type: "string", multiple: true },
            concurrency: { type: "string" },
            adapter: { type: "string" },
            "adapter-cmd": { type: "string" },
            "implement-adapter": { type: "string" },
            "implement-model": { type: "string" },
            "implement-cmd": { type: "string" },
            "review-adapter": { type: "string" },
            "review-model": { type: "string" },
            "review-cmd": { type: "string" },
            "max-cycles": { type: "string" },
            base: { type: "string" },
            "ack-high-risk": { type: "boolean", default: false },
            "no-plan": { type: "boolean", default: false },
            json: { type: "boolean", default: false },
            cwd: { type: "string" },
          },
          strict: true,
        });
        const concurrency = values.concurrency === undefined ? 2 : Number(values.concurrency);
        if (!Number.isInteger(concurrency) || concurrency < 1) return fail("--concurrency must be a positive integer");
        const passthrough: string[] = [];
        for (const flag of ["adapter", "adapter-cmd", "implement-adapter", "implement-model", "implement-cmd", "review-adapter", "review-model", "review-cmd", "max-cycles", "base"] as const) {
          const v = values[flag];
          if (typeof v === "string") passthrough.push(`--${flag}`, v);
        }
        if (values["ack-high-risk"]) passthrough.push("--ack-high-risk");
        if (values["no-plan"]) passthrough.push("--no-plan");
        const result = await runParallel({
          cwd: cwdOf(values.cwd),
          tasksFile: values["tasks-file"],
          tasks: values.task,
          concurrency,
          passthrough,
        });
        process.stdout.write(values.json ? JSON.stringify(result, null, 2) + "\n" : formatParallel(result) + "\n");
        return result.exitCode;
      }

      default:
        return fail(`unknown command "${command}". See "${CLI_NAME} --help".`);
    }
  } catch (err) {
    if (
      err instanceof ConfigError ||
      err instanceof ContractError ||
      err instanceof GitError ||
      err instanceof InitError ||
      err instanceof VerifyInputError ||
      err instanceof RunError ||
      err instanceof AdapterError ||
      err instanceof PrSummaryError ||
      err instanceof PlanError ||
      err instanceof InstallError ||
      err instanceof OpenPrError ||
      err instanceof ParallelError
    ) {
      return fail(err.message);
    }
    if (err instanceof Error && (err as NodeJS.ErrnoException).code?.startsWith("ERR_PARSE_ARGS")) return fail(err.message);
    return fail(err instanceof Error ? err.message : String(err));
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    process.stderr.write(`${CLI_NAME}: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = EXIT.ERROR;
  },
);
