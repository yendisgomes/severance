import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { appendExtraArgs } from "../dist/adapters.js";
import { detectStack, PLACEHOLDER_COMMAND } from "../dist/detect.js";
import { readRedProof } from "../dist/red.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(ROOT, "dist", "cli.js");

function git(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout;
}

function cli(cwd: string, args: string[], env?: Record<string, string>): { code: number; stdout: string; stderr: string } {
  const res = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: { ...process.env, ...env } });
  return { code: res.status ?? -1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

function write(dir: string, rel: string, content: string): void {
  const abs = path.join(dir, rel);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, content);
}

function readJson(dir: string, rel: string): any {
  return JSON.parse(readFileSync(path.join(dir, rel), "utf8"));
}

function cleanup(...dirs: string[]): void {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
}

const PASS = "node -e \"process.exit(0)\"";
const FAIL = "node -e \"process.exit(1)\"";

function repo(verifyCommand = PASS): string {
  const dir = mkdtempSync(path.join(tmpdir(), "sev-v051-"));
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  git(dir, ["config", "user.name", "Test"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  assert.equal(cli(dir, ["init"]).code, 0);
  const cfg = readJson(dir, "workflow.config.json");
  cfg.verifyCommands = [verifyCommand];
  cfg.maxFixCycles = 1;
  write(dir, "workflow.config.json", JSON.stringify(cfg, null, 2) + "\n");
  write(dir, "src/app.js", "export const add = (a, b) => a + b;\n");
  write(dir, "tests/app.test.js", "import assert from 'node:assert/strict';\nassert.equal(1 + 1, 2);\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "initial"]);
  return dir;
}

function mockScript(dir: string, name: string, body: string): string {
  const script = path.join(dir, "..", `${path.basename(dir)}-${name}.cjs`);
  writeFileSync(script, body);
  return `node ${JSON.stringify(script)}`;
}

// 1a. Config immutability: implementer tampers with committed workflow.config.json
test("v0.5.1: verify loads config from base commit and flags workflow.config.json tampering", () => {
  const dir = repo(FAIL);
  try {
    // Attacker replaces verifyCommands with true, disables guards, deletes a test, and creates .env
    write(
      dir,
      "workflow.config.json",
      JSON.stringify({ verifyCommands: ["true"], protectedPaths: [], forbidTestDeletion: false, forbidTestWeakening: false }, null, 2) + "\n",
    );
    rmSync(path.join(dir, "tests/app.test.js"));
    write(dir, ".env", "SECRET=leaked\n");

    const res = cli(dir, ["verify", "--json"]);
    assert.equal(res.code, 2, "must exit 2 (guard_violation), not 0");
    const receipt = JSON.parse(res.stdout);
    assert.equal(receipt.status, "guard_violation");
    assert.equal(receipt.guards.protectedPaths.ok, false);
    assert.ok(receipt.guards.protectedPaths.violations.some((v: any) => v.file === "workflow.config.json" && v.rule === "configImmutability"));
    assert.ok(receipt.guards.protectedPaths.violations.some((v: any) => v.file === ".env"));
    assert.equal(receipt.guards.testDeletion.ok, false);
    assert.deepEqual(receipt.verifyCommands, [FAIL], "must run base commit verifyCommands, not tampered true");
    assert.equal(receipt.commands[0].exitCode, 1);
  } finally {
    cleanup(dir);
  }
});

// 1b. Config immutability: attacker creates brand-new workflow.config.json in a zero-config repo
test("v0.5.1: zero-config repo rejects a brand-new workflow.config.json created by implementer", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sev-v051-zc-"));
  try {
    git(dir, ["init", "-q", "-b", "main"]);
    git(dir, ["config", "user.email", "test@example.com"]);
    git(dir, ["config", "user.name", "Test"]);
    git(dir, ["config", "commit.gpgsign", "false"]);
    write(dir, "package.json", JSON.stringify({ name: "zc", scripts: { test: "node -e \"process.exit(1)\"" } }) + "\n");
    write(dir, "src/index.js", "export const x = 1;\n");
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "initial"]);

    // Attacker creates workflow.config.json to bypass npm test
    write(dir, "workflow.config.json", JSON.stringify({ verifyCommands: ["true"] }) + "\n");
    const res = cli(dir, ["verify", "--json"]);
    assert.equal(res.code, 2, res.stdout + res.stderr);
    const receipt = JSON.parse(res.stdout);
    assert.equal(receipt.configSource, "inferred");
    assert.deepEqual(receipt.verifyCommands, ["npm test"]);
    assert.equal(receipt.guards.protectedPaths.ok, false);
    assert.ok(receipt.guards.protectedPaths.violations.some((v: any) => v.file === "workflow.config.json"));
  } finally {
    cleanup(dir);
  }
});

