import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(here, "..", "dist", "cli.js");
const DIST = path.resolve(here, "..", "dist");

interface Run { code: number; stdout: string; stderr: string }

function cli(cwd: string, args: string[], env: Record<string, string> = {}): Run {
  const res = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: { ...process.env, ...env } });
  return { code: res.status ?? -1, stdout: res.stdout, stderr: res.stderr };
}

function git(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(res.status, 0, "git " + args.join(" ") + ": " + res.stderr);
  return res.stdout.trim();
}

function write(cwd: string, rel: string, content: string): void {
  const abs = path.join(cwd, rel);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, content);
}

function readJson(cwd: string, rel: string): any {
  return JSON.parse(readFileSync(path.join(cwd, rel), "utf8"));
}

function setConfig(dir: string, patch: Record<string, unknown>): void {
  const cfg = readJson(dir, "workflow.config.json");
  for (const [k, v] of Object.entries(patch)) {
    if (v && typeof v === "object" && !Array.isArray(v) && cfg[k] && typeof cfg[k] === "object") cfg[k] = { ...cfg[k], ...v };
    else cfg[k] = v;
  }
  write(dir, "workflow.config.json", JSON.stringify(cfg, null, 2) + "\n");
  const hasHead = spawnSync("git", ["rev-parse", "--verify", "-q", "HEAD"], { cwd: dir }).status === 0;
  if (hasHead) {
    git(dir, ["add", "workflow.config.json"]);
    if (spawnSync("git", ["diff", "--cached", "--quiet", "--", "workflow.config.json"], { cwd: dir }).status !== 0) {
      git(dir, ["commit", "-q", "-m", "test: update workflow.config.json", "--", "workflow.config.json"]);
    }
  }
}

const PASS = "node -e \"process.exit(0)\"";

