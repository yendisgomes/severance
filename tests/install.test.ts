import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(here, "..", "dist", "cli.js");
const TEMPLATES = path.resolve(here, "..", "templates");

interface Run { code: number; stdout: string; stderr: string }

function cli(cwd: string, args: string[]): Run {
  const res = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8" });
  return { code: res.status ?? -1, stdout: res.stdout, stderr: res.stderr };
}

function git(cwd: string, args: string[]): void {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(res.status, 0, "git " + args.join(" ") + ": " + res.stderr);
}

function write(cwd: string, rel: string, content: string): void {
  const abs = path.join(cwd, rel);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, content);
}

function tmp(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

const GLOBAL_FILES = [
  ".claude/skills/severance/SKILL.md",
  ".claude/commands/sev-run.md",
  ".claude/commands/sev-plan.md",
  ".claude/commands/sev-verify.md",
  ".claude/commands/sev-pr.md",
  ".cursor/skills/severance/SKILL.md",
  ".cursor/commands/sev-run.md",
  ".cursor/commands/sev-plan.md",
  ".cursor/commands/sev-verify.md",
  ".cursor/commands/sev-pr.md",
  ".agents/skills/severance/SKILL.md",
];

const LOCAL_SKILLS = [
  ".claude/skills/severance/SKILL.md",
  ".cursor/skills/severance/SKILL.md",
  ".agents/skills/severance/SKILL.md",
];

test("root orchestrator skill uses Agent Skills frontmatter and stays concise", () => {
  const text = readFileSync(path.join(TEMPLATES, "skills/severance/SKILL.md"), "utf8");
  assert.match(text, /^---\nname: severance\ndescription: .+\n---\n/);
  const lines = text.trimEnd().split("\n").length;
  assert.ok(lines >= 70 && lines <= 95, "skill has " + lines + " lines");
  for (const needle of ["sev verify", "--base", "--preview-url", "--screenshot", "--ack-high-risk", "record-red", "sev plan", "--worktree", "--plan", "--resume", "pr-summary", "security", "data", "architecture", "CLAUDE.md", "AGENTS.md"]) {
    assert.ok(text.includes(needle), "skill mentions " + needle);
  }
});

test("install --global installs skills and commands; --status reports; --uninstall removes only our files", () => {
  const home = tmp("aw-home-");
  const cwd = tmp("aw-cwd-");
  try {
    write(home, ".claude/skills/other-skill/SKILL.md", "user skill\n");
    write(home, ".claude/commands/my-command.md", "user command\n");
    write(home, ".cursor/commands/notes.md", "cursor notes\n");
    write(home, ".agents/skills/team/SKILL.md", "team skill\n");

    const before = cli(cwd, ["install", "--global", "--status", "--home", home, "--json"]);
    assert.equal(before.code, 0, before.stderr);
    const beforeJson = JSON.parse(before.stdout);
    assert.equal(beforeJson.mode, "global");
    assert.equal(beforeJson.files.length, GLOBAL_FILES.length);
    assert.ok(beforeJson.files.every((f: any) => f.state === "missing"));

    const run = cli(cwd, ["install", "--global", "--home", home]);
    assert.equal(run.code, 0, run.stderr);
    for (const f of GLOBAL_FILES) assert.ok(existsSync(path.join(home, f)), "missing " + f);
    const skill = readFileSync(path.join(home, ".claude/skills/severance/SKILL.md"), "utf8");
    assert.equal(skill, readFileSync(path.join(TEMPLATES, "skills/severance/SKILL.md"), "utf8"));
    assert.equal(readFileSync(path.join(home, ".agents/skills/severance/SKILL.md"), "utf8"), skill);
    assert.equal(
      readFileSync(path.join(home, ".cursor/commands/sev-verify.md"), "utf8"),
      readFileSync(path.join(TEMPLATES, "commands/cursor/sev-verify.md"), "utf8"),
    );
    assert.deepEqual(existsSync(path.join(cwd, ".claude")), false, "global install must not touch the cwd");

    const status = JSON.parse(cli(cwd, ["install", "--global", "--status", "--home", home, "--json"]).stdout);
    assert.deepEqual(status.files.map((f: any) => f.path).sort(), [...GLOBAL_FILES].sort());
    assert.ok(status.files.every((f: any) => f.state === "installed"));

    // Idempotent reinstall.
    const again = JSON.parse(cli(cwd, ["install", "--global", "--home", home, "--json"]).stdout);
    assert.ok(again.files.every((f: any) => f.state === "unchanged"));

    // A user edits one installed command; uninstall must keep it.
    write(home, ".claude/commands/sev-run.md", "customized by user\n");
    const noForce = JSON.parse(cli(cwd, ["install", "--global", "--home", home, "--json"]).stdout);
    assert.equal(noForce.files.find((f: any) => f.path === ".claude/commands/sev-run.md").state, "kept");
    assert.equal(readFileSync(path.join(home, ".claude/commands/sev-run.md"), "utf8"), "customized by user\n");
    const st2 = JSON.parse(cli(cwd, ["install", "--global", "--status", "--home", home, "--json"]).stdout);
    assert.equal(st2.files.find((f: any) => f.path === ".claude/commands/sev-run.md").state, "modified");

    const un = cli(cwd, ["install", "--global", "--uninstall", "--home", home, "--json"]);
    assert.equal(un.code, 0, un.stderr);
    const unJson = JSON.parse(un.stdout);
    assert.equal(unJson.files.find((f: any) => f.path === ".claude/commands/sev-run.md").state, "kept");
    for (const f of GLOBAL_FILES) {
      if (f === ".claude/commands/sev-run.md") assert.ok(existsSync(path.join(home, f)), "customized file kept");
      else assert.equal(existsSync(path.join(home, f)), false, "should be removed: " + f);
    }
    for (const f of [".claude/skills/other-skill/SKILL.md", ".claude/commands/my-command.md", ".cursor/commands/notes.md", ".agents/skills/team/SKILL.md"]) {
      assert.ok(existsSync(path.join(home, f)), "unrelated file preserved: " + f);
    }
    assert.equal(existsSync(path.join(home, ".claude/skills/severance")), false, "empty skill dir removed");
    assert.equal(existsSync(path.join(home, ".cursor/skills")), false, "empty cursor skills dir removed");
    assert.ok(existsSync(path.join(home, ".cursor/commands/notes.md")), "user cursor command preserved");
    const manifest = JSON.parse(readFileSync(path.join(home, ".severance/install-manifest.json"), "utf8"));
    assert.deepEqual(Object.keys(manifest.files), [".claude/commands/sev-run.md"], "manifest keeps only the kept file");

    const forced = JSON.parse(cli(cwd, ["install", "--global", "--home", home, "--force", "--json"]).stdout);
    assert.equal(forced.files.find((f: any) => f.path === ".claude/commands/sev-run.md").state, "overwritten");
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("install --global --targets claude installs only Claude targets", () => {
  const home = tmp("aw-home-claude-");
  try {
    const run = cli(home, ["install", "--global", "--targets", "claude", "--home", home, "--json"]);
    assert.equal(run.code, 0, run.stderr);
    const json = JSON.parse(run.stdout);
    assert.deepEqual(json.targets, ["claude"]);
    assert.ok(json.files.every((f: any) => f.target === "claude"));
    for (const f of GLOBAL_FILES.filter((f) => f.startsWith(".claude/"))) assert.ok(existsSync(path.join(home, f)), f);
    assert.equal(existsSync(path.join(home, ".cursor")), false);
    assert.equal(existsSync(path.join(home, ".agents")), false);

    const status = JSON.parse(cli(home, ["install", "--global", "--status", "--home", home, "--json"]).stdout);
    assert.equal(status.files.filter((f: any) => f.state === "installed").length, 5);
    assert.equal(status.files.filter((f: any) => f.state === "missing").length, 6);

    const bad = cli(home, ["install", "--global", "--targets", "devin", "--home", home]);
    assert.equal(bad.code, 4);
    assert.match(bad.stderr, /unknown install target/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("project-local install adds isolated skills and never modifies custom CLAUDE.md or AGENTS.md", () => {
  const dir = tmp("aw-local-");
  try {
    git(dir, ["init", "-q"]);
    write(dir, "CLAUDE.md", "# Team Claude rules\n");
    write(dir, "AGENTS.md", "# Team agent rules\n");
    const run = cli(dir, ["install"]);
    assert.equal(run.code, 0, run.stderr);
    for (const f of LOCAL_SKILLS) assert.ok(existsSync(path.join(dir, f)), f);
    assert.equal(readFileSync(path.join(dir, "CLAUDE.md"), "utf8"), "# Team Claude rules\n");
    assert.equal(readFileSync(path.join(dir, "AGENTS.md"), "utf8"), "# Team agent rules\n");
    assert.equal(existsSync(path.join(dir, "workflow.config.json")), false);
    assert.equal(existsSync(path.join(dir, ".claude/commands")), false, "local install only adds the skill");

    const only = tmp("aw-local-codex-");
    try {
      assert.equal(cli(only, ["install", "--targets", "codex"]).code, 0);
      assert.ok(existsSync(path.join(only, ".agents/skills/severance/SKILL.md")));
      assert.equal(existsSync(path.join(only, ".claude")), false);
      assert.equal(existsSync(path.join(only, "AGENTS.md")), false);
    } finally {
      rmSync(only, { recursive: true, force: true });
    }

    const statusLocal = cli(dir, ["install", "--status"]);
    assert.equal(statusLocal.code, 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("init --isolated scaffolds config and skills without AGENTS.md or CLAUDE.md; default init still writes them", () => {
  const dir = tmp("aw-isolated-");
  const plain = tmp("aw-plain-");
  try {
    const run = cli(dir, ["init", "--isolated"]);
    assert.equal(run.code, 0, run.stderr);
    assert.equal(existsSync(path.join(dir, "AGENTS.md")), false);
    assert.equal(existsSync(path.join(dir, "CLAUDE.md")), false);
    assert.ok(existsSync(path.join(dir, "workflow.config.json")));
    assert.ok(existsSync(path.join(dir, ".workflow/skills/implement/SKILL.md")));
    assert.ok(existsSync(path.join(dir, ".claude/commands/sev-run.md")));

    const alias = tmp("aw-isolated-alias-");
    try {
      assert.equal(cli(alias, ["init", "--no-root-docs"]).code, 0);
      assert.equal(existsSync(path.join(alias, "AGENTS.md")), false);
      assert.equal(existsSync(path.join(alias, "CLAUDE.md")), false);
    } finally {
      rmSync(alias, { recursive: true, force: true });
    }

    // Existing root docs are untouched by isolated init, even with --force.
    write(dir, "AGENTS.md", "mine\n");
    write(dir, "CLAUDE.md", "mine too\n");
    assert.equal(cli(dir, ["init", "--isolated", "--force"]).code, 0);
    assert.equal(readFileSync(path.join(dir, "AGENTS.md"), "utf8"), "mine\n");
    assert.equal(readFileSync(path.join(dir, "CLAUDE.md"), "utf8"), "mine too\n");

    assert.equal(cli(plain, ["init"]).code, 0);
    assert.ok(existsSync(path.join(plain, "AGENTS.md")));
    assert.ok(existsSync(path.join(plain, "CLAUDE.md")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(plain, { recursive: true, force: true });
  }
});

test("zero-config verify works without workflow.config.json, detects npm test, and enforces guards", () => {
  const dir = tmp("aw-zero-");
  try {
    git(dir, ["init", "-q"]);
    git(dir, ["config", "user.email", "test@example.com"]);
    git(dir, ["config", "user.name", "Test"]);
    git(dir, ["config", "commit.gpgsign", "false"]);
    write(dir, "package.json", JSON.stringify({ name: "zero", version: "1.0.0", type: "module", scripts: { test: "node check.mjs" } }, null, 2) + "\n");
    // Plain node script: a nested "node --test" inside this test runner would skip running files.
    write(dir, "check.mjs", "import assert from 'node:assert/strict';\nimport { add } from './src/math.js';\nassert.equal(add(1, 2), 3);\n");
    write(dir, "src/math.js", "export const add = (a, b) => a + b;\n");
    write(
      dir,
      "test/math.test.js",
      "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/math.js';\ntest('adds', () => { assert.equal(add(1, 2), 3); });\n",
    );
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "initial"]);
    assert.equal(existsSync(path.join(dir, "workflow.config.json")), false);

    // Valid change passes.
    write(dir, "src/math.js", "export const add = (a, b) => a + b;\nexport const sub = (a, b) => a - b;\n");
    write(
      dir,
      "test/math.test.js",
      "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add, sub } from '../src/math.js';\ntest('adds', () => { assert.equal(add(1, 2), 3); });\ntest('subs', () => { assert.equal(sub(3, 2), 1); });\n",
    );
    const ok = cli(dir, ["verify"]);
    assert.equal(ok.code, 0, ok.stdout + ok.stderr);
    assert.match(ok.stdout, /config: inferred/);
    assert.match(ok.stdout, /npm test/);
    const receipt = JSON.parse(readFileSync(path.join(dir, ".workflow/last-receipt.json"), "utf8"));
    assert.equal(receipt.configSource, "inferred");
    assert.deepEqual(receipt.verifyCommands, ["npm test"]);
    assert.equal(receipt.commands[0].command, "npm test");
    assert.equal(receipt.commands[0].exitCode, 0);
    assert.equal(receipt.status, "passed");

    const summary = cli(dir, ["pr-summary"]);
    assert.equal(summary.code, 0, summary.stderr);
    const ci = cli(dir, ["ci-check"]);
    assert.equal(ci.code, 0, ci.stdout + ci.stderr);

    // Guard: .skip is blocked.
    write(
      dir,
      "test/math.test.js",
      "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add, sub } from '../src/math.js';\ntest.skip('adds', () => { assert.equal(add(1, 2), 3); });\ntest('subs', () => { assert.equal(sub(3, 2), 1); });\n",
    );
    const skip = cli(dir, ["verify", "--json"]);
    assert.equal(skip.code, 2, skip.stdout + skip.stderr);
    const skipReceipt = JSON.parse(skip.stdout);
    assert.equal(skipReceipt.status, "guard_violation");
    assert.equal(skipReceipt.guards.testWeakening.ok, false);
    assert.equal(skipReceipt.configSource, "inferred");

    // Guard: protected path is blocked.
    git(dir, ["checkout", "-q", "--", "test/math.test.js"]);
    write(dir, ".env", "SECRET=1\n");
    const env = cli(dir, ["verify"]);
    assert.equal(env.code, 2, env.stdout + env.stderr);
    rmSync(path.join(dir, ".env"));

    // Failing npm test -> exit 1.
    write(dir, "src/math.js", "export const add = (a, b) => a - b;\nexport const sub = (a, b) => a - b;\n");
    const fail = cli(dir, ["verify"]);
    assert.equal(fail.code, 1, fail.stdout + fail.stderr);

    // Receipt is workflow noise: not listed as an untracked change.
    const files = JSON.parse(readFileSync(path.join(dir, ".workflow/last-receipt.json"), "utf8")).changedFiles.map((f: any) => f.path);
    assert.ok(!files.some((f: string) => f.startsWith(".workflow/")), JSON.stringify(files));
    assert.equal(existsSync(path.join(dir, "workflow.config.json")), false, "verify does not create a config file");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("verify with workflow.config.json reports configSource file; invalid config still exits 4", () => {
  const dir = tmp("aw-cfg-");
  try {
    git(dir, ["init", "-q"]);
    git(dir, ["config", "user.email", "test@example.com"]);
    git(dir, ["config", "user.name", "Test"]);
    assert.equal(cli(dir, ["init"]).code, 0);
    write(dir, "a.txt", "hello\n");
    const ok = cli(dir, ["verify", "--json"]);
    assert.equal(JSON.parse(ok.stdout).configSource, "file");
    assert.doesNotMatch(cli(dir, ["verify"]).stdout, /config: inferred/);
    write(dir, "workflow.config.json", "{ not json");
    const bad = cli(dir, ["verify"]);
    assert.equal(bad.code, 4);
    assert.match(bad.stderr, /not valid JSON/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("schema documents install and version 0.7.0", () => {
  const dir = tmp("aw-schema-install-");
  try {
    const s = JSON.parse(cli(dir, ["schema"]).stdout);
    assert.equal(s.version, "0.7.0");
    assert.equal(s.version, JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version);
    assert.ok(s.commands.install);
    assert.ok(s.commands.install.flags["--global"]);
    assert.ok(s.commands.install.flags["--uninstall"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
