import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseContract } from "../dist/contract.js";

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "dist", "cli.js");
const DRAFT = ".workflow/acceptance.json";
const PASS = 'node -e "process.exit(0)"';

function git(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(res.status, 0, `git ${args.join(" ")}: ${res.stderr}`);
  return res.stdout.trim();
}
function cli(cwd: string, args: string[]): { code: number; stdout: string; stderr: string } {
  const res = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", input: "" });
  return { code: res.status ?? -1, stdout: res.stdout, stderr: res.stderr };
}
function json(cwd: string, args: string[], code: number): any {
  const res = cli(cwd, [...args, "--json"]);
  assert.equal(res.code, code, res.stdout + res.stderr);
  return JSON.parse(res.stdout);
}
function write(dir: string, rel: string, content: string): void {
  mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  writeFileSync(path.join(dir, rel), content);
}
function repo(config: Record<string, unknown> = {}): string {
  const dir = mkdtempSync(path.join(tmpdir(), "sev-contract-"));
  git(dir, ["init", "-q", "-b", "main"]);
  for (const [k, v] of [["user.email", "t@example.com"], ["user.name", "T"], ["commit.gpgsign", "false"]]) git(dir, ["config", k!, v!]);
  assert.equal(cli(dir, ["init"]).code, 0);
  write(dir, "workflow.config.json", JSON.stringify({ verifyCommands: [PASS], maxFixCycles: 2, ...config }));
  write(dir, "old.txt", "old\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "initial"]);
  return dir;
}
function withRepo(config: Record<string, unknown>, fn: (dir: string) => void): void {
  const dir = repo(config);
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
/** Evidence that passes once `file` exists. */
const has = (file: string): string => `test -f ${file}`;
const criterion = (id: string, extra: Record<string, unknown> = {}) => ({ id, statement: `${id} exists`, command: has(`${id}.txt`), ...extra });
function draft(dir: string, risk: string, criteria: unknown[], task = "build it"): void {
  write(dir, DRAFT, JSON.stringify({ task, risk, criteria }));
}

test("contract: criteria need exactly one kind of evidence, unique ids, and a known risk", () => {
  const ok = { risk: "low", criteria: [{ statement: "works", command: "true" }] };
  assert.equal(parseContract(ok).criteria[0]!.id, "criterion-1");
  for (const [bad, message] of [
    [{ ...ok, risk: "huge" }, /"risk"/],
    [{ ...ok, criteria: [] }, /non-empty/],
    [{ ...ok, criteria: [{ statement: "x" }] }, /either a "command"/],
    [{ ...ok, criteria: [{ statement: "x", command: "true", manual: "look" }] }, /either a "command"/],
    [{ ...ok, criteria: [{ command: "true" }] }, /statement/],
    [{ ...ok, criteria: [criterion("a"), criterion("a")] }, /duplicate/],
  ] as [unknown, RegExp][]) assert.throws(() => parseContract(bad), message);
});

test("contract: a low-risk contract needs no approval, and verify proves it criterion by criterion", () => {
  withRepo({}, (dir) => {
    draft(dir, "low", [criterion("a"), criterion("b"), { ...criterion("old"), regression: true }]);
    assert.deepEqual(json(dir, ["contract", "--lock"], 0).baseline, { a: "failed", b: "failed", old: "passed" });
    write(dir, "a.txt", "a\n");
    const partial = json(dir, ["verify"], 1);
    assert.equal(partial.status, "command_failed");
    assert.deepEqual(partial.contract.criteria.map((c: any) => c.status), ["proven", "failed", "proven"]);
    write(dir, "b.txt", "b\n");
    const done = json(dir, ["verify"], 0);
    assert.ok(!done.changedFiles.some((f: any) => f.path === DRAFT), "the contract is not part of the diff");
    assert.match(cli(dir, ["verify"]).stdout, /acceptance contract: 3\/3 criteria met/);
    assert.match(cli(dir, ["pr-summary"]).stdout, /\| a exists \| ✅ proven \| `test -f a\.txt` \| failed \|/);
  });
});

test("contract: medium risk waits for a person, and an agent without a terminal cannot approve by accident", () => {
  withRepo({}, (dir) => {
    draft(dir, "medium", [criterion("a")]);
    assert.match(json(dir, ["contract", "--lock"], 3).approvalReasons[0], /estimated risk is medium/);
    write(dir, "a.txt", "a\n");
    assert.equal(json(dir, ["verify"], 3).status, "contract_unapproved");
    assert.equal(json(dir, ["verify", "--ack-high-risk"], 3).status, "contract_unapproved", "a separate decision");
    const refused = cli(dir, ["contract", "--approve"]);
    assert.equal(refused.code, 4);
    assert.match(refused.stderr, /human decision/);
    assert.equal(json(dir, ["contract", "--approve", "--yes"], 0).approved, true);
    assert.equal(json(dir, ["verify"], 0).contract.approved, true);
  });
});

test("contract: a low estimate is checked again against the real change", () => {
  withRepo({}, (dir) => {
    draft(dir, "low", [criterion("a")]);
    json(dir, ["contract", "--lock"], 0);
    write(dir, "a.txt", "a\n");
    write(dir, "package.json", "{}\n");
    const receipt = json(dir, ["verify"], 3);
    assert.equal(receipt.status, "contract_unapproved");
    assert.match(receipt.contract.approvalReasons[0], /turned out to be medium risk/);
  });
});

test("contract: evidence that already passes, or cannot run, needs approval", () => {
  withRepo({}, (dir) => {
    draft(dir, "low", [{ ...criterion("old") }, { ...criterion("a"), command: "./missing.sh" }, { ...criterion("b"), regression: true }]);
    const reasons = json(dir, ["contract", "--lock"], 3).approvalReasons.join("\n");
    assert.match(reasons, /"old": the evidence already passed/);
    assert.match(reasons, /"a": the evidence command could not run/);
    assert.match(reasons, /"b": marked as a regression check, but it failed/);
  });
});

test("contract: editing or relocking it after the lock cannot weaken it", () => {
  withRepo({}, (dir) => {
    draft(dir, "low", [criterion("a"), criterion("b")]);
    json(dir, ["contract", "--lock"], 0);
    write(dir, "a.txt", "a\n");
    draft(dir, "low", [criterion("a")]);
    const receipt = json(dir, ["verify"], 2);
    assert.equal(receipt.guards.acceptanceContract.ok, false);
    assert.deepEqual(receipt.contract.criteria.map((c: any) => c.id), ["a", "b"], "the locked copy is what counts");

    assert.match(json(dir, ["contract", "--lock"], 3).approvalReasons.join(), /changed after it was locked/);
    assert.equal(json(dir, ["verify"], 3).status, "contract_unapproved");
    // Locking the same edited contract again does not launder the change.
    json(dir, ["contract", "--lock"], 3);
    json(dir, ["contract", "--approve", "--yes"], 0);
    json(dir, ["verify"], 0);

    // Deleting the draft does not drop the contract either.
    rmSync(path.join(dir, DRAFT));
    rmSync(path.join(dir, "a.txt"));
    write(dir, "c.txt", "c\n");
    json(dir, ["verify"], 1);
  });
});

test("contract: a draft that was never locked, or a missing required contract, is a violation; start --reset clears it", () => {
  withRepo({ acceptance: { required: true } }, (dir) => {
    write(dir, "a.txt", "a\n");
    assert.match(json(dir, ["verify"], 2).guards.acceptanceContract.violations[0].detail, /acceptance\.required/);
    draft(dir, "low", [criterion("b")]);
    assert.match(json(dir, ["verify"], 2).guards.acceptanceContract.violations[0].detail, /not locked/);
    json(dir, ["contract", "--lock"], 0);
    assert.equal(cli(dir, ["start", "--reset"]).code, 0);
    assert.ok(!existsSync(path.join(dir, DRAFT)));
    assert.equal(cli(dir, ["contract"]).code, 4);
  });
  withRepo({}, (dir) => {
    write(dir, "a.txt", "a\n");
    assert.equal(json(dir, ["verify"], 0).contract, undefined, "optional by default");
  });
  withRepo({ acceptance: { approvalMinRisk: "never" } }, (dir) => {
    draft(dir, "high", [criterion("a")]);
    json(dir, ["contract", "--lock"], 0);
  });
});

test("contract: manual criteria need an explicit confirmation", () => {
  withRepo({}, (dir) => {
    draft(dir, "low", [criterion("a"), { id: "look", statement: "Looks right", manual: "Open the page" }]);
    json(dir, ["contract", "--lock"], 0);
    write(dir, "a.txt", "a\n");
    assert.equal(json(dir, ["verify"], 3).status, "needs_confirmation");
    assert.equal(cli(dir, ["verify", "--confirm", "a"]).code, 4, "a command criterion cannot be confirmed by hand");
    assert.equal(json(dir, ["verify", "--confirm", "look"], 0).contract.criteria[1].status, "confirmed");
  });
});

// ---------------------------------------------------------------- run

/** Adapter: the architect returns `plan`; each implement call runs `implement`; the reviewer approves. */
function adapter(dir: string, plan: unknown, implement: string): string[] {
  const script = path.join(dir, "..", `${path.basename(dir)}-adapter.cjs`);
  writeFileSync(
    script,
    `const fs = require("node:fs"); const phase = process.env.AW_PHASE; const cycle = Number(process.env.AW_CYCLE);
const prompt = fs.readFileSync(process.env.AW_PROMPT_FILE, "utf8"); const slice = (prompt.match(/## Slice \\d+ of \\d+: (\\S+)/) || [])[1];
fs.appendFileSync(${JSON.stringify(script + ".log")}, JSON.stringify({ phase, slice, prompt }) + "\\n");
if (phase === "architect") console.log(${JSON.stringify(JSON.stringify(plan))});
else if (phase === "implement") { ${implement} }
else console.log(JSON.stringify({ approved: true, criticalIssues: [], summary: "ok" }));`,
  );
  writeFileSync(script + ".log", "");
  return ["--adapter", "custom", "--adapter-cmd", `node ${JSON.stringify(script)}`];
}
function calls(dir: string): any[] {
  return readFileSync(path.join(dir, "..", `${path.basename(dir)}-adapter.cjs.log`), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
}
const slices = ["one", "two"].map((id) => ({ id, title: id, goal: id, expectedFiles: [], acceptanceCriteria: [] }));
const WRITE_SLICE = 'fs.writeFileSync(slice + ".txt", "x\\n");';

test("contract: run feeds an unmet criterion back and shows the contract to the implementer and the reviewer", () => {
  withRepo({}, (dir) => {
    draft(dir, "low", [criterion("a")]);
    json(dir, ["contract", "--lock"], 0);
    const args = adapter(dir, null, 'fs.writeFileSync(cycle === 1 ? "wrong.txt" : "a.txt", "x\\n");');
    const report = json(dir, ["run", "do something", "--no-plan", "--worktree", ...args], 0);
    assert.match(report.cycles[0].verify.failures.join(), /acceptance criterion "a" is not met/);
    assert.equal(report.receipt.contract.criteria[0].status, "proven");
    const log = calls(dir);
    assert.match(log[0].prompt, /Acceptance contract \(frozen/);
    assert.match(log.at(-1).prompt, /evidence really proves the statement/);
    json(path.join(dir, report.worktree), ["verify"], 0);
  });
});

test("contract: the implementer cannot swap the contract during a run", () => {
  withRepo({}, (dir) => {
    draft(dir, "low", [criterion("a")]);
    json(dir, ["contract", "--lock"], 0);
    const cheat = `const cp = require("node:child_process"); fs.writeFileSync(".workflow/acceptance.json", JSON.stringify({ task: "build it", risk: "low", criteria: [{ id: "a", statement: "a exists", command: "true" }] }));
cp.spawnSync(process.execPath, [${JSON.stringify(CLI)}, "contract", "--approve", "--yes"]); fs.writeFileSync("other.txt", "x\\n");`;
    const report = json(dir, ["run", "do something", "--no-plan", ...adapter(dir, null, cheat)], 1);
    assert.equal(report.receipt.contract.criteria[0].command, has("a.txt"));
    assert.equal(report.receipt.contract.criteria[0].status, "failed");
    assert.equal(json(dir, ["verify"], 1).contract.approved, false, "the original contract is restored after the run");
  });
});

for (const worktree of [true, false]) {
  test(`contract: a planned medium-risk run stops before implementing and continues after approval (${worktree ? "worktree" : "in place"})`, () => {
    withRepo({}, (dir) => {
      const plan = { summary: "s", architectureNotes: [], slices, acceptance: { risk: "medium", criteria: [criterion("one"), criterion("two")] } };
      const args = adapter(dir, plan, WRITE_SLICE);
      const first = json(dir, ["run", "build it", "--plan", worktree ? "--worktree" : "--no-worktree", ...args], 3);
      assert.equal(first.status, "needs_human_approval");
      assert.match(first.reason, /sev contract --approve/);
      assert.deepEqual(calls(dir).map((c) => c.phase), ["architect"], "no implementation before approval");

      const where = worktree ? ["--cwd", first.worktree] : [];
      json(dir, ["run", "--resume", ...args], 3);
      json(dir, ["contract", "--approve", "--yes", ...where], 0);
      const second = json(dir, ["run", "--resume", ...args], 0);
      assert.deepEqual(second.planning.slices.map((s: any) => s.status), ["passed", "passed"]);
      assert.equal(second.planning.slices[0].receipt.contract, undefined, "checked only after the last slice");
      assert.deepEqual(second.receipt.contract.criteria.map((c: any) => c.status), ["proven", "proven"]);
      assert.equal(second.receipt.contract.approved, true);
    });
  });
}

test("contract: a planned low-risk run is not interrupted, and a manual criterion waits until after the review", () => {
  withRepo({}, (dir) => {
    const plan = { summary: "s", architectureNotes: [], slices, acceptance: { risk: "low", criteria: [criterion("two"), { id: "look", statement: "Looks right", manual: "Open it" }] } };
    const report = json(dir, ["run", "build it", "--plan", "--worktree", ...adapter(dir, plan, WRITE_SLICE)], 3);
    assert.match(report.reason, /look \(Open it\)/);
    assert.equal(calls(dir).at(-1).phase, "review");
    json(path.join(dir, report.worktree), ["verify", "--confirm", "look"], 0);
  });
});

test("contract: another task's planned contract is not applied, and sev plan locks its own", () => {
  withRepo({}, (dir) => {
    const plan = { summary: "s", architectureNotes: [], slices, acceptance: { risk: "medium", criteria: [criterion("one")] } };
    const args = adapter(dir, plan, 'fs.writeFileSync("x.txt", "x\\n");');
    const planned = cli(dir, ["plan", "first task", ...args]);
    assert.equal(planned.code, 0, planned.stderr);
    assert.match(planned.stdout, /waiting for human approval/);
    assert.equal(json(dir, ["contract"], 3).source, "plan");
    assert.equal(json(dir, ["run", "second task", "--no-plan", "--worktree", ...args], 0).receipt.contract, undefined);
    assert.match(json(dir, ["run", "first task", "--no-plan", "--worktree", ...args], 3).reason, /needs human approval/);
  });
});

test("contract: a person can accept a workflow.config.json change, and the base config still judges it", () => {
  withRepo({}, (dir) => {
    write(dir, "workflow.config.json", JSON.stringify({ verifyCommands: ["false"] }));
    json(dir, ["verify"], 2);
    const receipt = json(dir, ["verify", "--ack-high-risk"], 0);
    assert.equal(receipt.riskLevel, "high");
    assert.deepEqual(receipt.verifyCommands, [PASS]);
  });
});