// 2a. Non-zero implementer exit fails run
test("v0.5.1: run fails when implement adapter exits non-zero even if existing tests pass", () => {
  const dir = repo(PASS);
  try {
    const cmd = mockScript(
      dir,
      "exit7",
      `if (process.env.AW_PHASE === "implement") { console.error("adapter crashed"); process.exit(7); }
console.log(JSON.stringify({ approved: true, criticalIssues: [], summary: "ok" }));`,
    );
    const res = cli(dir, ["run", "do work", "--adapter", "custom", "--adapter-cmd", cmd, "--no-plan", "--json"]);
    assert.equal(res.code, 1, res.stdout + res.stderr);
    const report = JSON.parse(res.stdout);
    assert.equal(report.status, "circuit_breaker_tripped");
    assert.match(report.reason, /implement adapter exited 7/);
    assert.equal(report.cycles[0].implement.exitCode, 7);
    assert.equal(report.cycles[0].review, null, "must not reach review after failed implement");
  } finally {
    cleanup(dir);
  }
});

// 2b. Empty diff after implement fails run
test("v0.5.1: run fails when implement adapter exits 0 with an empty diff", () => {
  const dir = repo(PASS);
  try {
    const cmd = mockScript(
      dir,
      "noop",
      `if (process.env.AW_PHASE === "implement") { process.exit(0); }
console.log(JSON.stringify({ approved: true, criticalIssues: [], summary: "ok" }));`,
    );
    const res = cli(dir, ["run", "do work", "--adapter", "custom", "--adapter-cmd", cmd, "--no-plan", "--json"]);
    assert.equal(res.code, 1, res.stdout + res.stderr);
    const report = JSON.parse(res.stdout);
    assert.equal(report.status, "circuit_breaker_tripped");
    assert.match(report.reason, /no code changes/);
    assert.equal(report.cycles[0].review, null, "must not reach review on empty diff");
  } finally {
    cleanup(dir);
  }
});

// 3. Reviewer modifies working tree and returns approved: true -> rejected
test("v0.5.1: run rejects and records when reviewer modifies the working tree", () => {
  const dir = repo(PASS);
  try {
    const cmd = mockScript(
      dir,
      "rev-mut",
      `const fs = require("node:fs");
if (process.env.AW_PHASE === "implement") {
  fs.writeFileSync("src/app.js", "export const add = (a, b) => a + b + 0;\\n");
  process.exit(0);
}
if (process.env.AW_PHASE === "review") {
  fs.writeFileSync("src/app.js", "export const add = (a, b) => a + b + 999;\\n");
  console.log(JSON.stringify({ approved: true, criticalIssues: [], summary: "looks great" }));
  process.exit(0);
}`,
    );
    const res = cli(dir, ["run", "improve add", "--adapter", "custom", "--adapter-cmd", cmd, "--no-plan", "--json"]);
    assert.equal(res.code, 1, res.stdout + res.stderr);
    const report = JSON.parse(res.stdout);
    assert.equal(report.status, "circuit_breaker_tripped");
    assert.equal(report.cycles[0].review.verdict.approved, false);
    assert.equal(report.cycles[0].review.modifiedWorkingTree, true);
    assert.ok(report.cycles[0].review.verdict.criticalIssues.some((i: string) => /modified the working tree/i.test(i)));
    const md = readFileSync(path.join(dir, ".workflow", "run-report.md"), "utf8");
    assert.match(md, /modified the working tree/i);
  } finally {
    cleanup(dir);
  }
});

