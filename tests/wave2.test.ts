import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(here, "..", "dist", "cli.js");

interface Run { code: number; stdout: string; stderr: string }

function cli(cwd: string, args: string[], env: Record<string, string> = {}): Run {
  const res = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: { ...process.env, ...env }, timeout: 120000 });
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
  Object.assign(cfg, patch);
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
  const dir = mkdtempSync(path.join(tmpdir(), "aw-wave2-"));
  git(dir, ["init", "-q", "-b", "main"]);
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

function cleanup(...dirs: string[]): void {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

function portOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.connect({ port, host: "127.0.0.1" });
    sock.on("connect", () => { sock.destroy(); resolve(true); });
    sock.on("error", () => resolve(false));
  });
}

// Mock adapter: implement writes result.txt; review approves unless told to reject.
const MOCK = [
  'const fs = require("node:fs");',
  'const phase = process.env.AW_PHASE;',
  'const role = process.env.AW_REVIEW_ROLE || "";',
  'const prompt = fs.readFileSync(process.env.AW_PROMPT_FILE, "utf8");',
  'if (process.env.MOCK_LOG) fs.appendFileSync(process.env.MOCK_LOG, JSON.stringify({ phase, role, reviewer: process.env.AW_REVIEWER, prompt, cwd: process.cwd(), start: Number(process.env.MOCK_START || 0) }) + "\\n");',
  'if (phase === "implement") {',
  '  const name = process.env.MOCK_FILE || "result.txt";',
  '  fs.mkdirSync(require("node:path").dirname(name), { recursive: true });',
  '  fs.writeFileSync(name, "done\\n");',
  '  if (process.env.MOCK_SLEEP_MS) { const end = Date.now() + Number(process.env.MOCK_SLEEP_MS); while (Date.now() < end) {} }',
  '} else if (phase === "review") {',
  '  const rejectRole = process.env.MOCK_REJECT_ROLE;',
  '  if (rejectRole && role === rejectRole) console.log(JSON.stringify({ approved: false, criticalIssues: ["custom issue from " + role], summary: "rejected" }));',
  '  else console.log(JSON.stringify({ approved: true, criticalIssues: [], summary: "ok " + role }));',
  '}',
].join("\n");

function mock(dir: string, env: Record<string, string> = {}): { cmd: string; log: string } {
  const script = path.join(dir, "..", path.basename(dir) + "-wave2-mock.cjs");
  writeFileSync(script, MOCK);
  const log = script + ".log";
  writeFileSync(log, "");
  const extra = Object.entries({ MOCK_LOG: log, ...env }).map(([k, v]) => k + "=" + JSON.stringify(v)).join(" ");
  return { cmd: extra + " node " + JSON.stringify(script), log };
}

