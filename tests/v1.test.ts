import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(here, "..", "dist", "cli.js");

interface Run { code: number; stdout: string; stderr: string }

function cli(cwd: string, args: string[]): Run {
  const res = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8" });
  return { code: res.status ?? -1, stdout: res.stdout, stderr: res.stderr };
}

function git(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(res.status, 0, `git ${args.join(" ")}: ${res.stderr}`);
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
  write(dir, "workflow.config.json", JSON.stringify({ ...cfg, ...patch }, null, 2) + "\n");
  const hasHead = spawnSync("git", ["rev-parse", "--verify", "-q", "HEAD"], { cwd: dir }).status === 0;
  if (hasHead) {
    git(dir, ["add", "workflow.config.json"]);
    if (spawnSync("git", ["diff", "--cached", "--quiet", "--", "workflow.config.json"], { cwd: dir }).status !== 0) {
      git(dir, ["commit", "-q", "-m", "test: update workflow.config.json", "--", "workflow.config.json"]);
    }
  }
}

const PASS = "node -e \"process.exit(0)\"";

/** Repo with workflow installed, committed, and a passing verify command. */
function repo(verifyCommand = PASS): string {
  const dir = mkdtempSync(path.join(tmpdir(), "aw-v1-"));
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  git(dir, ["config", "user.name", "Test"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  assert.equal(cli(dir, ["init"]).code, 0);
  setConfig(dir, { verifyCommands: [verifyCommand] });
  write(dir, "src/app.js", "export const add = (a, b) => a + b;\n");
  write(
    dir,
    "tests/app.test.js",
    "import { test } from 'node:test';\nimport assert from 'node:assert';\ntest('adds', () => {\n  assert.equal(1 + 1, 2);\n  assert.equal(2 + 2, 4);\n});\n",
  );
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "initial"]);
  return dir;
}