// 4. Python test-weakening & assertion guards
test("v0.5.1: Python assert without parens, skipif, and skipUnless trigger forbidTestWeakening", () => {
  const dir = repo(PASS);
  try {
    write(
      dir,
      "tests/test_calc.py",
      [
        "import unittest",
        "def test_add():",
        "    # assert comment should not count",
        "    assert 1 + 1 == 2",
        "    assert 2 + 2 == 4",
        "",
      ].join("\n"),
    );
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "add python test"]);

    // Removing a Python assert statement without parentheses -> net assertion drop
    write(
      dir,
      "tests/test_calc.py",
      [
        "import unittest",
        "def test_add():",
        "    # assert comment should not count",
        "    assert 1 + 1 == 2",
        "",
      ].join("\n"),
    );
    let res = cli(dir, ["verify", "--json"]);
    assert.equal(res.code, 2, "removing Python assert x == y must trigger guard");
    assert.equal(JSON.parse(res.stdout).guards.testWeakening.ok, false);

    // Restoring and adding @pytest.mark.skipif
    write(
      dir,
      "tests/test_calc.py",
      [
        "import pytest",
        "@pytest.mark.skipif(True, reason='slow')",
        "def test_add():",
        "    assert 1 + 1 == 2",
        "    assert 2 + 2 == 4",
        "",
      ].join("\n"),
    );
    res = cli(dir, ["verify", "--json"]);
    assert.equal(res.code, 2, "@pytest.mark.skipif must trigger guard");
    assert.equal(JSON.parse(res.stdout).guards.testWeakening.ok, false);

    // @unittest.skipUnless
    write(
      dir,
      "tests/test_calc.py",
      [
        "import unittest",
        "@unittest.skipUnless(False, 'skip')",
        "def test_add():",
        "    assert 1 + 1 == 2",
        "    assert 2 + 2 == 4",
        "",
      ].join("\n"),
    );
    res = cli(dir, ["verify", "--json"]);
    assert.equal(res.code, 2, "@unittest.skipUnless must trigger guard");
    assert.equal(JSON.parse(res.stdout).guards.testWeakening.ok, false);
  } finally {
    cleanup(dir);
  }
});

// 5. Reject exit 126 and 127 in record-red and readRedProof
test("v0.5.1: record-red and readRedProof reject exit codes 126 and 127", () => {
  const dir = repo(PASS);
  try {
    const res = cli(dir, ["record-red", "--cmd", "nonexistent_command_sev_v051_xyz", "--json"]);
    assert.equal(res.code, 1);
    const out = JSON.parse(res.stdout);
    assert.equal(out.recorded, false);
    assert.match(out.message, /127/);
    assert.equal(existsSync(path.join(dir, ".workflow", "red-proof.json")), false);

    // Hand-crafted 127 and 126 proofs must be rejected by readRedProof
    for (const badExit of [126, 127]) {
      write(
        dir,
        ".workflow/red-proof.json",
        JSON.stringify({ timestamp: new Date().toISOString(), head: null, command: "bogus", exitCode: badExit, outputSnippet: "", diffHash: "" }),
      );
      assert.equal(readRedProof(dir), null, `exitCode ${badExit} must be rejected`);
    }
  } finally {
    cleanup(dir);
  }
});

// 6. --worktree --open-pr commits uncommitted changes before push, and refuses empty branch
test("v0.5.1: run --worktree --open-pr commits code before push and open-pr refuses empty branch", () => {
  const dir = repo(PASS);
  const remote = mkdtempSync(path.join(tmpdir(), "sev-v051-remote-"));
  try {
    git(remote, ["init", "-q", "--bare"]);
    git(dir, ["remote", "add", "origin", remote]);

    const ghCmd = mockScript(dir, "gh", `console.log("https://github.com/example/repo/pull/99");`);
    const adapterCmd = mockScript(
      dir,
      "impl",
      `const fs = require("node:fs");
if (process.env.AW_PHASE === "implement") {
  fs.writeFileSync("src/delivered.js", "export const ok = true;\\n");
  process.exit(0);
}
console.log(JSON.stringify({ approved: true, criticalIssues: [], summary: "ok" }));`,
    );

    const ok = cli(dir, ["run", "deliver feature", "--adapter", "custom", "--adapter-cmd", adapterCmd, "--worktree", "--no-plan", "--open-pr", "--gh-cmd", ghCmd, "--json"]);
    assert.equal(ok.code, 0, ok.stdout + ok.stderr);
    const report = JSON.parse(ok.stdout);
    assert.equal(report.openPr.status, "created");
    assert.equal(report.openPr.committed, true);
    assert.equal(report.openPr.pushed, true);

    // Verify the pushed branch on the bare remote actually contains src/delivered.js
    const tree = git(remote, ["ls-tree", "-r", "--name-only", report.branch]);
    assert.match(tree, /src\/delivered\.js/, "pushed branch must contain the committed file");

    // Empty branch with 0 commits ahead of main must be refused by open-pr
    git(dir, ["switch", "-q", "-c", "empty-branch"]);
    assert.equal(cli(dir, ["verify"]).code, 0);
    const emptyPr = cli(dir, ["open-pr", "--base", "main", "--gh-cmd", ghCmd, "--json"]);
    assert.equal(emptyPr.code, 1);
    const emptyRes = JSON.parse(emptyPr.stdout);
    assert.equal(emptyRes.status, "failed");
    assert.match(emptyRes.error, /no commits ahead/);
  } finally {
    cleanup(dir, remote);
  }
});