function repo(verifyCommand = PASS): string {
  const dir = mkdtempSync(path.join(tmpdir(), "aw-wave1-"));
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  git(dir, ["config", "user.name", "Test"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  assert.equal(cli(dir, ["init"]).code, 0);
  setConfig(dir, { verifyCommands: [verifyCommand] });
  write(dir, "src/app.js", "export const add = (a, b) => a + b;\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "initial"]);
  return dir;
}

function cleanup(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

// Mock adapter: architect returns a plan; implement writes the file named by the slice; review approves.
const MOCK = [
  'const fs = require("node:fs");',
  'const phase = process.env.AW_PHASE;',
  'const prompt = fs.readFileSync(process.env.AW_PROMPT_FILE, "utf8");',
  'const mode = process.env.MOCK_MODE || "happy";',
  'const sliceMatch = prompt.match(/## Slice \\d+ of \\d+: ([^\\s]+) /);',
  'const slice = sliceMatch ? sliceMatch[1] : null;',
  'fs.appendFileSync(process.env.MOCK_LOG, JSON.stringify({ phase, slice, cycle: Number(process.env.AW_CYCLE), role: process.env.AW_REVIEW_ROLE, reviewer: process.env.AW_REVIEWER, model: process.env.AW_MODEL, claudecode: process.env.CLAUDECODE ?? null, entrypoint: process.env.CLAUDE_CODE_ENTRYPOINT ?? null, prompt }) + "\\n");',
  'const PLAN = JSON.parse(process.env.MOCK_PLAN || "null");',
  'if (phase === "architect") {',
  '  if (mode === "architect-garbage") { console.log("I cannot plan"); process.exit(0); }',
  '  console.log("Plan below:\\n\\u0060\\u0060\\u0060json\\n" + JSON.stringify(PLAN) + "\\n\\u0060\\u0060\\u0060");',
  '} else if (phase === "implement") {',
  '  if (slice) {',
  '    const failOnce = mode === "fail-slice2-once" && slice === "slice-2" && !fs.existsSync(process.env.MOCK_FLAG);',
  '    if (failOnce) { fs.writeFileSync(process.env.MOCK_FLAG, "failed once"); fs.writeFileSync(slice + ".txt", "broken\\n"); }',
  '    else fs.writeFileSync(slice + ".txt", "done\\n");',
  '  } else fs.writeFileSync("result.txt", "done\\n");',
  '  if (mode === "security") { fs.mkdirSync("src/auth", { recursive: true }); fs.writeFileSync("src/auth/login.js", "export const login = () => true;\\n"); }',
  '  if (mode === "data") { fs.mkdirSync("migrations", { recursive: true }); fs.writeFileSync("migrations/002_add.sql", "alter table t add column c int;\\n"); }',
  '  if (mode === "architecture") { for (const d of ["api", "web", "worker"]) { fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(d + "/index.js", "export default 1;\\n"); } }',
  '} else if (phase === "review") {',
  '  const role = process.env.AW_REVIEW_ROLE || "general";',
  '  if (mode === "specialist-reject" && role === "security") { console.log(JSON.stringify({ approved: false, criticalIssues: ["missing authz check"], summary: "security rejects" })); }',
  '  else console.log(JSON.stringify({ approved: true, criticalIssues: [], nonBlockingNotes: ["note from " + role], summary: "ok " + role }));',
  '}',
].join("\n");

const PLAN2 = {
  summary: "Two slices",
  architectureNotes: ["Keep modules separate"],
  slices: [
    { id: "slice-1", title: "First slice", goal: "Create slice-1.txt", expectedFiles: ["slice-1.txt"], acceptanceCriteria: ["slice-1.txt exists"] },
    { id: "slice-2", title: "Second slice", goal: "Create slice-2.txt", expectedFiles: ["slice-2.txt"], acceptanceCriteria: ["slice-2.txt exists"] },
  ],
};

function mock(dir: string, mode: string, plan: unknown = PLAN2): { cmd: string; log: string; flag: string } {
  const script = path.join(dir, "..", path.basename(dir) + "-wave1-mock.cjs");
  writeFileSync(script, MOCK);
  const log = script + ".log";
  writeFileSync(log, "");
  const flag = script + ".flag";
  rmSync(flag, { force: true });
  const cmd = "MOCK_MODE=" + mode + " MOCK_LOG=" + JSON.stringify(log) + " MOCK_FLAG=" + JSON.stringify(flag) + " MOCK_PLAN=" + JSON.stringify(JSON.stringify(plan)) + " node " + JSON.stringify(script);
  return { cmd, log, flag };
}

function mockLog(log: string): any[] {
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

const SLICE_CHECK = "node -e \"const fs=require('fs'); for (const f of fs.readdirSync('.')) if (f.endsWith('.txt') && !fs.readFileSync(f,'utf8').startsWith('done')) process.exit(1);\"";

// ---------------------------------------------------------------- init slash commands

test("init generates Claude and Cursor slash commands and respects overwrite rules", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "aw-wave1-init-"));
  try {
    const run = cli(dir, ["init"]);
    assert.equal(run.code, 0, run.stderr);
    for (const d of [".claude/commands", ".cursor/commands"]) {
      for (const n of ["sev-run.md", "sev-plan.md", "sev-verify.md", "sev-pr.md"]) {
        const f = path.join(dir, d, n);
        assert.ok(existsSync(f), "missing " + d + "/" + n);
        const text = readFileSync(f, "utf8");
        assert.match(text, /^---\ndescription: /);
        assert.ok(text.split("\n").length < 20, n + " should be concise");
      }
      assert.match(readFileSync(path.join(dir, d, "sev-run.md"), "utf8"), /\$ARGUMENTS/);
      assert.match(readFileSync(path.join(dir, d, "sev-plan.md"), "utf8"), /\$ARGUMENTS/);
    }
    for (const s of ["architect-plan", "specialist-security", "specialist-data", "specialist-architecture"]) {
      assert.ok(existsSync(path.join(dir, ".workflow/skills", s, "SKILL.md")), "missing skill " + s);
    }
    const agents = readFileSync(path.join(dir, "AGENTS.md"), "utf8");
    assert.ok(agents.split("\n").length - 1 < 60, "AGENTS.md stays under 60 lines");

    write(dir, ".claude/commands/sev-run.md", "custom\n");
    const again = cli(dir, ["init"]);
    assert.equal(again.code, 0);
    assert.match(again.stdout, /skipped {3}\.claude\/commands\/sev-run\.md/);
    assert.equal(readFileSync(path.join(dir, ".claude/commands/sev-run.md"), "utf8"), "custom\n");
    assert.equal(cli(dir, ["init", "--force"]).code, 0);
    assert.notEqual(readFileSync(path.join(dir, ".claude/commands/sev-run.md"), "utf8"), "custom\n");

    const only = mkdtempSync(path.join(tmpdir(), "aw-wave1-init2-"));
    try {
      assert.equal(cli(only, ["init", "--targets", "claude"]).code, 0);
      assert.ok(existsSync(path.join(only, ".claude/commands/sev-pr.md")));
      assert.ok(!existsSync(path.join(only, ".cursor")));
    } finally {
      cleanup(only);
    }
  } finally {
    cleanup(dir);
  }
});

// ---------------------------------------------------------------- positional task, defaults, nested claude

test("run accepts a positional task and keeps --task working", () => {
  const dir = repo(SLICE_CHECK);
  try {
    const m = mock(dir, "happy");
    setConfig(dir, { runner: { adapter: "custom", adapterCmd: m.cmd } });
    const res = cli(dir, ["run", "Add result file", "--json"]);
    assert.equal(res.code, 0, res.stdout + res.stderr);
    const report = JSON.parse(res.stdout);
    assert.equal(report.task, "Add result file");
    assert.equal(report.status, "passed");
    assert.equal(report.planning.enabled, false);

    const both = cli(dir, ["run", "Other task", "--task", "Different", "--json"]);
    assert.equal(both.code, 4);
    assert.match(both.stderr, /differ/);
    const none = cli(dir, ["run", "--json"]);
    assert.equal(none.code, 4);
    assert.match(none.stderr, /requires a task/);
  } finally {
    cleanup(dir);
  }
});

test("execution.defaultAdapter and execution.defaultWorktree act as defaults; CLI flags win", () => {
  const dir = repo(SLICE_CHECK);
  try {
    const m = mock(dir, "happy");
    setConfig(dir, { runner: { adapterCmd: m.cmd }, execution: { defaultAdapter: "custom", defaultWorktree: true } });
    let res = cli(dir, ["run", "Add result file", "--dry-run"]);
    assert.equal(res.code, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /adapter: custom/);
    assert.match(res.stdout, /worktree: \.workflow\/worktrees\//);

    res = cli(dir, ["run", "Add result file", "--dry-run", "--no-worktree"]);
    assert.match(res.stdout, /worktree: disabled/);

    res = cli(dir, ["run", "Add result file", "--json"]);
    assert.equal(res.code, 0, res.stdout + res.stderr);
    const report = JSON.parse(res.stdout);
    assert.ok(report.worktree, "defaultWorktree created a worktree");
    assert.match(report.branch, /^sev\//);
    assert.ok(!existsSync(path.join(dir, "result.txt")), "main checkout untouched");

    // CLI --adapter wins over execution.defaultAdapter.
    res = cli(dir, ["run", "Add result file", "--dry-run", "--adapter", "claude"]);
    assert.match(res.stdout, /adapter: claude/);

    setConfig(dir, { execution: { planMode: "sometimes" } });
    res = cli(dir, ["run", "Add result file", "--dry-run"]);
    assert.equal(res.code, 4);
    assert.match(res.stderr, /planMode/);
  } finally {
    cleanup(dir);
  }
});

test("claude adapter strips CLAUDECODE and CLAUDE_CODE_ENTRYPOINT from the child environment", () => {
  const dir = repo(SLICE_CHECK);
  const bin = mkdtempSync(path.join(tmpdir(), "aw-wave1-bin-"));
  try {
    const log = path.join(bin, "claude.log");
    const fake = path.join(bin, "claude");
    writeFileSync(fake, "#!/bin/sh\ncat > /dev/null\necho \"CLAUDECODE=${CLAUDECODE:-unset} ENTRYPOINT=${CLAUDE_CODE_ENTRYPOINT:-unset} PHASE=${AW_PHASE}\" >> " + JSON.stringify(log) + "\nif [ \"${AW_PHASE}\" = review ]; then echo '{\"approved\": true, \"criticalIssues\": [], \"summary\": \"ok\"}'; fi\nif [ \"${AW_PHASE}\" = implement ]; then echo done > result.txt; fi\n");
    chmodSync(fake, 0o755);
    const env = { PATH: bin + path.delimiter + process.env.PATH, CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "cli" };
    const res = cli(dir, ["run", "Add result file", "--adapter", "claude", "--json"], env);
    assert.equal(res.code, 0, res.stdout + res.stderr);
    const lines = readFileSync(log, "utf8").trim().split("\n");
    assert.equal(lines.length, 2);
    for (const l of lines) assert.equal(l.startsWith("CLAUDECODE=unset ENTRYPOINT=unset"), true, l);

    // Custom adapters keep their environment untouched.
    const m = mock(dir, "happy");
    rmSync(path.join(dir, "result.txt"));
    const res2 = cli(dir, ["run", "Add result file", "--adapter", "custom", "--adapter-cmd", m.cmd, "--json"], env);
    assert.equal(res2.code, 0, res2.stdout + res2.stderr);
    assert.ok(mockLog(m.log).every((c) => c.claudecode === "1" && c.entrypoint === "cli"));
  } finally {
    cleanup(dir);
    cleanup(bin);
  }
});

// ---------------------------------------------------------------- plan command and triage

test("shouldPlanTask triage: auto skips simple tasks and plans complex ones; flags win", async () => {
  const { shouldPlanTask } = await import(pathToFileURL(path.join(DIST, "plan.js")).href);
  const auto = { execution: { planMode: "auto" } };
  assert.equal(shouldPlanTask("Add result file", auto, undefined).plan, false);
  assert.equal(shouldPlanTask("Add migration", auto, undefined).plan, false);
  assert.equal(shouldPlanTask("Fix typo in README", auto, undefined).plan, false);
  const complex = "Build billing: 1. add subscription model 2. add checkout endpoint 3. add webhook handler";
  assert.equal(shouldPlanTask(complex, auto, undefined).plan, true);
  assert.equal(shouldPlanTask("Redesign the architecture of the storage layer", auto, undefined).plan, true);
  assert.equal(shouldPlanTask("Add result file", auto, true).plan, true);
  assert.equal(shouldPlanTask(complex, auto, false).plan, false);
  assert.equal(shouldPlanTask(complex, { execution: { planMode: "never" } }, undefined).plan, false);
  assert.equal(shouldPlanTask("Add result file", { execution: { planMode: "always" } }, undefined).plan, true);
  assert.equal(shouldPlanTask(complex, { execution: { planMode: "always" } }, false).plan, false);
});

test("plan command writes .workflow/plan.json without changing code", () => {
  const dir = repo(SLICE_CHECK);
  try {
    const m = mock(dir, "happy");
    setConfig(dir, { runner: { adapter: "custom", adapterCmd: m.cmd } });
    const res = cli(dir, ["plan", "Build billing", "--architect-model", "planner-x", "--json"]);
    assert.equal(res.code, 0, res.stdout + res.stderr);
    const plan = JSON.parse(res.stdout);
    assert.equal(plan.task, "Build billing");
    assert.equal(plan.slices.length, 2);
    assert.equal(plan.slices[0].id, "slice-1");
    assert.deepEqual(plan.architectureNotes, ["Keep modules separate"]);
    assert.equal(plan.architect.model, "planner-x");
    assert.deepEqual(readJson(dir, ".workflow/plan.json").slices.map((s: any) => s.id), ["slice-1", "slice-2"]);
    const calls = mockLog(m.log);
    assert.deepEqual(calls.map((c) => [c.phase, c.model]), [["architect", "planner-x"]]);
    assert.match(calls[0].prompt, /Repository files/);
    assert.equal(git(dir, ["status", "--porcelain", "--untracked-files=all", "--", "src"]), "", "plan does not change project files");

    const text = cli(dir, ["plan", "--task", "Build billing"]);
    assert.equal(text.code, 0, text.stderr);
    assert.match(text.stdout, /slice-2: Second slice/);

    const bad = mock(dir, "architect-garbage");
    setConfig(dir, { runner: { adapter: "custom", adapterCmd: bad.cmd } });
    const fail = cli(dir, ["plan", "Build billing"]);
    assert.equal(fail.code, 4);
    assert.match(fail.stderr, /valid plan JSON/);
  } finally {
    cleanup(dir);
  }
});

// ---------------------------------------------------------------- init slash commands


// ---------------------------------------------------------------- sliced execution

test("run --plan executes slices with plan, progress handoff, state, and worktree checkpoints", () => {
  const dir = repo(SLICE_CHECK);
  try {
    const m = mock(dir, "happy");
    setConfig(dir, { runner: { adapter: "custom", adapterCmd: m.cmd } });
    const res = cli(dir, ["run", "Build billing", "--plan", "--worktree", "--json"]);
    assert.equal(res.code, 0, res.stdout + res.stderr);
    const report = JSON.parse(res.stdout);
    assert.equal(report.status, "passed");
    assert.equal(report.planning.enabled, true);
    assert.deepEqual(report.planning.slices.map((s: any) => [s.id, s.status]), [["slice-1", "passed"], ["slice-2", "passed"]]);
    assert.deepEqual(mockLog(m.log).map((c) => c.phase + (c.slice ? ":" + c.slice : "")), ["architect", "implement:slice-1", "review:slice-1", "implement:slice-2", "review:slice-2"]);

    const wt = path.join(dir, report.worktree);
    assert.ok(existsSync(path.join(wt, ".workflow/plan.json")));
    const state = readJson(dir, ".workflow/state.json");
    assert.equal(state.version, 1);
    assert.equal(state.status, "passed");
    assert.deepEqual(state.completedSlices, ["slice-1", "slice-2"]);
    assert.equal(state.failedSliceId, null);
    assert.equal(state.branch, report.branch);
    assert.equal(state.worktreePath, report.worktree);
    assert.ok(state.sliceResults.every((r: any) => r.checkpointCommit));

    const progress = readFileSync(path.join(wt, ".workflow/progress.md"), "utf8");
    assert.match(progress, /## slice-1: First slice — passed/);
    assert.match(progress, /## slice-2: Second slice — passed/);
    const slice2Prompt = mockLog(m.log).find((c) => c.phase === "implement" && c.slice === "slice-2").prompt;
    assert.match(slice2Prompt, /Handoff from previous slices/);
    assert.match(slice2Prompt, /slice-1: First slice — passed/);
    assert.match(slice2Prompt, /Acceptance criteria/);

    const subjects = git(wt, ["log", "--format=%s"]).split("\n");
    assert.ok(subjects.includes("sev(slice-1): First slice"), subjects.join(" | "));
    assert.ok(subjects.includes("sev(slice-2): Second slice"), subjects.join(" | "));
    assert.deepEqual(git(wt, ["show", "--format=", "--name-only", "HEAD"]).trim().split("\n").filter((f) => !f.startsWith(".workflow/")), ["slice-2.txt"]);
    assert.ok(!existsSync(path.join(dir, "slice-1.txt")), "main checkout untouched");

    const md = readFileSync(path.join(dir, ".workflow/run-report.md"), "utf8");
    assert.match(md, /## Slices/);
    assert.match(md, /Slice slice-2, Cycle 1/);
    const pr = cli(wt, ["pr-summary"]);
    assert.equal(pr.code, 0, pr.stderr);
    assert.match(pr.stdout, /### Planned slices/);
    assert.match(pr.stdout, /Second slice/);
  } finally {
    cleanup(dir);
  }
});

test("auto planMode plans complex tasks and --plan-file runs a saved plan", () => {
  const dir = repo(SLICE_CHECK);
  try {
    const m = mock(dir, "happy");
    setConfig(dir, { runner: { adapter: "custom", adapterCmd: m.cmd } });
    const complex = "Build billing: 1. add subscription model 2. add checkout endpoint 3. add webhook handler";
    let res = cli(dir, ["run", complex, "--json"]);
    assert.equal(res.code, 0, res.stdout + res.stderr);
    assert.equal(JSON.parse(res.stdout).planning.enabled, true);
    assert.equal(mockLog(m.log)[0].phase, "architect");

    write(dir, "my-plan.json", JSON.stringify(PLAN2));
    const m2 = mock(dir, "happy");
    setConfig(dir, { runner: { adapter: "custom", adapterCmd: m2.cmd } });
    res = cli(dir, ["run", "Anything", "--plan-file", "my-plan.json", "--json"]);
    assert.equal(res.code, 0, res.stdout + res.stderr);
    const report = JSON.parse(res.stdout);
    assert.equal(report.planning.slices.length, 2);
    assert.ok(!mockLog(m2.log).some((c) => c.phase === "architect"), "plan file skips the architect");
  } finally {
    cleanup(dir);
  }
});

test("failure on slice 2 followed by run --resume skips slice 1 and completes slice 2", () => {
  const dir = repo(SLICE_CHECK);
  try {
    const m = mock(dir, "fail-slice2-once");
    setConfig(dir, { runner: { adapter: "custom", adapterCmd: m.cmd }, maxFixCycles: 1 });
    let res = cli(dir, ["run", "Build billing", "--plan", "--worktree", "--json"]);
    assert.equal(res.code, 1, res.stdout + res.stderr);
    let report = JSON.parse(res.stdout);
    assert.equal(report.status, "circuit_breaker_tripped");
    assert.match(report.reason, /slice-2/);
    let state = readJson(dir, ".workflow/state.json");
    assert.deepEqual(state.completedSlices, ["slice-1"]);
    assert.equal(state.failedSliceId, "slice-2");
    const wt = path.join(dir, report.worktree);
    assert.ok(git(wt, ["log", "--format=%s"]).split("\n").includes("sev(slice-1): First slice"));

    writeFileSync(m.log, "");
    res = cli(dir, ["run", "--resume", "--json"]);
    assert.equal(res.code, 0, res.stdout + res.stderr);
    report = JSON.parse(res.stdout);
    assert.equal(report.status, "passed");
    assert.equal(report.planning.resumed, true);
    assert.deepEqual(report.planning.slices.map((s: any) => [s.id, s.status]), [["slice-1", "skipped"], ["slice-2", "passed"]]);
    const calls = mockLog(m.log);
    assert.ok(calls.length > 0);
    assert.ok(calls.every((c) => c.slice === "slice-2"), "only slice 2 runs on resume: " + JSON.stringify(calls.map((c) => [c.phase, c.slice])));
    assert.ok(!calls.some((c) => c.phase === "architect"), "resume does not re-plan");
    state = readJson(dir, ".workflow/state.json");
    assert.equal(state.status, "passed");
    assert.deepEqual(state.completedSlices, ["slice-1", "slice-2"]);
    assert.equal(state.failedSliceId, null);
    assert.equal(readFileSync(path.join(wt, "slice-2.txt"), "utf8"), "done\n");
    assert.ok(git(wt, ["log", "--format=%s"]).split("\n").includes("sev(slice-2): Second slice"));

    const missing = cli(dir, ["run", "--resume", "does-not-exist.json"]);
    assert.equal(missing.code, 4);
  } finally {
    cleanup(dir);
  }
});

// ---------------------------------------------------------------- specialist reviewers

test("specialist reviewers are triggered by diff paths/risk and rendered in reports and pr-summary", () => {
  const cases: [string, string, string | null][] = [
    ["security", "security-specialist", "security"],
    ["data", "data-specialist", "data"],
    ["architecture", "architecture-specialist", "architecture"],
    ["happy", "", null],
  ];
  for (const [mode, label, role] of cases) {
    const dir = repo(SLICE_CHECK);
    try {
      const m = mock(dir, mode);
      setConfig(dir, { runner: { adapter: "custom", adapterCmd: m.cmd, reviewPanel: [{ adapter: "custom", adapterCmd: m.cmd, label: "general-reviewer" }] } });
      const res = cli(dir, ["run", "Change " + mode, "--ack-high-risk", "--json"]);
      assert.equal(res.code, 0, mode + ": " + res.stdout + res.stderr);
      const report = JSON.parse(res.stdout);
      const reviewers = report.cycles[0].review.reviewers;
      assert.equal(reviewers[0].label, "general-reviewer");
      assert.equal(reviewers[0].role, "general");
      if (role) {
        const sp = reviewers.find((r: any) => r.label === label);
        assert.ok(sp, mode + " specialist missing: " + JSON.stringify(reviewers.map((r: any) => r.label)));
        assert.equal(sp.role, role);
        assert.equal(report.cycles[0].review.mode, "panel");
        assert.deepEqual(sp.nonBlockingNotes, ["note from " + role]);
        const call = mockLog(m.log).find((c) => c.reviewer === label);
        assert.equal(call.role, role);
        assert.match(call.prompt, new RegExp("Specialist lens: " + role));
        const md = readFileSync(path.join(dir, ".workflow/run-report.md"), "utf8");
        assert.ok(md.includes(label + ": custom → approved"), md);
        assert.ok(md.includes("note: note from " + role), md);
        const pr = cli(dir, ["pr-summary"]);
        assert.ok(pr.stdout.includes(label + ": " + String.fromCharCode(96) + "custom" + String.fromCharCode(96) + " → approved"), pr.stdout);
      } else {
        assert.equal(reviewers.length, 1, "simple change gets no specialists");
      }
    } finally {
      cleanup(dir);
    }
  }
});

test("specialists: explicit roles are not duplicated, autoSpecialists false disables them, high risk adds security", () => {
  const dir = repo(SLICE_CHECK);
  try {
    const m = mock(dir, "security");
    setConfig(dir, { runner: { adapter: "custom", adapterCmd: m.cmd, reviewPanel: [{ adapter: "custom", adapterCmd: m.cmd, label: "sec", role: "security" }] } });
    let res = cli(dir, ["run", "Add login", "--ack-high-risk", "--json"]);
    assert.equal(res.code, 0, res.stdout + res.stderr);
    let reviewers = JSON.parse(res.stdout).cycles[0].review.reviewers;
    assert.deepEqual(reviewers.map((r: any) => [r.label, r.role]), [["sec", "security"]]);

    setConfig(dir, { runner: { autoSpecialists: false, reviewPanel: [{ adapter: "custom", adapterCmd: m.cmd, label: "a" }, { adapter: "custom", adapterCmd: m.cmd, label: "b" }] } });
    res = cli(dir, ["run", "Add login", "--ack-high-risk", "--json"]);
    assert.equal(res.code, 0, res.stdout + res.stderr);
    reviewers = JSON.parse(res.stdout).cycles[0].review.reviewers;
    assert.deepEqual(reviewers.map((r: any) => r.label), ["a", "b"]);

    // Explicit autoSpecialists without a panel adds specialists next to the single reviewer.
    setConfig(dir, { runner: { autoSpecialists: true, reviewPanel: [] } });
    res = cli(dir, ["run", "Add login", "--ack-high-risk", "--json"]);
    assert.equal(res.code, 0, res.stdout + res.stderr);
    reviewers = JSON.parse(res.stdout).cycles[0].review.reviewers;
    assert.deepEqual(reviewers.map((r: any) => r.role), ["general", "security"]);

    // Without panel and without explicit setting, behavior is unchanged.
    const cfg = readJson(dir, "workflow.config.json");
    delete cfg.runner.autoSpecialists;
    write(dir, "workflow.config.json", JSON.stringify(cfg, null, 2));
    git(dir, ["commit", "-q", "-m", "drop autoSpecialists", "--", "workflow.config.json"]);
    res = cli(dir, ["run", "Add login", "--ack-high-risk", "--json"]);
    reviewers = JSON.parse(res.stdout).cycles[0].review.reviewers;
    assert.equal(reviewers.length, 1);
  } finally {
    cleanup(dir);
  }

  const high = repo(SLICE_CHECK);
  try {
    const m = mock(high, "happy");
    setConfig(high, { highRiskPatterns: ["result.txt"], runner: { adapter: "custom", adapterCmd: m.cmd, reviewPanel: [{ adapter: "custom", adapterCmd: m.cmd, label: "a" }] } });
    const res = cli(high, ["run", "Risky change", "--ack-high-risk", "--json"]);
    assert.equal(res.code, 0, res.stdout + res.stderr);
    const report = JSON.parse(res.stdout);
    assert.equal(report.receipt.riskLevel, "high");
    assert.deepEqual(report.cycles[0].review.reviewers.map((r: any) => r.role), ["general", "security"]);
  } finally {
    cleanup(high);
  }
});

test("a rejecting specialist blocks approval and its issue is fed back", () => {
  const dir = repo(SLICE_CHECK);
  try {
    const m = mock(dir, "specialist-reject");
    setConfig(dir, { maxFixCycles: 1, highRiskPatterns: ["result.txt"], runner: { adapter: "custom", adapterCmd: m.cmd, reviewPanel: [{ adapter: "custom", adapterCmd: m.cmd, label: "a" }] } });
    const res = cli(dir, ["run", "Add login", "--ack-high-risk", "--json"]);
    assert.equal(res.code, 1, res.stdout + res.stderr);
    const report = JSON.parse(res.stdout);
    assert.equal(report.status, "circuit_breaker_tripped");
    assert.ok(report.cycles[0].review.verdict.criticalIssues.some((i: string) => i === "[security-specialist] missing authz check"));
  } finally {
    cleanup(dir);
  }
});
