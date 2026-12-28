import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { agentEnv } from "../dist/adapters.js";

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "dist", "cli.js");
const PASS = 'node -e "process.exit(0)"';
const APPROVE = 'console.log(JSON.stringify({ approved: true, criticalIssues: [], summary: "ok" }));';

function git(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(res.status, 0, `git ${args.join(" ")}: ${res.stderr}`);
  return res.stdout.trim();
}
function cli(cwd: string, args: string[], env: Record<string, string> = {}): { code: number; stdout: string; stderr: string } {
  const res = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", input: "", env: { ...process.env, ...env } });
  return { code: res.status ?? -1, stdout: res.stdout, stderr: res.stderr };
}
function json(cwd: string, args: string[], code: number, env: Record<string, string> = {}): any {
  const res = cli(cwd, [...args, "--json"], env);
  assert.equal(res.code, code, res.stdout + res.stderr);
  return JSON.parse(res.stdout);
}
function write(dir: string, rel: string, content: string): string {
  const file = path.join(dir, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  return file;
}
/** Runs `fn` with a committed repository and a scratch directory outside it. */
function withRepo(config: Record<string, unknown>, fn: (dir: string, out: string) => void): void {
  const top = mkdtempSync(path.join(tmpdir(), "sev-factory-"));
  const dir = path.join(top, "repo");
  const out = path.join(top, "out");
  mkdirSync(dir);
  mkdirSync(out);
  try {
    git(dir, ["init", "-q", "-b", "main"]);
    for (const [k, v] of [["user.email", "t@example.com"], ["user.name", "T"], ["commit.gpgsign", "false"]]) git(dir, ["config", k!, v!]);
    assert.equal(cli(dir, ["init"]).code, 0);
    write(dir, "workflow.config.json", JSON.stringify({ verifyCommands: [PASS], ...config }));
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "initial"]);
    fn(dir, out);
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
}
/** A custom adapter: `implement` and `review` are Node statements. */
function adapter(out: string, implement: string, review = APPROVE): string[] {
  const script = write(out, "adapter.cjs", `const fs = require("node:fs"); const cycle = Number(process.env.AW_CYCLE);
if (process.env.AW_PHASE === "implement") { ${implement} } else { ${review} }`);
  return ["--no-plan", "--adapter", "custom", "--adapter-cmd", `node ${JSON.stringify(script)}`];
}
const EDIT = 'fs.writeFileSync("a.txt", "a" + cycle + "\\n");';

// ---------------------------------------------------------------- secrets

test("agent env: credentials are withheld, ordinary variables and the agent's own login are kept", () => {
  const env = {
    PATH: "/bin", HOME: "/h", LANG: "C", SSH_AUTH_SOCK: "/s", MONKEY: "x", HTTPS_PROXY: "http://u:p@proxy", AW_PHASE: "review",
    GH_TOKEN: "x", AWS_ACCESS_KEY_ID: "x", AWS_SESSION_TOKEN: "x", DB_PASSWORD: "x", STRIPE_KEY: "x", CLIENT_SECRET: "x",
    GOOGLE_APPLICATION_CREDENTIALS: "x", npm_config_authToken: "x", DATABASE_URL: "postgres://u:p@host/db", REDIS: "redis://:p@host",
    ANTHROPIC_API_KEY: "x", OPENAI_API_KEY: "x",
  };
  const kept = ["PATH", "HOME", "LANG", "SSH_AUTH_SOCK", "MONKEY", "HTTPS_PROXY", "AW_PHASE"];
  assert.deepEqual(Object.keys(agentEnv(env, "claude").env), [...kept, "ANTHROPIC_API_KEY"]);
  assert.deepEqual(Object.keys(agentEnv(env, "codex").env), [...kept, "OPENAI_API_KEY"]);
  assert.ok(agentEnv(env, "claude").withheld.includes("OPENAI_API_KEY"));
  assert.ok("GH_TOKEN" in agentEnv(env, "claude", ["GH_TOKEN"]).env);
  assert.ok(!("STRIPE_KEY" in agentEnv(env, "claude", ["GH_*"]).env));
  assert.deepEqual(agentEnv(env, "claude", ["*"]).withheld, []);
  assert.ok("AWS_ACCESS_KEY_ID" in agentEnv({ ...env, CLAUDE_CODE_USE_BEDROCK: "1" }, "claude").env, "Bedrock logs in with AWS keys");
});