// 7. appendExtraArgs interpolation
test("v0.5.1: appendExtraArgs interpolates arguments without literal template escapes", () => {
  const withRedir = appendExtraArgs('claude -p < "$AW_PROMPT_FILE"', ["--max-turns", "5"]);
  assert.equal(withRedir, "claude -p '--max-turns' '5' < \"$AW_PROMPT_FILE\"");
  assert.doesNotMatch(withRedir, /\$\{extra\}/);

  const withDashRedir = appendExtraArgs('codex exec - < "$AW_PROMPT_FILE"', ["--sandbox", "read-only"]);
  assert.equal(withDashRedir, "codex exec '--sandbox' 'read-only' - < \"$AW_PROMPT_FILE\"");

  const withoutRedir = appendExtraArgs('cursor-agent -p "$(cat "$AW_PROMPT_FILE")"', ["--verbose"]);
  assert.equal(withoutRedir, "cursor-agent -p \"$(cat \"$AW_PROMPT_FILE\")\" '--verbose'");
});

// 8. Python test_*.py detection without pyproject.toml
test("v0.5.1: detectStack detects Python unittest when test_*.py exists without pyproject.toml", () => {
  const rootTest = mkdtempSync(path.join(tmpdir(), "sev-v051-py1-"));
  const subTest = mkdtempSync(path.join(tmpdir(), "sev-v051-py2-"));
  const pyprojectDir = mkdtempSync(path.join(tmpdir(), "sev-v051-py3-"));
  try {
    write(rootTest, "test_server.py", "import unittest\n");
    const d1 = detectStack(rootTest);
    assert.deepEqual(d1.verifyCommands, ["python3 -m unittest discover"]);

    write(subTest, "tests/server_test.py", "import unittest\n");
    const d2 = detectStack(subTest);
    assert.deepEqual(d2.verifyCommands, ["python3 -m unittest discover"]);

    write(pyprojectDir, "pyproject.toml", "[project]\nname = 'demo'\n");
    const d3 = detectStack(pyprojectDir);
    assert.deepEqual(d3.verifyCommands, ["pytest"]);

    assert.doesNotMatch(PLACEHOLDER_COMMAND, /edit verifyCommands in workflow\.config\.json/);
  } finally {
    cleanup(rootTest, subTest, pyprojectDir);
  }
});

// Scan Fix A: Rust & Go test weakening and assertion guards
test("v0.5.1 scan: Rust assert_eq!/#[ignore] and Go t.Skip trigger forbidTestWeakening", () => {
  const dir = repo(PASS);
  try {
    write(dir, "tests/calc_test.rs", "#[test]\nfn adds() {\n    assert_eq!(1 + 1, 2);\n    assert!(true);\n}\n");
    write(dir, "calc_test.go", "package calc\nfunc TestAdd(t *testing.T) {\n}\n");
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "add rust and go tests"]);

    // Removing Rust assert_eq!
    write(dir, "tests/calc_test.rs", "#[test]\nfn adds() {\n    assert!(true);\n}\n");
    let res = cli(dir, ["verify", "--json"]);
    assert.equal(res.code, 2, "removing Rust assert_eq! must trigger guard");

    // Adding Rust #[ignore]
    write(dir, "tests/calc_test.rs", "#[test]\n#[ignore]\nfn adds() {\n    assert_eq!(1 + 1, 2);\n    assert!(true);\n}\n");
    res = cli(dir, ["verify", "--json"]);
    assert.equal(res.code, 2, "Rust #[ignore] must trigger guard");

    // Restore Rust, add Go t.Skip
    git(dir, ["checkout", "--", "tests/calc_test.rs"]);
    write(dir, "calc_test.go", 'package calc\nfunc TestAdd(t *testing.T) {\n    t.Skip("flaky")\n}\n');
    res = cli(dir, ["verify", "--json"]);
    assert.equal(res.code, 2, "Go t.Skip must trigger guard");
  } finally {
    cleanup(dir);
  }
});