function cleanup(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------- record-red

test("record-red records a failing command and refuses a passing one", () => {
  const dir = repo();
  try {
    const red = cli(dir, ["record-red", "--cmd", "node -e \"console.error('expected 3'); process.exit(1)\"", "--json"]);
    assert.equal(red.code, 0, red.stdout + red.stderr);
    const proof = readJson(dir, ".workflow/red-proof.json");
    assert.equal(proof.exitCode, 1);
    assert.match(proof.command, /expected 3/);
    assert.match(proof.outputSnippet, /expected 3/);
    assert.match(proof.head, /^[0-9a-f]{40}$/);
    assert.match(proof.diffHash, /^[0-9a-f]{64}$/);
    assert.ok(!Number.isNaN(Date.parse(proof.timestamp)));

    const green = cli(dir, ["record-red", "--cmd", PASS]);
    assert.equal(green.code, 1);
    assert.match(green.stdout, /must fail first/);
    assert.equal(readJson(dir, ".workflow/red-proof.json").exitCode, 1, "passing run must not overwrite the red proof");

    assert.equal(cli(dir, ["record-red"]).code, 4);
  } finally {
    cleanup(dir);
  }
});

test("verify records redToGreen and enforces requireRedProof", () => {
  const dir = repo();
  try {
    write(dir, "src/app.js", "export const add = (a, b) => a + b;\nexport const sub = (a, b) => a - b;\n");
    let run = cli(dir, ["verify", "--json"]);
    assert.equal(run.code, 0, run.stdout);
    assert.equal(JSON.parse(run.stdout).redToGreen.recorded, false);

    setConfig(dir, { requireRedProof: true });
    run = cli(dir, ["verify"]);
    assert.equal(run.code, 2, run.stdout);
    assert.equal(readJson(dir, ".workflow/last-receipt.json").guards.redProof.ok, false);

    // Red command fails until feature.txt exists: simulate fail-first then implement.
    const redCmd = "node -e \"process.exit(require('fs').existsSync('feature.txt') ? 0 : 1)\"";
    assert.equal(cli(dir, ["record-red", "--cmd", redCmd]).code, 0);
    run = cli(dir, ["verify"]);
    assert.equal(run.code, 2, "red command still fails, so red -> green is not complete");
    assert.equal(readJson(dir, ".workflow/last-receipt.json").redToGreen.passedNow, false);

    write(dir, "feature.txt", "done\n");
    run = cli(dir, ["verify", "--json"]);
    assert.equal(run.code, 0, run.stdout);
    const r = JSON.parse(run.stdout);
    assert.equal(r.redToGreen.recorded, true);
    assert.equal(r.redToGreen.passedNow, true);
    assert.equal(r.redToGreen.command, redCmd);
    assert.ok(!r.changedFiles.some((f: any) => f.path === ".workflow/red-proof.json"), "red proof is diff noise");
  } finally {
    cleanup(dir);
  }
});

// ---------------------------------------------------------------- assertion drop

test("verify blocks a net assertion drop in a modified test file", () => {
  const dir = repo();
  try {
    write(
      dir,
      "tests/app.test.js",
      "import { test } from 'node:test';\nimport assert from 'node:assert';\ntest('adds', () => {\n  assert.equal(1 + 1, 2);\n});\n",
    );
    const run = cli(dir, ["verify"]);
    assert.equal(run.code, 2, run.stdout);
    const v = readJson(dir, ".workflow/last-receipt.json").guards.testWeakening.violations;
    assert.equal(v[0].file, "tests/app.test.js");
    assert.match(v[0].detail, /net assertion drop: 1 assertion\(s\) removed, 0 added, 0 new test cases/);

    // Rewriting an assertion without dropping the count is fine.
    write(
      dir,
      "tests/app.test.js",
      "import { test } from 'node:test';\nimport assert from 'node:assert';\ntest('adds', () => {\n  assert.strictEqual(1 + 1, 2);\n  assert.equal(2 + 2, 4);\n});\n",
    );
    assert.equal(cli(dir, ["verify"]).code, 0);

    // Dropping an assertion while adding a new test case is allowed.
    write(
      dir,
      "tests/app.test.js",
      "import { test } from 'node:test';\nimport assert from 'node:assert';\ntest('adds', () => {\n  assert.equal(1 + 1, 2);\n});\ntest('adds again', () => {\n  assert.equal(3 + 3, 6);\n});\n",
    );
    assert.equal(cli(dir, ["verify"]).code, 0);
  } finally {
    cleanup(dir);
  }
});

// ---------------------------------------------------------------- visual evidence

test("verify records visual evidence and exits 4 for a missing screenshot", () => {
  const dir = repo();
  try {
    write(dir, "src/app.js", "export const add = (a, b) => b + a;\n");
    write(dir, "evidence/home.png", "PNGDATA-1");
    write(dir, "evidence/detail.png", "PNGDATA-22");
    const run = cli(dir, ["verify", "--json", "--preview-url", "https://preview.example.com/pr/1", "--screenshot", "evidence/home.png", "--screenshot", "evidence/detail.png"]);
    assert.equal(run.code, 0, run.stdout + run.stderr);
    const ve = JSON.parse(run.stdout).visualEvidence;
    assert.equal(ve.previewUrl, "https://preview.example.com/pr/1");
    assert.equal(ve.screenshots.length, 2);
    assert.equal(ve.screenshots[0].path, "evidence/home.png");
    assert.equal(ve.screenshots[0].sizeBytes, 9);
    assert.match(ve.screenshots[1].sha256, /^[0-9a-f]{64}$/);
    assert.equal(ve.screenshots[1].sizeBytes, 10);

    const missing = cli(dir, ["verify", "--screenshot", "evidence/missing.png"]);
    assert.equal(missing.code, 4);
    assert.match(missing.stderr, /screenshot not found/);

    // Config-based evidence.
    setConfig(dir, { visualEvidence: { enabled: true, previewUrl: "https://staging.example.com", screenshots: ["evidence/home.png"] } });
    const fromCfg = JSON.parse(cli(dir, ["verify", "--json"]).stdout);
    assert.equal(fromCfg.visualEvidence.previewUrl, "https://staging.example.com");
    assert.equal(fromCfg.visualEvidence.screenshots.length, 1);
  } finally {
    cleanup(dir);
  }
});

// ---------------------------------------------------------------- pr-summary & ci-check

test("pr-summary renders receipt, review, and visual evidence", () => {
  const dir = repo();
  try {
    write(dir, "src/app.js", "export const add = (a, b) => b + a;\n");
    write(dir, "shot.png", "img");
    assert.equal(cli(dir, ["verify", "--preview-url", "https://preview.example.com", "--screenshot", "shot.png"]).code, 0);
    write(
      dir,
      ".workflow/run-report.json",
      JSON.stringify({
        status: "passed",
        cyclesUsed: 1,
        maxCycles: 3,
        adapter: "custom",
        cycles: [{ cycle: 1, review: { verdict: { approved: true, criticalIssues: [], summary: "looks solid" } } }],
      }),
    );
    const out = cli(dir, ["pr-summary"]);
    assert.equal(out.code, 0, out.stderr);
    assert.match(out.stdout, /✅ passed/);
    assert.match(out.stdout, /Blast-radius risk:\*\* low/);
    assert.match(out.stdout, /Red → green:/);
    assert.match(out.stdout, /\| Command \| Exit \| Duration \|/);
    assert.match(out.stdout, /\| testWeakening \| ok \|/);
    assert.match(out.stdout, /Cycle 1: approved — looks solid/);
    assert.match(out.stdout, /Preview: https:\/\/preview\.example\.com/);
    assert.match(out.stdout, /Screenshot: `shot\.png`/);

    const file = cli(dir, ["pr-summary", "--out", "out/pr.md"]);
    assert.equal(file.code, 0);
    assert.match(readFileSync(path.join(dir, "out/pr.md"), "utf8"), /sev delivery/);

    rmSync(path.join(dir, ".workflow/last-receipt.json"));
    assert.equal(cli(dir, ["pr-summary"]).code, 4);
  } finally {
    cleanup(dir);
  }
});

test("ci-check accepts a valid receipt and rejects missing, failed, or stale receipts", () => {
  const dir = repo();
  try {
    assert.equal(cli(dir, ["ci-check"]).code, 2, "missing receipt");

    write(dir, "src/app.js", "export const add = (a, b) => b + a;\n");
    assert.equal(cli(dir, ["verify"]).code, 0);
    let ci = cli(dir, ["ci-check", "--json"]);
    assert.equal(ci.code, 0, ci.stdout);
    assert.equal(JSON.parse(ci.stdout).ok, true);

    // Untracked noise does not make the receipt stale.
    write(dir, ".workflow/run-report.md", "noise\n");
    assert.equal(cli(dir, ["ci-check"]).code, 0);

    // Code changed after verify -> stale.
    write(dir, "src/app.js", "export const add = (a, b) => a + b + 0;\n");
    ci = cli(dir, ["ci-check"]);
    assert.equal(ci.code, 2);
    assert.match(ci.stdout, /stale/);

    // New untracked file after verify -> stale.
    write(dir, "src/app.js", "export const add = (a, b) => b + a;\n");
    assert.equal(cli(dir, ["ci-check"]).code, 0);
    write(dir, "src/extra.js", "export {};\n");
    assert.equal(cli(dir, ["ci-check"]).code, 2);

    // Failed receipt.
    rmSync(path.join(dir, "src/extra.js"));
    write(dir, ".env", "X=1\n");
    assert.equal(cli(dir, ["verify"]).code, 2);
    ci = cli(dir, ["ci-check"]);
    assert.equal(ci.code, 2);
    assert.match(ci.stdout, /expected "passed"/);
  } finally {
    cleanup(dir);
  }
});

test("ci-check with --base validates committed work on a branch", () => {
  const dir = repo();
  try {
    const base = git(dir, ["rev-parse", "HEAD"]);
    git(dir, ["switch", "-q", "-c", "feature"]);
    write(dir, "src/app.js", "export const add = (a, b) => b + a;\n");
    git(dir, ["commit", "-qam", "change"]);
    assert.equal(cli(dir, ["verify", "--base", base]).code, 0);
    assert.equal(cli(dir, ["ci-check", "--base", base]).code, 0);
    assert.equal(cli(dir, ["ci-check"]).code, 2, "against HEAD the committed change is not in the diff");
  } finally {
    cleanup(dir);
  }
});

// ---------------------------------------------------------------- init detection & CI

test("init auto-detects Node, Go, Python, Rust and scaffolds CI on --ci", () => {
  const cases: [string, (d: string) => void, string[]][] = [
    [
      "npm",
      (d) => write(d, "package.json", JSON.stringify({ scripts: { build: "tsc", test: "node --test", lint: "eslint .", typecheck: "tsc --noEmit" } })),
      ["npm run typecheck", "npm run lint", "npm test", "npm run build"],
    ],
    [
      "pnpm",
      (d) => {
        write(d, "package.json", JSON.stringify({ scripts: { test: "vitest" } }));
        write(d, "pnpm-lock.yaml", "lockfileVersion: 9\n");
      },
      ["pnpm test"],
    ],
    ["go", (d) => write(d, "go.mod", "module example.com/x\n\ngo 1.22\n"), ["go test ./..."]],
    ["python", (d) => write(d, "pyproject.toml", "[project]\nname = 'x'\n"), ["pytest"]],
    ["rust", (d) => write(d, "Cargo.toml", "[package]\nname = 'x'\n"), ["cargo test"]],
  ];
  for (const [name, setup, expected] of cases) {
    const dir = mkdtempSync(path.join(tmpdir(), `aw-detect-${name}-`));
    try {
      setup(dir);
      const run = cli(dir, ["init", "--ci"]);
      assert.equal(run.code, 0, run.stderr);
      assert.match(run.stdout, /detected stack:/);
      assert.deepEqual(readJson(dir, "workflow.config.json").verifyCommands, expected, name);
      const wf = readFileSync(path.join(dir, ".github/workflows/severance-verify.yml"), "utf8");
      assert.match(wf, /npx --yes "\$SEV" ci-check --base "origin\/\$BASE_REF"/);
      assert.match(readFileSync(path.join(dir, ".gitignore"), "utf8"), /\.workflow\/worktrees\//);
    } finally {
      cleanup(dir);
    }
  }

  const empty = mkdtempSync(path.join(tmpdir(), "aw-detect-none-"));
  try {
    const run = cli(empty, ["init"]);
    assert.equal(run.code, 0);
    assert.match(run.stdout, /unknown/);
    assert.match(readJson(empty, "workflow.config.json").verifyCommands[0], /exit 1/);
    assert.ok(!existsSync(path.join(empty, ".github")));
  } finally {
    cleanup(empty);
  }
});

// ---------------------------------------------------------------- run

const MOCK = `
const fs = require("node:fs");
const phase = process.env.AW_PHASE;
const cycle = Number(process.env.AW_CYCLE);
const mode = process.env.MOCK_MODE || "happy";
const prompt = fs.readFileSync(process.env.AW_PROMPT_FILE, "utf8");
let stdin = "";
try { stdin = fs.readFileSync(0, "utf8"); } catch {}
fs.appendFileSync(process.env.MOCK_LOG, JSON.stringify({ phase, cycle, task: process.env.AW_TASK, cwd: process.cwd(), workdir: process.env.AW_WORKDIR, receipt: process.env.AW_RECEIPT_FILE, stdinMatches: stdin === prompt, model: process.env.AW_MODEL, reviewer: process.env.AW_REVIEWER, prompt }) + "\\n");
if (phase === "implement") {
  if (mode === "happy") fs.writeFileSync("result.txt", "done\\n");
  if (mode === "verify-fail") fs.writeFileSync("result.txt", cycle >= 2 && prompt.includes("Failures from the previous cycle") ? "done\\n" : "broken\\n");
  if (mode === "review-reject") fs.writeFileSync("result.txt", cycle >= 2 && prompt.includes("review: missing edge case") ? "done-fixed\\n" : "done\\n");
  if (mode === "never") fs.writeFileSync("result.txt", "broken\\n");
  if (mode === "high-risk") { fs.mkdirSync("migrations", { recursive: true }); fs.writeFileSync("migrations/001.sql", "select 1;\\n"); }
  if (mode === "panel") fs.writeFileSync("result.txt", cycle >= 2 && prompt.includes("review: [reviewer-b] panel issue from b") ? "done-fixed\\n" : "done\\n");
  if (mode === "medium-risk") { fs.writeFileSync("result.txt", "done\\n"); fs.writeFileSync("package.json", JSON.stringify({ name: "x", version: "1.0." + cycle }) + "\\n"); }
} else if (phase === "review") {
  if (!prompt.includes("## Diff") || !fs.existsSync(process.env.AW_RECEIPT_FILE)) { console.log("review missing inputs"); process.exit(0); }
  if (mode === "review-reject" && !fs.readFileSync("result.txt", "utf8").includes("fixed")) {
    console.log("Here is my verdict:\\n\`\`\`json\\n" + JSON.stringify({ approved: false, criticalIssues: ["missing edge case"], summary: "needs work" }) + "\\n\`\`\`");
  } else if (mode === "panel" && process.env.AW_REVIEWER === "reviewer-b" && !fs.readFileSync("result.txt", "utf8").includes("fixed")) {
    console.log(JSON.stringify({ approved: false, criticalIssues: ["panel issue from b"], summary: "b rejects" }));
  } else {
    console.log(JSON.stringify({ approved: true, criticalIssues: [], summary: "ok" }));
  }
}
`;

function mockAdapter(dir: string): { cmd: string; log: string } {
  const script = path.join(dir, "..", path.basename(dir) + "-mock.cjs");
  writeFileSync(script, MOCK);
  return { cmd: `node ${JSON.stringify(script)}`, log: script + ".log" };
}

function mockLog(log: string): any[] {
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

function runRepo(mode: string, verifyCommand?: string): { dir: string; cmd: string; log: string } {
  const check = verifyCommand ?? "node -e \"const fs=require('fs'); process.exit(fs.existsSync('result.txt') && fs.readFileSync('result.txt','utf8').startsWith('done') ? 0 : 1)\"";
  const dir = repo(check);
  const { cmd, log } = mockAdapter(dir);
  writeFileSync(log, "");
  return { dir, cmd: `MOCK_MODE=${mode} MOCK_LOG=${JSON.stringify(log)} ${cmd}`, log };
}

test("run: happy path passes after implement, verify, and fresh review", () => {
  const { dir, cmd, log } = runRepo("happy");
  try {
    const res = cli(dir, ["run", "--task", "Add result file", "--adapter", "custom", "--adapter-cmd", cmd, "--json"]);
    assert.equal(res.code, 0, res.stdout + res.stderr);
    const report = JSON.parse(res.stdout);
    assert.equal(report.status, "passed");
    assert.equal(report.cyclesUsed, 1);
    assert.equal(report.cycles[0].review.verdict.approved, true);
    const calls = mockLog(log);
    assert.deepEqual(calls.map((c) => c.phase), ["implement", "review"]);
    assert.ok(calls.every((c) => c.stdinMatches), "prompt is piped on stdin");
    assert.ok(calls.every((c) => c.task === "Add result file"));
    assert.ok(calls.every((c) => path.resolve(c.workdir) === path.resolve(c.cwd)));
    assert.ok(existsSync(path.join(dir, ".workflow/run-report.json")));
    assert.match(readFileSync(path.join(dir, ".workflow/run-report.md"), "utf8"), /Status: \*\*passed\*\*/);
  } finally {
    cleanup(dir);
  }
});

test("run: verify failure is fed back and fixed on the next cycle", () => {
  const { dir, cmd, log } = runRepo("verify-fail");
  try {
    const res = cli(dir, ["run", "--task", "Fix it", "--adapter", "custom", "--adapter-cmd", cmd, "--json"]);
    assert.equal(res.code, 0, res.stdout + res.stderr);
    const report = JSON.parse(res.stdout);
    assert.equal(report.status, "passed");
    assert.equal(report.cyclesUsed, 2);
    assert.equal(report.cycles[0].verify.exitCode, 1);
    assert.equal(report.cycles[0].review, null, "review only runs after verify passes");
    assert.deepEqual(mockLog(log).map((c) => c.phase), ["implement", "implement", "review"]);
  } finally {
    cleanup(dir);
  }
});

test("run: adversarial review rejection (fenced JSON) is fed back and fixed", () => {
  const { dir, cmd, log } = runRepo("review-reject");
  try {
    const res = cli(dir, ["run", "--task", "Handle edge case", "--adapter", "custom", "--adapter-cmd", cmd, "--json"]);
    assert.equal(res.code, 0, res.stdout + res.stderr);
    const report = JSON.parse(res.stdout);
    assert.equal(report.status, "passed");
    assert.equal(report.cyclesUsed, 2);
    assert.equal(report.cycles[0].review.verdict.approved, false);
    assert.deepEqual(report.cycles[0].review.verdict.criticalIssues, ["missing edge case"]);
    assert.equal(readFileSync(path.join(dir, "result.txt"), "utf8"), "done-fixed\n");
    assert.deepEqual(mockLog(log).map((c) => c.phase), ["implement", "review", "implement", "review"]);
  } finally {
    cleanup(dir);
  }
});

test("run: circuit breaker trips after max cycles", () => {
  const { dir, cmd, log } = runRepo("never");
  try {
    const res = cli(dir, ["run", "--task", "Impossible", "--adapter", "custom", "--adapter-cmd", cmd, "--max-cycles", "2", "--json"]);
    assert.equal(res.code, 1, res.stdout + res.stderr);
    const report = JSON.parse(res.stdout);
    assert.equal(report.status, "circuit_breaker_tripped");
    assert.equal(report.cyclesUsed, 2);
    assert.equal(report.cycles.length, 2);
    assert.equal(mockLog(log).length, 2);
    assert.equal(readJson(dir, ".workflow/run-report.json").status, "circuit_breaker_tripped");
  } finally {
    cleanup(dir);
  }
});

test("run: high-risk change stops with exit 3 and needs_human_approval", () => {
  const { dir, cmd, log } = runRepo("high-risk", PASS);
  try {
    const res = cli(dir, ["run", "--task", "Add migration", "--adapter", "custom", "--adapter-cmd", cmd, "--json"]);
    assert.equal(res.code, 3, res.stdout + res.stderr);
    const report = JSON.parse(res.stdout);
    assert.equal(report.status, "needs_human_approval");
    assert.equal(report.cyclesUsed, 1);
    assert.deepEqual(mockLog(log).map((c) => c.phase), ["implement"]);

    writeFileSync(log, "");
    const acked = cli(dir, ["run", "--task", "Add migration", "--adapter", "custom", "--adapter-cmd", cmd, "--ack-high-risk", "--json"]);
    assert.equal(acked.code, 0, acked.stdout + acked.stderr);
  } finally {
    cleanup(dir);
  }
});

test("run: --worktree isolates changes on a branch sev/<slug>-<id>", () => {
  const { dir, cmd, log } = runRepo("happy");
  try {
    const res = cli(dir, ["run", "--task", "Add Result File!", "--adapter", "custom", "--adapter-cmd", cmd, "--worktree", "--json"]);
    assert.equal(res.code, 0, res.stdout + res.stderr);
    const report = JSON.parse(res.stdout);
    assert.equal(report.status, "passed");
    assert.match(report.branch, /^sev\/add-result-file-[0-9a-f]{6}$/);
    assert.match(report.worktree, /^\.workflow\/worktrees\//);
    const wt = path.join(dir, report.worktree);
    assert.ok(existsSync(path.join(wt, "result.txt")), "change lands in the worktree");
    assert.ok(!existsSync(path.join(dir, "result.txt")), "main checkout is untouched");
    assert.equal(git(wt, ["rev-parse", "--abbrev-ref", "HEAD"]), report.branch);
    assert.ok(mockLog(log).every((c) => realpathSync(c.cwd) === realpathSync(wt)));
    assert.ok(existsSync(path.join(dir, ".workflow/run-report.json")), "report copied to main checkout");
    assert.ok(existsSync(path.join(dir, ".workflow/last-receipt.json")), "receipt copied to main checkout");

    const status = git(dir, ["status", "--porcelain", "--untracked-files=all"]);
    assert.doesNotMatch(status, /worktrees/, "worktree dir is ignored");
    const v = cli(dir, ["verify", "--json"]);
    const changed = JSON.parse(v.stdout).changedFiles.map((f: any) => f.path);
    assert.ok(!changed.some((p: string) => p.startsWith(".workflow/")), `workflow artifacts leaked into diff: ${changed.join(",")}`);
    assert.ok(readdirSync(path.join(dir, ".workflow/worktrees")).length >= 1);
  } finally {
    cleanup(dir);
  }
});

test("run: dry-run prints the plan without invoking the adapter; bad input exits 4", () => {
  const { dir, cmd, log } = runRepo("happy");
  try {
    const res = cli(dir, ["run", "--task", "Plan only", "--adapter", "custom", "--adapter-cmd", cmd, "--worktree", "--dry-run"]);
    assert.equal(res.code, 0, res.stderr);
    assert.match(res.stdout, /dry run/);
    assert.match(res.stdout, /branch: sev\/plan-only-/);
    assert.equal(mockLog(log).length, 0);
    assert.ok(!existsSync(path.join(dir, ".workflow/worktrees")));

    assert.equal(cli(dir, ["run"]).code, 4);
    assert.equal(cli(dir, ["run", "--task", "x", "--adapter", "custom"]).code, 4);
    assert.equal(cli(dir, ["run", "--task", "x", "--adapter", "nope", "--dry-run"]).code, 4);
    const builtin = cli(dir, ["run", "--task", "x", "--adapter", "codex", "--dry-run"]);
    assert.equal(builtin.code, 0);
    assert.match(builtin.stdout, /codex exec/);
  } finally {
    cleanup(dir);
  }
});

test("schema lists every command", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "aw-schema-"));
  try {
    const s = JSON.parse(cli(dir, ["schema"]).stdout);
    for (const c of ["init", "record-red", "verify", "run", "pr-summary", "ci-check", "schema"]) assert.ok(s.commands[c], c);
  } finally {
    cleanup(dir);
  }
});

// ---------------------------------------------------------------- per-phase routing & review panel

function setRunner(dir: string, patch: Record<string, unknown>): void {
  const cfg = readJson(dir, "workflow.config.json");
  setConfig(dir, { runner: { ...cfg.runner, ...patch } });
}

test("run: per-phase routing via config gives implement and review different models", () => {
  const { dir, cmd, log } = runRepo("happy");
  try {
    setRunner(dir, {
      adapter: "custom",
      adapterCmd: cmd,
      implement: { model: "fast-impl" },
      review: { model: "strong-review" },
    });
    const res = cli(dir, ["run", "--task", "Route by config", "--json"]);
    assert.equal(res.code, 0, res.stdout + res.stderr);
    const report = JSON.parse(res.stdout);
    assert.equal(report.routing.implement.model, "fast-impl");
    assert.equal(report.routing.review.model, "strong-review");
    const calls = mockLog(log);
    assert.deepEqual(calls.map((c) => [c.phase, c.model]), [["implement", "fast-impl"], ["review", "strong-review"]]);
    assert.equal(calls[1].reviewer, "review");
    const md = readFileSync(path.join(dir, ".workflow/run-report.md"), "utf8");
    assert.match(md, /Review routing: custom \(model strong-review\)/);
  } finally {
    cleanup(dir);
  }
});

test("run: per-phase CLI flags override global --adapter and config, and dry-run shows routing", () => {
  const { dir, cmd, log } = runRepo("happy");
  try {
    const implCmd = `MOCK_ROLE=impl ${cmd}`;
    setRunner(dir, { review: { adapter: "custom", adapterCmd: cmd, model: "config-review" } });
    const flags = [
      "run", "--task", "Route by flags",
      "--adapter", "custom", "--adapter-cmd", cmd,
      "--implement-cmd", implCmd, "--implement-model", "cli-impl",
      "--review-model", "cli-review",
    ];
    const dry = cli(dir, [...flags, "--dry-run"]);
    assert.equal(dry.code, 0, dry.stderr);
    assert.match(dry.stdout, /implement: custom model=cli-impl -> MOCK_ROLE=impl/);
    assert.match(dry.stdout, /review: custom model=cli-review/);
    assert.equal(mockLog(log).length, 0);

    const res = cli(dir, [...flags, "--json"]);
    assert.equal(res.code, 0, res.stdout + res.stderr);
    const calls = mockLog(log);
    assert.deepEqual(calls.map((c) => [c.phase, c.model]), [["implement", "cli-impl"], ["review", "cli-review"]]);

    // Phase config beats global config: implement falls back to runner.adapter, review uses runner.review model.
    writeFileSync(log, "");
    const res2 = cli(dir, ["run", "--task", "Route fallback", "--adapter", "custom", "--adapter-cmd", cmd, "--json"]);
    assert.equal(res2.code, 0, res2.stdout + res2.stderr);
    assert.deepEqual(mockLog(log).map((c) => [c.phase, c.model]), [["implement", ""], ["review", "config-review"]]);
  } finally {
    cleanup(dir);
  }
});

test("run: built-in adapters receive --model through AW_MODEL", () => {
  const { dir } = runRepo("happy");
  try {
    const dry = cli(dir, ["run", "--task", "x", "--adapter", "claude", "--implement-model", "opus", "--review-adapter", "codex", "--review-model", "gpt", "--dry-run"]);
    assert.equal(dry.code, 0, dry.stderr);
    assert.match(dry.stdout, /implement: claude model=opus -> claude -p --output-format json --dangerously-skip-permissions --model "\$AW_MODEL" < "\$AW_PROMPT_FILE"/);
    assert.match(dry.stdout, /review: codex model=gpt -> codex exec --full-auto --model "\$AW_MODEL" - < "\$AW_PROMPT_FILE"/);
  } finally {
    cleanup(dir);
  }
});

test("run: reviewPanel merges rejections, feeds them back, and records every verdict", () => {
  const { dir, cmd, log } = runRepo("panel");
  try {
    setRunner(dir, {
      adapter: "custom",
      adapterCmd: cmd,
      reviewPanel: [
        { adapter: "custom", adapterCmd: cmd, model: "model-a", label: "reviewer-a" },
        { adapter: "custom", adapterCmd: cmd, model: "model-b", label: "reviewer-b" },
      ],
    });
    const res = cli(dir, ["run", "--task", "Panel review", "--json"]);
    assert.equal(res.code, 0, res.stdout + res.stderr);
    const report = JSON.parse(res.stdout);
    assert.equal(report.status, "passed");
    assert.equal(report.cyclesUsed, 2);

    const c1 = report.cycles[0].review;
    assert.equal(c1.mode, "panel");
    assert.equal(c1.verdict.approved, false);
    assert.deepEqual(c1.reviewers.map((r: any) => [r.label, r.model, r.approved]), [["reviewer-a", "model-a", true], ["reviewer-b", "model-b", false]]);
    assert.deepEqual(c1.verdict.criticalIssues, ["[reviewer-b] panel issue from b"]);

    const c2 = report.cycles[1].review;
    assert.equal(c2.mode, "panel");
    assert.ok(c2.reviewers.every((r: any) => r.approved));

    const calls = mockLog(log);
    assert.deepEqual(calls.map((c) => `${c.phase}:${c.reviewer}`), ["implement:", "review:reviewer-a", "review:reviewer-b", "implement:", "review:reviewer-a", "review:reviewer-b"]);
    assert.deepEqual(calls.filter((c) => c.phase === "review").map((c) => c.model), ["model-a", "model-b", "model-a", "model-b"]);

    const saved = readJson(dir, ".workflow/run-report.json");
    assert.equal(saved.cycles[0].review.reviewers.length, 2);
    const md = readFileSync(path.join(dir, ".workflow/run-report.md"), "utf8");
    assert.match(md, /reviewer-b: custom \(model model-b\) → rejected/);

    const pr = cli(dir, ["pr-summary"]);
    assert.equal(pr.code, 0, pr.stderr);
    assert.match(pr.stdout, /Review panel \(risk >= low\): reviewer-a: `custom` \(model `model-a`\), reviewer-b/);
    assert.match(pr.stdout, /Cycle 1 \(panel\): rejected/);
    assert.match(pr.stdout, /reviewer-b: `custom` \(model `model-b`\) → rejected — b rejects/);
    assert.match(pr.stdout, /panel issue from b/);
    assert.match(pr.stdout, /Cycle 2 \(panel\): approved/);

    // --review-adapter/--review-cmd override disables the panel.
    writeFileSync(log, "");
    const single = cli(dir, ["run", "--task", "Panel override", "--review-cmd", cmd, "--json"]);
    assert.equal(single.code, 0, single.stdout + single.stderr);
    assert.equal(JSON.parse(single.stdout).cycles[0].review.mode, "single");
  } finally {
    cleanup(dir);
  }
});

test("run: reviewPanelMinRisk medium keeps low-risk changes on a single reviewer", () => {
  const panel = (cmd: string) => [
    { adapter: "custom", adapterCmd: cmd, label: "reviewer-a" },
    { adapter: "custom", adapterCmd: cmd, label: "reviewer-b" },
  ];

  const low = runRepo("happy");
  try {
    setRunner(low.dir, { adapter: "custom", adapterCmd: low.cmd, reviewPanel: panel(low.cmd), reviewPanelMinRisk: "medium" });
    const res = cli(low.dir, ["run", "--task", "Low risk", "--json"]);
    assert.equal(res.code, 0, res.stdout + res.stderr);
    const report = JSON.parse(res.stdout);
    assert.equal(report.receipt.riskLevel, "low");
    assert.equal(report.cycles[0].review.mode, "single");
    assert.deepEqual(mockLog(low.log).map((c) => c.phase), ["implement", "review"]);
  } finally {
    cleanup(low.dir);
  }

  const med = runRepo("medium-risk");
  try {
    setRunner(med.dir, { adapter: "custom", adapterCmd: med.cmd, reviewPanel: panel(med.cmd), reviewPanelMinRisk: "medium" });
    const res = cli(med.dir, ["run", "--task", "Medium risk", "--json"]);
    assert.equal(res.code, 0, res.stdout + res.stderr);
    const report = JSON.parse(res.stdout);
    assert.equal(report.receipt.riskLevel, "medium");
    assert.equal(report.cycles[0].review.mode, "panel");
    assert.equal(report.cycles[0].review.reviewers.length, 2);
  } finally {
    cleanup(med.dir);
  }

  const high = runRepo("high-risk", PASS);
  try {
    setRunner(high.dir, { adapter: "custom", adapterCmd: high.cmd, reviewPanel: panel(high.cmd), reviewPanelMinRisk: "medium" });
    const res = cli(high.dir, ["run", "--task", "High risk", "--ack-high-risk", "--json"]);
    assert.equal(res.code, 0, res.stdout + res.stderr);
    const report = JSON.parse(res.stdout);
    assert.equal(report.receipt.riskLevel, "high");
    assert.equal(report.cycles[0].review.mode, "panel");
  } finally {
    cleanup(high.dir);
  }
});