test("run: no phase sees a credential unless runner.passEnv allows it, and the withheld names are reported", () => {
  const log = (out: string) => `fs.appendFileSync(${JSON.stringify(path.join(out, "env.log"))}, [process.env.GH_TOKEN, process.env.MY_TOKEN].join() + "\\n");`;
  for (const [passEnv, seen] of [[[], ","], [["MY_*"], ",mine"]] as [string[], string][]) {
    withRepo({ runner: { passEnv } }, (dir, out) => {
      const res = cli(dir, ["run", "task", ...adapter(out, log(out) + EDIT, log(out) + APPROVE)], { GH_TOKEN: "gh-value", MY_TOKEN: "mine" });
      assert.equal(res.code, 0, res.stderr);
      assert.equal(readFileSync(path.join(out, "env.log"), "utf8"), `${seen}\n${seen}\n`);
      assert.match(res.stderr, /withheld from agents: .*GH_TOKEN/);
      assert.ok(!res.stderr.includes("gh-value"));
    });
  }
  withRepo({ runner: { passEnv: "GH_TOKEN" } }, (dir) => assert.match(cli(dir, ["verify"]).stderr, /runner\.passEnv/));
});

// ---------------------------------------------------------------- repeated failure

test("run: stops when a failure repeats, ignoring timings, instead of using every cycle", () => {
  withRepo({ maxFixCycles: 5, verifyCommands: [`node -e "console.log('boom in ' + process.hrtime()[1] + 'ms at ' + new Date().toISOString()); process.exit(1)"`] }, (dir, out) => {
    const report = json(dir, ["run", "task", ...adapter(out, EDIT)], 1);
    assert.equal(report.status, "circuit_breaker_tripped");
    assert.equal(report.cyclesUsed, 2);
    assert.match(report.reason, /cycle 2 failed exactly like cycle 1/);
  });
});

test("run: different failures keep the loop going", () => {
  withRepo({ maxFixCycles: 3, verifyCommands: [`node -e "const n = require('fs').readFileSync('a.txt', 'utf8').trim(); console.log(n + ' tests failed'); process.exit(n === 'a3' ? 0 : 1)"`] }, (dir, out) => {
    assert.equal(json(dir, ["run", "task", ...adapter(out, EDIT)], 0).cyclesUsed, 3);
  });
});

// ---------------------------------------------------------------- independent reviewer, cost, PR card

/** Fake CLIs on PATH. `claude` answers like `claude -p --output-format json`, 0.25 USD a call. */
function fakeAgents(out: string): Record<string, string> {
  const body = `if (process.env.AW_PHASE === "implement") require("node:fs").writeFileSync("a.txt", "a\\n");
const verdict = 'Done. {"approved": true, "criticalIssues": [], "summary": "ok"}';`;
  for (const [name, print] of [["claude", 'JSON.stringify({ type: "result", result: verdict, total_cost_usd: 0.25 })'], ["codex", "verdict"]]) {
    chmodSync(write(out, `bin/${name}`, `#!/usr/bin/env node\n${body}\nconsole.log(${print});\n`), 0o755);
  }
  return { PATH: `${path.join(out, "bin")}${path.delimiter}${process.env.PATH}` };
}

test("run: records what claude cost and warns when the reviewer is the implementer's model", () => {
  withRepo({}, (dir, out) => {
    const env = fakeAgents(out);
    const same = cli(dir, ["run", "Charge two mugs", "--no-plan", "--adapter", "claude"], env);
    assert.equal(same.code, 0, same.stdout + same.stderr);
    assert.match(same.stderr, /reviewer uses the same model as the implementer/);
    assert.match(cli(dir, ["pr-summary"]).stdout, /same model as the implementer/);
    let stats = json(dir, ["stats"], 0);
    assert.equal(stats.costUsd, 0.5);
    assert.equal(stats.phasesWithoutCost, 0);

    const other = cli(dir, ["run", "Charge two mugs", "--no-plan", "--adapter", "claude", "--review-adapter", "codex"], env);
    assert.equal(other.code, 0, other.stdout + other.stderr);
    assert.doesNotMatch(other.stderr, /same model/);
    assert.doesNotMatch(cli(dir, ["pr-summary"]).stdout, /same model/);
    stats = json(dir, ["stats"], 0);
    assert.equal(stats.costUsd, 0.75);
    assert.equal(stats.phasesWithoutCost, 1, "codex does not report a cost");
    assert.match(cli(dir, ["stats"]).stdout, /cost: \$0\.75 \(1 phase\(s\) did not report a cost\)/);
  });
});