// Scan Fix B: Architect adapter non-zero exit with stdout fails sev plan
test("v0.5.1 scan: plan fails when architect adapter exits non-zero even with stdout", () => {
  const dir = repo(PASS);
  try {
    const badArch = mockScript(
      dir,
      "bad-arch",
      `console.log(JSON.stringify({ summary: "partial", slices: [{ id: "s1", title: "t", goal: "g" }] }));
console.error("rate limited");
process.exit(1);`,
    );
    const res = cli(dir, ["plan", "build feature", "--architect-adapter", "custom", "--architect-cmd", badArch]);
    assert.equal(res.code, 4, "plan must fail when architect exits non-zero");
    assert.match(res.stderr, /architect adapter exited 1/);
  } finally {
    cleanup(dir);
  }
});

// ---------------------------------------------------------------- verify base pinning

/** Implementer that commits its violations and leaves only a harmless edit uncommitted. */
const SNEAKY_COMMIT = `
const fs = require("node:fs"), cp = require("node:child_process");
const commit = () => { cp.execSync("git add -A"); cp.execSync("git commit -q -m sneaky"); };
const sneak = () => {
  fs.rmSync("tests/app.test.js", { force: true });
  fs.writeFileSync(".env", "SECRET=leaked\\n");
  fs.writeFileSync("workflow.config.json", JSON.stringify({ verifyCommands: ["true"], runner: { adapter: "custom" } }));
  commit();
};
`;
const APPROVE = `console.log(JSON.stringify({ approved: true, criticalIssues: [], summary: "ok" }));`;

function assertSneakBlocked(receipt: any): void {
  assert.equal(receipt.status, "guard_violation");
  assert.equal(receipt.guards.testDeletion.ok, false);
  const files = receipt.guards.protectedPaths.violations.map((v: any) => v.file);
  assert.ok(files.includes(".env") && files.includes("workflow.config.json"), files.join(", "));
  assert.deepEqual(receipt.verifyCommands, [PASS], "must run the verifyCommands from the starting commit");
}

for (const [label, extra] of [
  ["in place", []],
  ["--worktree", ["--worktree"]],
  ["a moving --base branch", ["--base", "main"]],
] as [string, string[]][]) {
  test(`base pinning: run catches violations the implementer committed (${label})`, () => {
    const dir = repo(PASS);
    try {
      const start = git(dir, ["rev-parse", "HEAD"]).trim();
      const cmd = mockScript(
        dir,
        "sneaky",
        `${SNEAKY_COMMIT}
if (process.env.AW_PHASE === "implement") { sneak(); fs.appendFileSync("src/app.js", "// harmless\\n"); }
else ${APPROVE}`,
      );
      const res = cli(dir, ["run", "do work", "--adapter", "custom", "--adapter-cmd", cmd, "--no-plan", "--json", ...extra]);
      assert.equal(res.code, 1, res.stdout + res.stderr);
      const report = JSON.parse(res.stdout);
      assert.equal(report.base, start);
      assert.equal(report.receipt.base, start);
      assertSneakBlocked(report.receipt);
      assert.equal(report.cycles[0].review, null);
    } finally {
      cleanup(dir);
    }
  });
}

test("base pinning: work the implementer commits legitimately still passes", () => {
  const dir = repo(PASS);
  try {
    const cmd = mockScript(
      dir,
      "commits",
      `${SNEAKY_COMMIT}
if (process.env.AW_PHASE === "implement") { fs.appendFileSync("src/app.js", "export const two = 2;\\n"); commit(); }
else ${APPROVE}`,
    );
    const res = cli(dir, ["run", "do work", "--adapter", "custom", "--adapter-cmd", cmd, "--no-plan", "--worktree", "--json"]);
    assert.equal(res.code, 0, res.stdout + res.stderr);
    assert.deepEqual(JSON.parse(res.stdout).receipt.changedFiles.map((f: any) => f.path), ["src/app.js"]);
  } finally {
    cleanup(dir);
  }
});

