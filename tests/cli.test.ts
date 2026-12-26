import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(here, "..", "dist", "cli.js");

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

function cli(cwd: string, args: string[]): Run {
  const res = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8" });
  return { code: res.status ?? -1, stdout: res.stdout, stderr: res.stderr };
}

function git(cwd: string, args: string[]): void {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(res.status, 0, `git ${args.join(" ")}: ${res.stderr}`);
}

function write(cwd: string, rel: string, content: string): void {
  const abs = path.join(cwd, rel);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, content);
}

/** Fresh git repo with the workflow installed, a passing verify command, and an initial commit. */
function repo(verifyCommand = "node -e \"process.exit(0)\""): string {
  const dir = mkdtempSync(path.join(tmpdir(), "sev-"));
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  git(dir, ["config", "user.name", "Test"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  const initRun = cli(dir, ["init"]);
  assert.equal(initRun.code, 0, initRun.stderr);

  const cfg = JSON.parse(readFileSync(path.join(dir, "workflow.config.json"), "utf8"));
  cfg.verifyCommands = [verifyCommand];
  write(dir, "workflow.config.json", JSON.stringify(cfg, null, 2) + "\n");

  write(dir, "src/app.js", "export const add = (a, b) => a + b;\n");
  write(dir, "tests/app.test.js", "import { test } from 'node:test';\ntest('adds', () => {});\n");
  write(dir, ".gitignore", ".workflow/last-receipt.json\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "initial"]);
  return dir;
}

function receipt(dir: string): any {
  return JSON.parse(readFileSync(path.join(dir, ".workflow", "last-receipt.json"), "utf8"));
}

test("init scaffolds workflow files and thin adapters", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sev-init-"));
  try {
    const run = cli(dir, ["init"]);
    assert.equal(run.code, 0, run.stderr);
    for (const f of [
      "AGENTS.md",
      ".workflow/skills/implement/SKILL.md",
      ".workflow/skills/adversarial-review/SKILL.md",
      ".workflow/skills/risk-escalation/SKILL.md",
      "workflow.config.json",
      "CLAUDE.md",
      ".cursor/rules/severance.mdc",
    ]) {
      assert.ok(existsSync(path.join(dir, f)), `missing ${f}`);
    }
    assert.match(run.stdout, /codex, devin, opencode read AGENTS\.md natively/);

    const agents = readFileSync(path.join(dir, "AGENTS.md"), "utf8");
    assert.ok(agents.split("\n").length - 1 < 65, "AGENTS.md should stay under 65 lines");

    // Adapters point to AGENTS.md and do not duplicate its rules.
    for (const adapter of ["CLAUDE.md", ".cursor/rules/severance.mdc"]) {
      const text = readFileSync(path.join(dir, adapter), "utf8");
      assert.match(text, /AGENTS\.md/);
      assert.ok(text.split("\n").length <= 8, `${adapter} should be a thin pointer`);
      assert.doesNotMatch(text, /maxFixCycles|Trivial/);
    }

    const cfg = JSON.parse(readFileSync(path.join(dir, "workflow.config.json"), "utf8"));
    assert.equal(cfg.forbidTestDeletion, true);
    assert.equal(cfg.forbidTestWeakening, true);
    assert.equal(cfg.maxFixCycles, 3);
    assert.ok(Array.isArray(cfg.verifyCommands));
    assert.ok(Array.isArray(cfg.protectedPaths));
    assert.ok(Array.isArray(cfg.highRiskPatterns));

    // Existing files are preserved without --force.
    write(dir, "AGENTS.md", "custom\n");
    const again = cli(dir, ["init"]);
    assert.equal(again.code, 0);
    assert.equal(readFileSync(path.join(dir, "AGENTS.md"), "utf8"), "custom\n");
    const forced = cli(dir, ["init", "--force"]);
    assert.equal(forced.code, 0);
    assert.equal(readFileSync(path.join(dir, "AGENTS.md"), "utf8"), agents);

    // Target selection: only claude adapter.
    const dir2 = mkdtempSync(path.join(tmpdir(), "sev-init2-"));
    try {
      assert.equal(cli(dir2, ["init", "--targets", "claude,codex"]).code, 0);
      assert.ok(existsSync(path.join(dir2, "CLAUDE.md")));
      assert.ok(!existsSync(path.join(dir2, ".cursor")));
      assert.notEqual(cli(dir2, ["init", "--targets", "nope"]).code, 0);
    } finally {
      rmSync(dir2, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("verify passes on a clean change and writes a valid receipt", () => {
  const dir = repo();
  try {
    write(dir, "src/app.js", "export const add = (a, b) => a + b;\nexport const sub = (a, b) => a - b;\n");
    write(dir, "src/new.js", "export const x = 1;\n");
    const run = cli(dir, ["verify", "--json"]);
    assert.equal(run.code, 0, run.stdout + run.stderr);
    const printed = JSON.parse(run.stdout);
    assert.equal(printed.status, "passed");

    const r = receipt(dir);
    assert.equal(r.status, "passed");
    assert.equal(r.exitCode, 0);
    assert.equal(r.riskLevel, "low");
    assert.match(r.gitHead, /^[0-9a-f]{40}$/);
    assert.match(r.diffSha256, /^[0-9a-f]{64}$/);
    assert.ok(!Number.isNaN(Date.parse(r.timestamp)));
    const paths = r.changedFiles.map((f: any) => f.path);
    assert.ok(paths.includes("src/app.js"));
    assert.ok(paths.includes("src/new.js"));
    assert.equal(r.changedFiles.find((f: any) => f.path === "src/new.js").status, "untracked");
    assert.equal(r.guards.protectedPaths.ok, true);
    assert.equal(r.guards.testDeletion.ok, true);
    assert.equal(r.guards.testWeakening.ok, true);
    assert.equal(r.commands.length, 1);
    assert.equal(r.commands[0].exitCode, 0);
    assert.equal(typeof r.commands[0].durationMs, "number");

    // Receipt is stable across reruns when nothing changed, and is not itself a change.
    const second = cli(dir, ["verify"]);
    assert.equal(second.code, 0, second.stdout);
    assert.equal(receipt(dir).diffSha256, r.diffSha256);
    assert.ok(!receipt(dir).changedFiles.some((f: any) => f.path === ".workflow/last-receipt.json"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("verify exits 1 when a verify command fails", () => {
  const dir = repo("node -e \"console.error('boom'); process.exit(7)\"");
  try {
    write(dir, "src/app.js", "export const add = (a, b) => b + a;\n");
    const run = cli(dir, ["verify"]);
    assert.equal(run.code, 1, run.stdout + run.stderr);
    const r = receipt(dir);
    assert.equal(r.status, "command_failed");
    assert.equal(r.commands[0].exitCode, 7);
    assert.match(r.commands[0].stderr, /boom/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("verify blocks (exit 2) when a protected path is modified", () => {
  const dir = repo();
  try {
    write(dir, ".env", "SECRET=1\n");
    const run = cli(dir, ["verify"]);
    assert.equal(run.code, 2, run.stdout + run.stderr);
    const r = receipt(dir);
    assert.equal(r.status, "guard_violation");
    assert.equal(r.guards.protectedPaths.ok, false);
    assert.equal(r.guards.protectedPaths.violations[0].file, ".env");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("verify blocks (exit 2) when a test file is deleted", () => {
  const dir = repo();
  try {
    unlinkSync(path.join(dir, "tests/app.test.js"));
    const run = cli(dir, ["verify"]);
    assert.equal(run.code, 2, run.stdout + run.stderr);
    const r = receipt(dir);
    assert.equal(r.guards.testDeletion.ok, false);
    assert.equal(r.guards.testDeletion.violations[0].file, "tests/app.test.js");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("verify blocks (exit 2) when .skip is introduced in a test", () => {
  const dir = repo();
  try {
    write(dir, "tests/app.test.js", "import { test } from 'node:test';\ntest.skip('adds', () => {});\n");
    let run = cli(dir, ["verify"]);
    assert.equal(run.code, 2, run.stdout + run.stderr);
    assert.equal(receipt(dir).guards.testWeakening.ok, false);

    // Untracked test files are scanned too.
    git(dir, ["checkout", "--", "tests/app.test.js"]);
    write(dir, "tests/extra.test.js", "import { test } from 'node:test';\ntest.only('x', () => {});\n");
    run = cli(dir, ["verify"]);
    assert.equal(run.code, 2, run.stdout + run.stderr);
    assert.equal(receipt(dir).guards.testWeakening.violations[0].file, "tests/extra.test.js");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("verify returns exit 3 on a high-risk path and 0 with --ack-high-risk", () => {
  const dir = repo();
  try {
    write(dir, "migrations/001_init.sql", "CREATE TABLE t (id int);\n");
    let run = cli(dir, ["verify"]);
    assert.equal(run.code, 3, run.stdout + run.stderr);
    let r = receipt(dir);
    assert.equal(r.riskLevel, "high");
    assert.equal(r.status, "high_risk_unapproved");

    run = cli(dir, ["verify", "--ack-high-risk"]);
    assert.equal(run.code, 0, run.stdout + run.stderr);
    r = receipt(dir);
    assert.equal(r.status, "passed");
    assert.equal(r.highRiskAcknowledged, true);

    rmSync(path.join(dir, "migrations"), { recursive: true, force: true });
    write(dir, "src/auth/login.js", "export const login = () => true;\n");
    run = cli(dir, ["verify"]);
    assert.equal(run.code, 3, run.stdout + run.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("verify --base includes committed changes", () => {
  const dir = repo();
  try {
    const base = spawnSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).stdout.trim();
    unlinkSync(path.join(dir, "tests/app.test.js"));
    git(dir, ["commit", "-qam", "delete test"]);
    assert.equal(cli(dir, ["verify"]).code, 0, "committed deletion is invisible against HEAD");
    const run = cli(dir, ["verify", "--base", base]);
    assert.equal(run.code, 2, run.stdout + run.stderr);
    assert.equal(receipt(dir).guards.testDeletion.ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("schema outputs valid JSON with all commands and exit codes", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sev-schema-"));
  try {
    const run = cli(dir, ["schema"]);
    assert.equal(run.code, 0, run.stderr);
    const s = JSON.parse(run.stdout);
    for (const c of ["init", "verify", "schema"]) assert.ok(s.commands[c], `schema missing command ${c}`);
    for (const code of ["0", "1", "2", "3"]) assert.equal(typeof s.exitCodes[code], "string");
    for (const f of ["verifyCommands", "protectedPaths", "highRiskPatterns", "forbidTestDeletion", "forbidTestWeakening", "maxFixCycles"]) {
      assert.equal(typeof s.config.fields[f], "string");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