function mockLog(log: string): any[] {
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

// ---------------------------------------------------------------- 1. doctor

test("doctor reports ok/warn/fail in JSON and human output", () => {
  const dir = repo();
  const home = mkdtempSync(path.join(tmpdir(), "aw-wave2-home-"));
  const outside = mkdtempSync(path.join(tmpdir(), "aw-wave2-nogit-"));
  try {
    const human = cli(dir, ["doctor", "--home", home]);
    assert.equal(human.code, 0, human.stdout + human.stderr);
    assert.match(human.stdout, /sev doctor: (ok|warn)/);
    assert.match(human.stdout, /\[ok\s*\] node/);
    assert.match(human.stdout, /\[ok\s*\] git/);
    assert.match(human.stdout, /config source: file/);
    assert.match(human.stdout, /global-skill/);

    const json = cli(dir, ["doctor", "--home", home, "--json"]);
    assert.equal(json.code, 0);
    const parsed = JSON.parse(json.stdout);
    const names = parsed.checks.map((c: any) => c.name);
    for (const n of ["node", "git", "config", "agents", "gh", "global-skill"]) assert.ok(names.includes(n), "missing check " + n);
    for (const c of parsed.checks) assert.ok(["ok", "warn", "fail"].includes(c.status));
    assert.equal(parsed.checks.find((c: any) => c.name === "global-skill").status, "warn");

    // global install makes the skill check ok
    assert.equal(cli(dir, ["install", "--global", "--home", home]).code, 0);
    const after = JSON.parse(cli(dir, ["doctor", "--home", home, "--json"]).stdout);
    assert.equal(after.checks.find((c: any) => c.name === "global-skill").status, "ok");

    // not a git repo -> fail, exit 1
    const nogit = cli(outside, ["doctor", "--home", home, "--json"]);
    assert.equal(nogit.code, 1);
    const ng = JSON.parse(nogit.stdout);
    assert.equal(ng.status, "fail");
    assert.equal(ng.checks.find((c: any) => c.name === "git").status, "fail");

    // broken config -> fail
    write(dir, "workflow.config.json", "{ not json");
    const broken = cli(dir, ["doctor", "--home", home]);
    assert.equal(broken.code, 1);
    assert.match(broken.stdout, /\[fail\] config/);
  } finally {
    cleanup(dir, home, outside);
  }
});

// ---------------------------------------------------------------- 2. e2e

test("verify runs e2e with a local server, waits for readyUrl, captures evidence, and stops the server", async () => {
  const dir = repo();
  const port = await freePort();
  try {
    write(dir, "server.cjs", [
      'const http = require("node:http");',
      'setTimeout(() => {',
      '  http.createServer((req, res) => { res.statusCode = 200; res.end("ok"); }).listen(Number(process.env.PORT), "127.0.0.1");',
      '}, 300);',
    ].join("\n"));
    write(dir, "check.cjs", [
      'const fs = require("node:fs");',
      'fetch("http://127.0.0.1:" + process.env.PORT + "/").then((r) => {',
      '  if (r.status !== 200) process.exit(1);',
      '  fs.mkdirSync("artifacts", { recursive: true });',
      '  fs.writeFileSync("artifacts/shot.png", "fake-png-bytes");',
      '}).catch(() => process.exit(1));',
    ].join("\n"));
    setConfig(dir, {
      e2e: {
        commands: ["node check.cjs"],
        startServerCommand: "node server.cjs",
        readyUrl: `http://127.0.0.1:${port}/`,
        readyTimeoutMs: 10000,
        screenshotPath: "artifacts/shot.png",
        previewUrl: `http://127.0.0.1:${port}/`,
        runWhenPathsMatch: ["src/**"],
      },
    });
    const env = { PORT: String(port) };
    // no changes -> runWhenPathsMatch does not match -> skipped
    const skipped = cli(dir, ["verify", "--json"], env);
    assert.equal(skipped.code, 0, skipped.stdout + skipped.stderr);
    assert.equal(JSON.parse(skipped.stdout).e2e.ran, false);

    write(dir, "src/app.js", "export const add = (a, b) => a + b + 0;\n");
    const res = cli(dir, ["verify", "--json"], env);
    assert.equal(res.code, 0, res.stdout + res.stderr);
    const receipt = JSON.parse(res.stdout);
    assert.equal(receipt.e2e.ran, true);
    assert.equal(receipt.e2e.ok, true);
    assert.equal(receipt.e2e.server.started, true);
    assert.equal(receipt.e2e.server.ready, true);
    assert.equal(receipt.e2e.server.stopped, true);
    assert.equal(receipt.e2e.commands.length, 1);
    assert.equal(receipt.e2e.commands[0].exitCode, 0);
    assert.equal(receipt.e2e.screenshotPath, "artifacts/shot.png");
    assert.ok(receipt.visualEvidence.screenshots.some((s: any) => s.path === "artifacts/shot.png"));
    assert.equal(receipt.visualEvidence.previewUrl, `http://127.0.0.1:${port}/`);
    assert.equal(await portOpen(port), false, "server must be stopped after verify");

    const human = cli(dir, ["verify"], env);
    assert.match(human.stdout, /e2e: passed/);
    assert.equal(await portOpen(port), false);

    // failing e2e command -> exit 1, server still stopped
    setConfig(dir, { e2e: { commands: ["node -e \"process.exit(3)\""], startServerCommand: "node server.cjs", readyUrl: `http://127.0.0.1:${port}/`, readyTimeoutMs: 10000 } });
    const failed = cli(dir, ["verify", "--json"], env);
    assert.equal(failed.code, 1, failed.stdout + failed.stderr);
    const fr = JSON.parse(failed.stdout);
    assert.equal(fr.status, "command_failed");
    assert.equal(fr.e2e.ok, false);
    assert.equal(fr.e2e.server.stopped, true);
    assert.equal(await portOpen(port), false, "server must be stopped after failing e2e");

    // server never ready -> exit 1 and stopped
    setConfig(dir, { e2e: { commands: ["node -e \"process.exit(0)\""], startServerCommand: "node -e \"setInterval(() => {}, 1000)\"", readyUrl: `http://127.0.0.1:${port}/`, readyTimeoutMs: 800 } });
    const notReady = cli(dir, ["verify", "--json"], env);
    assert.equal(notReady.code, 1);
    assert.equal(JSON.parse(notReady.stdout).e2e.server.ready, false);
  } finally {
    cleanup(dir);
  }
});

// ---------------------------------------------------------------- 3. open-pr

function mockGh(dir: string): { cmd: string; log: string } {
  const script = path.join(dir, "..", path.basename(dir) + "-gh.cjs");
  const log = script + ".log";
  writeFileSync(log, "");
  writeFileSync(script, [
    'const fs = require("node:fs");',
    'const args = process.argv.slice(2);',
    'const i = args.indexOf("--body-file");',
    'const body = i >= 0 ? fs.readFileSync(args[i + 1], "utf8") : "";',
    'fs.appendFileSync(' + JSON.stringify(log) + ', JSON.stringify({ args, body }) + "\\n");',
    'console.log("https://github.com/example/repo/pull/42");',
  ].join("\n"));
  return { cmd: "node " + JSON.stringify(script), log };
}

function ghCalls(log: string): any[] {
  return readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

function withRemote(dir: string): string {
  const remote = mkdtempSync(path.join(tmpdir(), "aw-wave2-remote-"));
  git(remote, ["init", "-q", "--bare"]);
  git(dir, ["remote", "add", "origin", remote]);
  return remote;
}

test("open-pr creates a draft PR with the pr-summary body; --dry-run pushes nothing", () => {
  const dir = repo();
  const remote = withRemote(dir);
  try {
    const gh = mockGh(dir);
    git(dir, ["switch", "-q", "-c", "feature/x"]);
    write(dir, "src/app.js", "export const add = (a, b) => b + a;\n");
    assert.equal(cli(dir, ["verify"]).code, 0);

    const dry = cli(dir, ["open-pr", "--title", "My change", "--dry-run", "--gh-cmd", gh.cmd, "--json"]);
    assert.equal(dry.code, 0, dry.stdout + dry.stderr);
    const d = JSON.parse(dry.stdout);
    assert.equal(d.status, "dry_run");
    assert.equal(d.draft, true);
    assert.equal(ghCalls(gh.log).length, 0);
    assert.equal(git(remote, ["branch", "--list"]), "", "dry run must not push");

    const created = cli(dir, ["open-pr", "--title", "My change", "--base", "main", "--gh-cmd", gh.cmd, "--json"]);
    assert.equal(created.code, 0, created.stdout + created.stderr);
    const c = JSON.parse(created.stdout);
    assert.equal(c.status, "created");
    assert.equal(c.prUrl, "https://github.com/example/repo/pull/42");
    assert.equal(c.pushed, true);
    const calls = ghCalls(gh.log);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].args.slice(0, 3), ["pr", "create", "--draft"]);
    assert.ok(calls[0].args.includes("--base"));
    assert.ok(calls[0].args.includes("My change"));
    assert.match(calls[0].body, /## sev delivery/);
    assert.match(git(remote, ["branch", "--list"]), /feature\/x/);

    // AW_GH_CMD + --ready
    const ready = cli(dir, ["open-pr", "--ready", "--no-push"], { AW_GH_CMD: gh.cmd });
    assert.equal(ready.code, 0, ready.stdout + ready.stderr);
    const last = ghCalls(gh.log).at(-1);
    assert.ok(!last.args.includes("--draft"));
  } finally {
    cleanup(dir, remote);
  }
});

test("run --open-pr opens a draft PR only when the run passed", () => {
  const dir = repo();
  const remote = withRemote(dir);
  try {
    const gh = mockGh(dir);
    const m = mock(dir);
    const ok = cli(dir, ["run", "add feature", "--adapter", "custom", "--adapter-cmd", m.cmd, "--worktree", "--no-plan", "--open-pr", "--gh-cmd", gh.cmd, "--json"]);
    assert.equal(ok.code, 0, ok.stdout + ok.stderr);
    const report = JSON.parse(ok.stdout);
    assert.equal(report.status, "passed");
    assert.equal(report.prUrl, "https://github.com/example/repo/pull/42");
    assert.equal(report.openPr.status, "created");
    assert.equal(ghCalls(gh.log).length, 1);
    assert.ok(ghCalls(gh.log)[0].args.includes(report.branch));
    assert.match(readFileSync(path.join(dir, ".workflow", "run-report.md"), "utf8"), /Pull request: created https:\/\/github.com\/example\/repo\/pull\/42/);

    // failing verify -> circuit breaker -> no PR
    setConfig(dir, { verifyCommands: ["node -e \"process.exit(1)\""], maxFixCycles: 1 });
    const bad = cli(dir, ["run", "break things", "--adapter", "custom", "--adapter-cmd", m.cmd, "--no-plan", "--open-pr", "--gh-cmd", gh.cmd, "--json"]);
    assert.equal(bad.code, 1);
    assert.equal(JSON.parse(bad.stdout).prUrl ?? null, null);
    assert.equal(ghCalls(gh.log).length, 1, "no PR when the run failed");
  } finally {
    cleanup(dir, remote);
  }
});

// ---------------------------------------------------------------- 4. progress, notifications, telemetry, stats

test("live progress goes to stderr without polluting --json; telemetry and stats summarize runs", async () => {
  const dir = repo();
  const port = await freePort();
  const hookLog = path.join(dir, "..", path.basename(dir) + "-hook.jsonl");
  writeFileSync(hookLog, "");
  const hook = path.join(dir, "..", path.basename(dir) + "-hook.cjs");
  writeFileSync(hook, [
    'const http = require("node:http");',
    'const fs = require("node:fs");',
    'http.createServer((req, res) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => { fs.appendFileSync(' + JSON.stringify(hookLog) + ', b + "\\n"); res.end("ok"); }); }).listen(' + port + ', "127.0.0.1");',
  ].join("\n"));
  const { spawn } = await import("node:child_process");
  const server = spawn(process.execPath, [hook], { stdio: "ignore" });
  try {
    for (let i = 0; i < 50 && !(await portOpen(port)); i++) await new Promise((r) => setTimeout(r, 100));
    const m = mock(dir);

    const live = cli(dir, ["run", "progress task", "--adapter", "custom", "--adapter-cmd", m.cmd, "--no-plan"]);
    assert.equal(live.code, 0, live.stdout + live.stderr);
    assert.match(live.stderr, /\[sev\] \d\d:\d\d:\d\d cycle 1\/3 · implement \(custom\)/);
    assert.match(live.stderr, /verify passed \(\d+ms\)/);
    assert.match(live.stderr, /review .*approved/);
    assert.doesNotMatch(live.stdout, /\[sev\]/);

    const quiet = cli(dir, ["run", "quiet task", "--adapter", "custom", "--adapter-cmd", m.cmd, "--no-plan", "--quiet"]);
    assert.equal(quiet.stderr.trim(), "");

    const jsonRun = cli(dir, ["run", "json task", "--adapter", "custom", "--adapter-cmd", m.cmd, "--no-plan", "--json", "--notify", "webhook", "--notify-url", `http://127.0.0.1:${port}/hook`]);
    assert.equal(jsonRun.code, 0, jsonRun.stdout + jsonRun.stderr);
    assert.doesNotThrow(() => JSON.parse(jsonRun.stdout));
    assert.equal(jsonRun.stderr.trim(), "", "--json must not print progress");
    const jr = JSON.parse(jsonRun.stdout);
    assert.equal(jr.notification.mode, "webhook");
    assert.equal(jr.notification.status, "sent");
    const hooks = readFileSync(hookLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    assert.equal(hooks.length, 1);
    for (const k of ["runId", "status", "task", "branch", "durationMs", "cyclesUsed", "prUrl"]) assert.ok(k in hooks[0], "payload missing " + k);
    assert.equal(hooks[0].status, "passed");
    assert.equal(hooks[0].runId, jr.runId);
    assert.match(readFileSync(path.join(dir, ".workflow", "run-report.md"), "utf8"), /Notification \(webhook\): sent/);

    // unreachable webhook never fails the run
    const deadPort = await freePort();
    const dead = cli(dir, ["run", "dead webhook", "--adapter", "custom", "--adapter-cmd", m.cmd, "--no-plan", "--json", "--notify=webhook", "--notify-url", `http://127.0.0.1:${deadPort}/hook`]);
    assert.equal(dead.code, 0, dead.stdout + dead.stderr);
    assert.equal(JSON.parse(dead.stdout).notification.status, "failed");

    // os notification is best-effort
    const osRun = cli(dir, ["run", "os notify", "--adapter", "custom", "--adapter-cmd", m.cmd, "--no-plan", "--json", "--notify"], { PATH: "/nonexistent" });
    // git must still be found; use PATH without notify-send instead
    void osRun;

    // a failing run for guard stats
    setConfig(dir, { verifyCommands: [PASS], maxFixCycles: 1 });
    const guardMock = mock(dir, { MOCK_FILE: ".env" });
    const guarded = cli(dir, ["run", "touch env", "--adapter", "custom", "--adapter-cmd", guardMock.cmd, "--no-plan", "--json"]);
    assert.equal(guarded.code, 1);

    const lines = readFileSync(path.join(dir, ".workflow", "telemetry.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.ok(lines.length >= 5, "one telemetry line per completed run");
    const entry = lines.find((l) => l.runId === jr.runId);
    for (const k of ["runId", "timestamp", "status", "exitCode", "durationMs", "cyclesUsed", "slicesCount", "riskLevel", "guardViolations", "phases"]) assert.ok(k in entry, "telemetry missing " + k);
    assert.ok(entry.phases.some((p: any) => p.phase === "implement" && p.adapter === "custom"));
    assert.ok(entry.phases.some((p: any) => p.phase === "review"));
    assert.ok(lines.some((l) => l.guardViolations.includes("protectedPaths")));
    assert.match(readFileSync(path.join(dir, ".gitignore"), "utf8"), /\.workflow\/telemetry\.jsonl/);
    // telemetry is workflow noise, not a change
    const v = JSON.parse(cli(dir, ["verify", "--json"]).stdout);
    assert.ok(!v.changedFiles.some((f: any) => f.path === ".workflow/telemetry.jsonl"));

    const stats = cli(dir, ["stats", "--json"]);
    assert.equal(stats.code, 0);
    const st = JSON.parse(stats.stdout);
    assert.equal(st.totalRuns, lines.length);
    assert.ok(st.passed >= 4);
    assert.ok(st.passRate > 0 && st.passRate < 1);
    assert.ok(st.averageDurationMs >= 0);
    assert.ok(st.topGuardCatches.some((g: any) => g.guard === "protectedPaths"));
    assert.ok(st.byAdapterModel.some((r: any) => r.adapter === "custom"));
    const humanStats = cli(dir, ["stats"]);
    assert.match(humanStats.stdout, /runs: /);
    assert.match(humanStats.stdout, /top guard catches/);
  } finally {
    server.kill("SIGTERM");
    cleanup(dir);
  }
});

// ---------------------------------------------------------------- 5. monorepo

test("verifyScope affected runs only touched package verify commands", () => {
  const dir = repo();
  try {
    write(dir, "package.json", JSON.stringify({ name: "root", private: true, workspaces: ["packages/*"] }, null, 2));
    for (const p of ["a", "b"]) {
      write(dir, `packages/${p}/package.json`, JSON.stringify({ name: p, scripts: { test: "node -e 0" } }));
      write(dir, `packages/${p}/index.js`, "module.exports = 1;\n");
    }
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "monorepo"]);
    setConfig(dir, {
      verifyScope: "affected",
      verifyCommands: ["node -e \"require('fs').writeFileSync('root-ran.txt','1')\""],
      packages: [
        { name: "a", path: "packages/a", verifyCommands: ["node -e \"require('fs').writeFileSync('a-ran.txt','1')\""] },
        { name: "b", path: "packages/b", verifyCommands: ["node -e \"require('fs').writeFileSync('b-ran.txt','1')\""] },
      ],
    });
    write(dir, "packages/a/index.js", "module.exports = 2;\n");
    const res = cli(dir, ["verify", "--json"]);
    assert.equal(res.code, 0, res.stdout + res.stderr);
    const r = JSON.parse(res.stdout);
    assert.deepEqual(r.affectedPackages.affected, ["a"]);
    assert.deepEqual(r.affectedPackages.skipped, ["b"]);
    assert.equal(r.affectedPackages.rootFallback, false);
    assert.equal(r.commands.length, 1);
    assert.equal(r.commands[0].package, "a");
    assert.ok(existsSync(path.join(dir, "packages/a/a-ran.txt")), "package command runs in the package directory");
    assert.ok(!existsSync(path.join(dir, "packages/b/b-ran.txt")));
    assert.ok(!existsSync(path.join(dir, "root-ran.txt")));

    // root file change -> fallback to root verifyCommands
    write(dir, "README.md", "root change\n");
    const rootChange = JSON.parse(cli(dir, ["verify", "--json"]).stdout);
    assert.equal(rootChange.affectedPackages.rootFallback, true);
    assert.ok(existsSync(path.join(dir, "root-ran.txt")));

    // auto-discovery from workspaces when packages omitted
    rmSync(path.join(dir, "README.md"));
    const cfg = readJson(dir, "workflow.config.json");
    delete cfg.packages;
    write(dir, "workflow.config.json", JSON.stringify(cfg));
    git(dir, ["commit", "-q", "-am", "drop packages"]);
    const auto = JSON.parse(cli(dir, ["verify", "--json"]).stdout);
    assert.equal(auto.affectedPackages.source, "workspaces");
    assert.deepEqual(auto.affectedPackages.affected, ["a"]);
    assert.deepEqual(auto.affectedPackages.skipped, ["b"]);

    // default scope "all" unchanged
    cfg.verifyScope = "all";
    write(dir, "workflow.config.json", JSON.stringify(cfg));
    git(dir, ["commit", "-q", "-am", "scope all"]);
    rmSync(path.join(dir, "root-ran.txt"));
    const all = JSON.parse(cli(dir, ["verify", "--json"]).stdout);
    assert.equal(all.affectedPackages, undefined);
    assert.ok(existsSync(path.join(dir, "root-ran.txt")));
  } finally {
    cleanup(dir);
  }
});

// ---------------------------------------------------------------- 6. run-parallel

test("run-parallel executes tasks concurrently in separate worktrees and aggregates results", () => {
  const dir = repo();
  try {
    const timeline = path.join(dir, "..", path.basename(dir) + "-timeline.log");
    writeFileSync(timeline, "");
    const script = path.join(dir, "..", path.basename(dir) + "-parallel-mock.cjs");
    writeFileSync(script, [
      'const fs = require("node:fs");',
      'const phase = process.env.AW_PHASE;',
      'const task = process.env.AW_TASK;',
      'if (phase === "implement") {',
      '  fs.appendFileSync(' + JSON.stringify(timeline) + ', "start " + Date.now() + " " + task + "\\n");',
      '  const end = Date.now() + 1200; while (Date.now() < end) {}',
      '  fs.writeFileSync(task.replace(/\\W+/g, "-") + ".txt", "done\\n");',
      '  fs.appendFileSync(' + JSON.stringify(timeline) + ', "end " + Date.now() + " " + task + "\\n");',
      '} else if (phase === "review") {',
      '  if (/fail/.test(task)) console.log(JSON.stringify({ approved: false, criticalIssues: ["nope"], summary: "no" }));',
      '  else console.log(JSON.stringify({ approved: true, criticalIssues: [], summary: "ok" }));',
      '}',
    ].join("\n"));
    const cmd = "node " + JSON.stringify(script);
    write(dir, "tasks.md", "# Tasks\n\n- [ ] alpha task\n- [ ] beta task\n- [ ] gamma task\n");
    const res = cli(dir, ["run-parallel", "--tasks-file", "tasks.md", "--concurrency", "2", "--adapter", "custom", "--adapter-cmd", cmd, "--no-plan", "--max-cycles", "1", "--json"]);
    assert.equal(res.code, 0, res.stdout + res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.total, 3);
    assert.equal(out.passed, 3);
    const branches = new Set(out.tasks.map((t: any) => t.branch));
    const worktrees = new Set(out.tasks.map((t: any) => t.worktree));
    assert.equal(branches.size, 3);
    assert.equal(worktrees.size, 3);
    for (const t of out.tasks) {
      assert.equal(t.status, "passed");
      assert.ok(t.worktree && existsSync(path.join(dir, t.worktree)), "worktree exists: " + t.worktree);
      assert.ok(t.durationMs > 0);
    }
    // concurrency: with 3 tasks of ~1.2s and concurrency 2, at least two overlapped
    const events = readFileSync(timeline, "utf8").trim().split("\n").map((l) => { const [kind, ts] = l.split(" "); return { kind, ts: Number(ts) }; });
    let active = 0, maxActive = 0;
    for (const e of events.sort((a, b) => a.ts - b.ts || (a.kind === "end" ? -1 : 1))) {
      active += e.kind === "start" ? 1 : -1;
      maxActive = Math.max(maxActive, active);
    }
    assert.ok(maxActive >= 2, "expected concurrent execution, max active " + maxActive);
    assert.deepEqual(git(dir, ["status", "--porcelain", "--untracked-files=all"]).split("\n").filter((l) => l && !l.includes("tasks.md") && !l.includes(".workflow/")), [], "main checkout untouched");

    // JSON tasks file with objects + --task flags; one failing task -> exit 1 and table output
    write(dir, "tasks.json", JSON.stringify(["delta task", { task: "fail task", plan: false }]));
    const mixed = cli(dir, ["run-parallel", "--tasks-file", "tasks.json", "--task", "epsilon task", "--concurrency", "2", "--adapter", "custom", "--adapter-cmd", cmd, "--max-cycles", "1"]);
    assert.equal(mixed.code, 1, mixed.stdout + mixed.stderr);
    assert.match(mixed.stdout, /2\/3 passed/);
    assert.match(mixed.stdout, /fail task/);
  } finally {
    cleanup(dir);
  }
});

// ---------------------------------------------------------------- 7. custom guards and specialists

test("customGuards block with exit 2 or warn with exit 0, filtered by pathPatterns", () => {
  const dir = repo();
  try {
    setConfig(dir, {
      customGuards: [
        { name: "no-console", command: "! grep -rn console.log src/", onFail: "block", pathPatterns: ["src/**"] },
        { name: "bundle-size", command: "node -e \"console.error('too big'); process.exit(1)\"", onFail: "warn" },
      ],
    });
    write(dir, "src/app.js", "console.log('x');\n");
    const blocked = cli(dir, ["verify", "--json"]);
    assert.equal(blocked.code, 2, blocked.stdout + blocked.stderr);
    const b = JSON.parse(blocked.stdout);
    assert.equal(b.status, "guard_violation");
    assert.equal(b.guards.customGuards.ok, false);
    assert.ok(b.guards.customGuards.results.some((g: any) => g.name === "no-console" && g.status === "failed"));
    assert.ok(b.guards.customGuards.results.some((g: any) => g.name === "bundle-size" && g.status === "warning"));
    assert.match(cli(dir, ["pr-summary"]).stdout, /customGuards \| VIOLATION/);

    write(dir, "src/app.js", "export const ok = 1;\n");
    const warned = cli(dir, ["verify", "--json"]);
    assert.equal(warned.code, 0, warned.stdout + warned.stderr);
    const w = JSON.parse(warned.stdout);
    assert.equal(w.guards.customGuards.ok, true);
    assert.equal(w.guards.customGuards.warnings.length, 1);
    assert.match(cli(dir, ["pr-summary"]).stdout, /Custom guard warnings/);

    // pathPatterns filter: change outside src skips no-console
    git(dir, ["checkout", "-q", "--", "src/app.js"]);
    write(dir, "docs/readme.md", "console.log in docs\n");
    const skipped = JSON.parse(cli(dir, ["verify", "--json"]).stdout);
    assert.equal(skipped.guards.customGuards.results.find((g: any) => g.name === "no-console").status, "skipped");
  } finally {
    cleanup(dir);
  }
});

test("customSpecialists are triggered by pathPatterns on single-reviewer runs and can reject", () => {
  const dir = repo();
  try {
    setConfig(dir, {
      customSpecialists: [
        { name: "i18n", pathPatterns: ["locales/**"], instructions: "Check that every user-facing string is translated." },
      ],
    });
    const m = mock(dir);
    const untouched = cli(dir, ["run", "no locales", "--adapter", "custom", "--adapter-cmd", m.cmd, "--no-plan", "--json"]);
    assert.equal(untouched.code, 0, untouched.stdout + untouched.stderr);
    assert.ok(!mockLog(m.log).some((e) => e.role === "i18n"), "specialist not triggered without matching paths");

    const m2 = mock(dir, { MOCK_FILE: "locales/en.json" });
    const hit = cli(dir, ["run", "add locale", "--adapter", "custom", "--adapter-cmd", m2.cmd, "--no-plan", "--json"]);
    assert.equal(hit.code, 0, hit.stdout + hit.stderr);
    const reviews = mockLog(m2.log).filter((e) => e.phase === "review");
    const custom = reviews.find((e) => e.role === "i18n");
    assert.ok(custom, "custom specialist ran");
    assert.match(custom.prompt, /every user-facing string is translated/);
    assert.match(custom.prompt, /Specialist lens: i18n/);
    const rep = JSON.parse(hit.stdout);
    const reviewers = rep.cycles[0].review.reviewers;
    assert.ok(reviewers.some((r: any) => r.role === "i18n" && r.approved));
    assert.match(readFileSync(path.join(dir, ".workflow", "run-report.md"), "utf8"), /\[i18n\]/);
    assert.match(cli(dir, ["pr-summary"]).stdout, /\[i18n\]/);

    // rejecting custom specialist blocks approval and feeds back
    rmSync(path.join(dir, "locales"), { recursive: true, force: true });
    setConfig(dir, { maxFixCycles: 1 });
    const m3 = mock(dir, { MOCK_FILE: "locales/fr.json", MOCK_REJECT_ROLE: "i18n" });
    const rejected = cli(dir, ["run", "add french", "--adapter", "custom", "--adapter-cmd", m3.cmd, "--no-plan", "--json"]);
    assert.equal(rejected.code, 1, rejected.stdout + rejected.stderr);
    const rr = JSON.parse(rejected.stdout);
    assert.equal(rr.status, "circuit_breaker_tripped");
    assert.ok(rr.cycles[0].review.verdict.criticalIssues.some((i: string) => i.includes("custom issue from i18n")));
  } finally {
    cleanup(dir);
  }
});