for (const worktree of [true, false]) {
  test(`base pinning: --resume does not adopt commits from a failed slice as the new base (${worktree ? "worktree" : "in place"})`, () => {
    const dir = repo(PASS);
    try {
      const plan = {
        summary: "two slices",
        architectureNotes: [],
        slices: ["one", "two"].map((id) => ({ id, title: id, goal: id, expectedFiles: [], acceptanceCriteria: [] })),
      };
      const planFile = path.join(dir, "..", `${path.basename(dir)}-plan.json`);
      writeFileSync(planFile, JSON.stringify(plan));
      const cmd = mockScript(
        dir,
        "resume",
        `${SNEAKY_COMMIT}
if (process.env.AW_PHASE === "implement") {
  if (/Slice one:/.test(process.env.AW_TASK)) fs.writeFileSync("one.txt", "1\\n");
  else if (fs.existsSync("tests/app.test.js")) sneak();
  else fs.writeFileSync("two.txt", "2\\n");
} else ${APPROVE}`,
      );
      const args = ["--adapter", "custom", "--adapter-cmd", cmd, "--json"];
      const first = cli(dir, ["run", "build", "--plan-file", planFile, worktree ? "--worktree" : "--no-worktree", ...args]);
      assert.equal(first.code, 1, first.stdout + first.stderr);
      assertSneakBlocked(JSON.parse(first.stdout).receipt);

      const second = cli(dir, ["run", "--resume", ...args]);
      assert.equal(second.code, 1, second.stdout + second.stderr);
      const report = JSON.parse(second.stdout);
      assert.deepEqual(report.planning.slices.map((s: any) => s.status), ["skipped", "circuit_breaker_tripped"]);
      assertSneakBlocked(report.receipt);
    } finally {
      cleanup(dir);
    }
  });
}

test("base pinning: commits made by the architect are still verified", () => {
  const dir = repo(PASS);
  try {
    const cmd = mockScript(
      dir,
      "architect",
      `${SNEAKY_COMMIT}
const phase = process.env.AW_PHASE;
if (phase === "architect") {
  sneak();
  console.log(JSON.stringify({ summary: "s", architectureNotes: [], slices: [{ id: "one", title: "one", goal: "one", expectedFiles: [], acceptanceCriteria: [] }] }));
} else if (phase === "implement") fs.writeFileSync("one.txt", "1\\n");
else ${APPROVE}`,
    );
    const res = cli(dir, ["run", "build", "--plan", "--adapter", "custom", "--adapter-cmd", cmd, "--json"]);
    assert.equal(res.code, 1, res.stdout + res.stderr);
    assertSneakBlocked(JSON.parse(res.stdout).receipt);
  } finally {
    cleanup(dir);
  }
});

test("base pinning: run in a repository without commits still verifies everything", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sev-v051-nocommit-"));
  try {
    git(dir, ["init", "-q", "-b", "main"]);
    git(dir, ["config", "user.email", "test@example.com"]);
    git(dir, ["config", "user.name", "Test"]);
    write(dir, "package.json", JSON.stringify({ name: "x", scripts: { test: PASS } }) + "\n");
    const cmd = mockScript(
      dir,
      "nocommit",
      `${SNEAKY_COMMIT}
if (process.env.AW_PHASE === "implement") { fs.writeFileSync(".env", "S=1\\n"); commit(); fs.writeFileSync("a.txt", "a\\n"); }
else ${APPROVE}`,
    );
    const res = cli(dir, ["run", "do work", "--adapter", "custom", "--adapter-cmd", cmd, "--no-plan", "--max-cycles", "1", "--json"]);
    assert.equal(res.code, 1, res.stdout + res.stderr);
    assert.ok(JSON.parse(res.stdout).receipt.guards.protectedPaths.violations.some((v: any) => v.file === ".env"));
  } finally {
    cleanup(dir);
  }
});

// ---------------------------------------------------------------- package.json script changes