test("pr-summary: says why, how big, and how to undo it", () => {
  withRepo({}, (dir, out) => {
    json(dir, ["run", "Charge two mugs", ...adapter(out, EDIT)], 0);
    const plain = cli(dir, ["pr-summary"]).stdout;
    assert.match(plain, /\*\*Why:\*\* Charge two mugs/);
    assert.match(plain, /\*\*Size:\*\* 1 file\(s\)/);
    assert.match(plain, /\*\*Undo:\*\* revert the merge commit/);
    assert.doesNotMatch(plain, /does not undo/);
  });
  withRepo({}, (dir) => {
    write(dir, "db/migrations/001.sql", "drop table a;\n");
    write(dir, "package.json", "{}\n");
    json(dir, ["verify"], 3);
    const data = cli(dir, ["pr-summary"]).stdout;
    assert.match(data, /\*\*Why:\*\* not recorded/);
    assert.match(data, /does not undo data changes.*db\/migrations\/001\.sql/);
    assert.match(data, /reinstall dependencies/);
  });
});

// ---------------------------------------------------------------- stats --prs

test("stats: counts human stops and, with --prs, what was merged and undone", () => {
  withRepo({}, (dir, out) => {
    write(dir, "b.txt", "b\n");
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "merged work"]);
    const merged = git(dir, ["rev-parse", "HEAD"]);
    git(dir, ["revert", "--no-edit", merged]);
    const run = (n: number, status: string, pr?: number) => JSON.stringify({ runId: `r${n}`, timestamp: "2026-01-01T00:00:00Z", status, exitCode: 0, durationMs: 1, cyclesUsed: 1, slicesCount: 0, riskLevel: "low", guardViolations: [], phases: [{ phase: "implement", adapter: "claude", model: null, durationMs: 1, costUsd: 3 }], ...(pr ? { prUrl: `https://github.com/o/r/pull/${pr}` } : {}) });
    write(dir, ".workflow/telemetry.jsonl", [run(1, "passed", 1), run(2, "passed", 2), run(3, "needs_human_approval"), run(4, "passed", 3), run(5, "passed", 4)].join("\n") + "\n");
    const gh = write(out, "gh.cjs", `const n = process.argv[4].split("/").pop();
if (n === "4") { console.error("not found"); process.exit(1); }
const pr = { 1: { state: "MERGED", mergedAt: "2026-01-03T00:00:00Z", mergeCommit: { oid: ${JSON.stringify(merged)} } }, 2: { state: "MERGED", mergedAt: "2026-01-02T00:00:00Z", mergeCommit: { oid: "${"0".repeat(40)}" } }, 3: { state: "CLOSED", mergedAt: null, mergeCommit: null } }[n];
console.log(JSON.stringify(pr));`);
    const offline = json(dir, ["stats"], 0);
    assert.equal(offline.humanStops, 1);
    assert.equal(offline.prs, undefined, "GitHub is only asked on request");
    const stats = json(dir, ["stats", "--prs", "--gh-cmd", `node ${JSON.stringify(gh)}`], 0);
    assert.deepEqual(stats.prs, { opened: 4, merged: 2, reverted: 1, unknown: 1, costPerMergedUsd: 7.5, averageDaysToMerge: 1.5 });
    assert.match(cli(dir, ["stats", "--prs", "--gh-cmd", `node ${JSON.stringify(gh)}`]).stdout, /merged: 2 of 5 runs; reverted: 1; could not check: 1/);
  });
});
