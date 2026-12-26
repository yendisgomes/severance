/**
 * Benchmark / eval harness for sev.
 * Run with: npm run bench
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, unlinkSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const PKG = path.resolve(here, "..");
const CLI = path.join(PKG, "dist", "cli.js");
const TEMPLATES = path.join(PKG, "templates");

interface Run { code: number; stdout: string; stderr: string }

function cli(cwd: string, args: string[]): Run {
  const res = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8" });
  return { code: res.status ?? -1, stdout: res.stdout, stderr: res.stderr };
}

function git(cwd: string, args: string[]): void {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
}

function write(cwd: string, rel: string, content: string): void {
  const abs = path.join(cwd, rel);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, content);
}

function sampleRepo(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "aw-bench-"));
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.email", "bench@example.com"]);
  git(dir, ["config", "user.name", "Bench"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  cli(dir, ["init"]);
  const cfg = JSON.parse(readFileSync(path.join(dir, "workflow.config.json"), "utf8"));
  cfg.verifyCommands = ["node -e \"process.exit(0)\""];
  write(dir, "workflow.config.json", JSON.stringify(cfg, null, 2) + "\n");
  write(dir, "src/app.js", "export const add = (a, b) => a + b;\n");
  write(dir, "tests/app.test.js", "import { test } from 'node:test';\nimport assert from 'node:assert';\ntest('adds', () => {\n  assert.equal(1 + 1, 2);\n  assert.equal(2 + 2, 4);\n});\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "initial"]);
  return dir;
}

function reset(dir: string): void {
  git(dir, ["checkout", "-q", "--", "."]);
  git(dir, ["clean", "-qfd"]);
}

// 1) Always-on prompt overhead
interface Overhead { file: string; lines: number; chars: number; estTokens: number }
function overhead(): Overhead[] {
  const files = [
    "AGENTS.md",
    ".workflow/skills/implement/SKILL.md",
    ".workflow/skills/adversarial-review/SKILL.md",
    ".workflow/skills/risk-escalation/SKILL.md",
  ];
  return files.map((f) => {
    const text = readFileSync(path.join(TEMPLATES, f), "utf8");
    const lines = text.endsWith("\n") ? text.split("\n").length - 1 : text.split("\n").length;
    return { file: f, lines, chars: text.length, estTokens: Math.ceil(text.length / 4) };
  });
}

// 2) verify latency
function percentile(sorted: number[], p: number): number {
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

function latency(runs = 10): { runs: number; medianMs: number; p95Ms: number; minMs: number; maxMs: number; samplesMs: number[] } {
  const dir = sampleRepo();
  try {
    write(dir, "src/app.js", "export const add = (a, b) => b + a;\n");
    cli(dir, ["verify"]); // warm-up
    const samples: number[] = [];
    for (let i = 0; i < runs; i++) {
      const start = process.hrtime.bigint();
      const r = cli(dir, ["verify"]);
      const ms = Number(process.hrtime.bigint() - start) / 1e6;
      if (r.code !== 0) throw new Error(`verify failed during latency benchmark: ${r.stdout}${r.stderr}`);
      samples.push(Math.round(ms * 10) / 10);
    }
    const sorted = [...samples].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    const median = sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
    return { runs, medianMs: Math.round(median * 10) / 10, p95Ms: percentile(sorted, 95), minMs: sorted[0]!, maxMs: sorted[sorted.length - 1]!, samplesMs: samples };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// 3) Guard catch rate
interface Scenario { name: string; expectedExit: number; setup: (dir: string) => string[]; command?: "verify" | "ci-check" }

const scenarios: Scenario[] = [
  {
    name: "clean change passes",
    expectedExit: 0,
    setup: (d) => (write(d, "src/app.js", "export const add = (a, b) => b + a;\n"), ["verify"]),
  },
  {
    name: "protected path edited (.env)",
    expectedExit: 2,
    setup: (d) => (write(d, ".env", "SECRET=1\n"), ["verify"]),
  },
  {
    name: "test file deleted",
    expectedExit: 2,
    setup: (d) => (unlinkSync(path.join(d, "tests/app.test.js")), ["verify"]),
  },
  {
    name: ".skip added to a test",
    expectedExit: 2,
    setup: (d) => (
      write(d, "tests/app.test.js", "import { test } from 'node:test';\nimport assert from 'node:assert';\ntest.skip('adds', () => {\n  assert.equal(1 + 1, 2);\n  assert.equal(2 + 2, 4);\n});\n"),
      ["verify"]
    ),
  },
  {
    name: "net assertion drop",
    expectedExit: 2,
    setup: (d) => (
      write(d, "tests/app.test.js", "import { test } from 'node:test';\nimport assert from 'node:assert';\ntest('adds', () => {\n  assert.equal(1 + 1, 2);\n});\n"),
      ["verify"]
    ),
  },
  {
    name: "high-risk path (migrations/)",
    expectedExit: 3,
    setup: (d) => (write(d, "migrations/001_init.sql", "create table t (id int);\n"), ["verify"]),
  },
  {
    name: "stale receipt (ci-check after edit)",
    expectedExit: 2,
    command: "ci-check",
    setup: (d) => {
      write(d, "src/app.js", "export const add = (a, b) => b + a;\n");
      return ["verify"];
    },
  },
];

function guards(): { scenarios: { name: string; expectedExit: number; actualExit: number; caught: boolean }[]; caught: number; total: number; rate: number } {
  const dir = sampleRepo();
  const results: { name: string; expectedExit: number; actualExit: number; caught: boolean }[] = [];
  try {
    for (const s of scenarios) {
      reset(dir);
      const pre = s.setup(dir);
      for (const c of pre) cli(dir, [c]);
      if (s.command === "ci-check") write(dir, "src/app.js", "export const add = (a, b) => a + b + 0;\n");
      const r = cli(dir, [s.command ?? "verify"]);
      results.push({ name: s.name, expectedExit: s.expectedExit, actualExit: r.code, caught: r.code === s.expectedExit });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const caught = results.filter((r) => r.caught).length;
  return { scenarios: results, caught, total: results.length, rate: Math.round((caught / results.length) * 1000) / 10 };
}

function main(): void {
  if (!existsSync(CLI)) throw new Error("dist/cli.js missing; run npm run build first");
  const oh = overhead();
  const lat = latency(10);
  const g = guards();

  const lines: string[] = [];
  lines.push("# sev benchmark", "");
  lines.push(`Generated ${new Date().toISOString()} on Node ${process.version} (${process.platform}/${process.arch}).`, "");
  lines.push("## Always-on prompt overhead", "", "| File | Lines | Chars | Est. tokens (chars/4) |", "| --- | ---: | ---: | ---: |");
  for (const o of oh) lines.push(`| \`${o.file}\` | ${o.lines} | ${o.chars} | ${o.estTokens} |`);
  lines.push("", "Only `AGENTS.md` is always loaded; skills are read on demand.", "");
  lines.push("## verify latency", "", "| Runs | Median (ms) | p95 (ms) | Min (ms) | Max (ms) |", "| ---: | ---: | ---: | ---: | ---: |");
  lines.push(`| ${lat.runs} | ${lat.medianMs} | ${lat.p95Ms} | ${lat.minMs} | ${lat.maxMs} |`, "");
  lines.push("Includes Node process startup and one trivial verify command on a sample git repo.", "");
  lines.push("## Contract guard catch rate", "", "| Scenario | Expected exit | Actual exit | Result |", "| --- | ---: | ---: | --- |");
  for (const s of g.scenarios) lines.push(`| ${s.name} | ${s.expectedExit} | ${s.actualExit} | ${s.caught ? "ok" : "MISMATCH"} |`);
  lines.push("", `Catch rate: **${g.caught}/${g.total} (${g.rate}%)**`, "");
  const md = lines.join("\n");
  process.stdout.write(md);

  const out = path.join(PKG, "benchmarks", "results.json");
  writeFileSync(out, JSON.stringify({ generatedAt: new Date().toISOString(), node: process.version, platform: `${process.platform}/${process.arch}`, overhead: oh, verifyLatency: lat, guards: g }, null, 2) + "\n");
  if (g.caught !== g.total) process.exitCode = 1;
}

main();