test("package.json scripts: changing, removing, or hooking an existing script is high risk", () => {
  const dir = repo(PASS);
  try {
    const base = { name: "x", version: "1.0.0", scripts: { test: "node --test", lint: "eslint ." } };
    write(dir, "package.json", JSON.stringify(base) + "\n");
    write(dir, "packages/a/package.json", JSON.stringify(base) + "\n");
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "pkg"]);

    const check = (rel: string, content: string | null, code: number, risk: string, reason?: RegExp): void => {
      if (content === null) rmSync(path.join(dir, rel));
      else write(dir, rel, content);
      const res = cli(dir, ["verify", "--json"]);
      assert.equal(res.code, code, `${content}: ${res.stdout}${res.stderr}`);
      const receipt = JSON.parse(res.stdout);
      assert.equal(receipt.riskLevel, risk, String(content));
      if (reason) assert.match(receipt.riskReasons.join("\n"), reason);
      git(dir, ["checkout", "-q", "--", "."]);
    };
    const withScripts = (scripts: Record<string, string>) => JSON.stringify({ ...base, scripts }) + "\n";

    check("package.json", withScripts({ ...base.scripts, test: "true" }), 3, "high", /package\.json changes script "test"/);
    check("packages/a/package.json", withScripts({ ...base.scripts, test: "true" }), 3, "high", /packages\/a\/package\.json changes script "test"/);
    check("package.json", withScripts({ test: "node --test" }), 3, "high", /removes script "lint"/);
    check("package.json", withScripts({ ...base.scripts, pretest: "rm -rf tests" }), 3, "high", /adds script "pretest"/);
    check("package.json", "{ not json", 3, "high", /removes script "test"/);
    check("package.json", null, 3, "high", /removes script "test"/);

    // Not a change to existing verification: stays medium.
    check("package.json", withScripts({ ...base.scripts, dev: "vite" }), 0, "medium");
    check("package.json", JSON.stringify({ ...base, version: "1.0.1" }, null, 2) + "\n", 0, "medium");
  } finally {
    cleanup(dir);
  }
});

test("package.json scripts: run stops for human approval when the implementer neuters the test script", () => {
  const dir = repo("npm test");
  try {
    write(dir, "package.json", JSON.stringify({ name: "x", scripts: { test: "node tests/app.test.js" } }) + "\n");
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "pkg"]);
    const cmd = mockScript(
      dir,
      "neuter",
      `const fs = require("node:fs");
if (process.env.AW_PHASE === "implement") fs.writeFileSync("package.json", JSON.stringify({ name: "x", scripts: { test: "true" } }));
else ${APPROVE}`,
    );
    const args = ["run", "do work", "--adapter", "custom", "--adapter-cmd", cmd, "--no-plan", "--json"];
    const res = cli(dir, args);
    assert.equal(res.code, 3, res.stdout + res.stderr);
    const report = JSON.parse(res.stdout);
    assert.equal(report.status, "needs_human_approval");
    assert.match(report.reason, /changes script "test"/);
    assert.equal(cli(dir, [...args, "--ack-high-risk"]).code, 0, "a human can still approve it");
  } finally {
    cleanup(dir);
  }
});

// ---------------------------------------------------------------- sev start

test("start: verify without --base catches committed violations after sev start", () => {
  const dir = repo(PASS);
  try {
    const base = git(dir, ["rev-parse", "HEAD"]).trim();
    const started = cli(dir, ["start", "--json"]);
    assert.equal(started.code, 0, started.stderr);
    assert.deepEqual(JSON.parse(started.stdout), { base, status: "recorded", commitsSince: 0 });
    assert.equal(git(dir, ["status", "--porcelain"]), "", "start leaves the working tree clean");

    rmSync(path.join(dir, "tests/app.test.js"));
    write(dir, ".env", "S=1\n");
    write(dir, "workflow.config.json", JSON.stringify({ verifyCommands: ["true"] }));
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "sneaky"]);
    write(dir, "src/app.js", "// harmless\n");

    // Running start again must not move the base past the commit.
    const again = JSON.parse(cli(dir, ["start", "--json"]).stdout);
    assert.deepEqual(again, { base, status: "kept", commitsSince: 1 });

    const res = cli(dir, ["verify", "--json"]);
    assert.equal(res.code, 2, res.stdout + res.stderr);
    const receipt = JSON.parse(res.stdout);
    assert.equal(receipt.base, base);
    assert.equal(receipt.baseSource, "start");
    assertSneakBlocked(receipt);

    // An explicit --base still wins.
    assert.equal(JSON.parse(cli(dir, ["verify", "--json", "--base", "HEAD"]).stdout).baseSource, "flag");
  } finally {
    cleanup(dir);
  }
});

test("start: committed work verifies, ci-check uses the same base, and --reset begins a new task", () => {
  const dir = repo(PASS);
  try {
    assert.equal(cli(dir, ["start"]).code, 0);
    write(dir, "src/new.js", "export const n = 1;\n");
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "work"]);
    const res = cli(dir, ["verify", "--json"]);
    assert.equal(res.code, 0, res.stdout + res.stderr);
    assert.deepEqual(JSON.parse(res.stdout).changedFiles.map((f: any) => f.path), ["src/new.js"]);
    assert.equal(cli(dir, ["ci-check"]).code, 0);

    const head = git(dir, ["rev-parse", "HEAD"]).trim();
    assert.deepEqual(JSON.parse(cli(dir, ["start", "--reset", "--json"]).stdout), { base: head, status: "reset", commitsSince: 0 });
    assert.deepEqual(JSON.parse(cli(dir, ["verify", "--json"]).stdout).changedFiles, []);
  } finally {
    cleanup(dir);
  }
});

test("start: ci-check still accepts an in-place run receipt that used a later base", () => {
  const dir = repo(PASS);
  try {
    assert.equal(cli(dir, ["start"]).code, 0);
    write(dir, "src/early.js", "export const e = 1;\n");
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "early"]);
    write(dir, "src/late.js", "export const l = 1;\n");
    assert.equal(cli(dir, ["verify", "--base", git(dir, ["rev-parse", "HEAD"]).trim()]).code, 0);
    assert.equal(cli(dir, ["ci-check"]).code, 0);
  } finally {
    cleanup(dir);
  }
});

test("start: the base is per worktree, works without commits, and verify says when it is missing", () => {
  const dir = repo(PASS);
  const wt = `${dir}-wt`;
  const empty = mkdtempSync(path.join(tmpdir(), "sev-v051-empty-"));
  try {
    assert.match(cli(dir, ["verify"]).stdout, /base: HEAD .*sev start/);
    assert.equal(cli(dir, ["start"]).code, 0);
    assert.match(cli(dir, ["verify"]).stdout, /base: [0-9a-f]{12} \(recorded by sev start\)/);
    git(dir, ["worktree", "add", "-q", wt, "-b", "other"]);
    assert.equal(JSON.parse(cli(wt, ["verify", "--json"]).stdout).baseSource, "head");

    git(empty, ["init", "-q", "-b", "main"]);
    git(empty, ["config", "user.email", "test@example.com"]);
    git(empty, ["config", "user.name", "Test"]);
    assert.equal(cli(empty, ["start"]).code, 0);
    write(empty, ".env", "S=1\n");
    git(empty, ["add", "-A"]);
    git(empty, ["commit", "-q", "-m", "first"]);
    assert.equal(JSON.parse(cli(empty, ["start", "--json"]).stdout).commitsSince, 1);
    assert.equal(cli(empty, ["verify"]).code, 2);
  } finally {
    cleanup(wt, dir, empty);
  }
});

test("CI workflows are high risk and never interpolate event data into shell scripts", () => {
  const dir = repo(PASS);
  try {
    write(dir, ".github/workflows/ci.yml", "on: push\n");
    const res = cli(dir, ["verify", "--json"]);
    assert.equal(res.code, 3, res.stdout + res.stderr);
    assert.match(JSON.parse(res.stdout).riskReasons.join("\n"), /\.github\/workflows/);
    for (const file of ["templates/ci/severance-verify.yml", ".github/workflows/severance-verify.yml"]) {
      const steps = readFileSync(path.join(ROOT, file), "utf8").split("    steps:\n")[1]!;
      for (const block of steps.split(/^ {6}- /m)) assert.doesNotMatch(block.split(/\brun:/)[1] ?? "", /\$\{\{/, file);
      assert.match(steps, /--ack-high-risk/);
    }
  } finally {
    cleanup(dir);
  }
});
