import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { CONFIG_FILE, loadConfigWithSource } from "./config.js";
import { PLACEHOLDER_COMMAND } from "./detect.js";
import { install } from "./install.js";

export type CheckStatus = "ok" | "warn" | "fail";

export interface DoctorCheck {
  name: string;
  status: CheckStatus;
  detail: string;
}

export interface DoctorResult {
  status: CheckStatus;
  cwd: string;
  checks: DoctorCheck[];
  exitCode: number;
}

export interface DoctorOptions {
  cwd: string;
  home?: string;
}

function probe(cmd: string, args: string[], cwd?: string): { ok: boolean; out: string; missing: boolean } {
  const res = spawnSync(cmd, args, { cwd, encoding: "utf8", timeout: 15000 });
  const missing = (res.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
  return { ok: !res.error && res.status === 0, out: ((res.stdout ?? "") + (res.stderr ?? "")).trim(), missing };
}

function onPath(bin: string): string | null {
  const dirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const exts = process.platform === "win32" ? ["", ".cmd", ".exe", ".bat"] : [""];
  for (const d of dirs) {
    for (const e of exts) {
      const p = path.join(d, bin + e);
      if (existsSync(p)) return p;
    }
  }
  return null;
}

export function doctor(opts: DoctorOptions): DoctorResult {
  const checks: DoctorCheck[] = [];
  const cwd = opts.cwd;

  // Node.js
  const major = Number(process.versions.node.split(".")[0]);
  checks.push({
    name: "node",
    status: major >= 20 ? "ok" : "fail",
    detail: `Node.js ${process.versions.node}${major >= 20 ? "" : " (requires >= 20)"}`,
  });

  // Git
  const gitVersion = probe("git", ["--version"]);
  let repoRoot: string | null = null;
  if (!gitVersion.ok) {
    checks.push({ name: "git", status: "fail", detail: "git is not available on PATH" });
  } else {
    const top = probe("git", ["rev-parse", "--show-toplevel"], cwd);
    if (!top.ok) {
      checks.push({ name: "git", status: "fail", detail: `${gitVersion.out}; ${cwd} is not inside a git repository` });
    } else {
      repoRoot = top.out;
      const head = probe("git", ["rev-parse", "--verify", "-q", "HEAD"], repoRoot);
      checks.push(
        head.ok
          ? { name: "git", status: "ok", detail: `${gitVersion.out}; repository ${repoRoot} with commits (HEAD ${head.out.slice(0, 10)})` }
          : { name: "git", status: "warn", detail: `${gitVersion.out}; repository ${repoRoot} has no commits yet` },
      );
    }
  }

  // Config
  const root = repoRoot ?? cwd;
  try {
    const { config, source } = loadConfigWithSource(root);
    const cmds = config.verifyCommands;
    const placeholder = cmds.length === 1 && cmds[0] === PLACEHOLDER_COMMAND;
    if (cmds.length === 0 || placeholder) {
      checks.push({
        name: "config",
        status: "warn",
        detail: source === "file" ? `${CONFIG_FILE} loaded but verifyCommands is empty` : `no ${CONFIG_FILE}; no verify commands detected from the stack`,
      });
    } else {
      checks.push({
        name: "config",
        status: "ok",
        detail: `config source: ${source}; verifyCommands ${source === "file" ? "configured" : "detected"}: ${cmds.join(", ")}`,
      });
    }
  } catch (err) {
    checks.push({ name: "config", status: "fail", detail: (err as Error).message });
  }

  // Coding-agent CLIs
  const agents: [string, string[]][] = [
    ["claude", ["claude"]],
    ["codex", ["codex"]],
    ["cursor", ["cursor-agent", "cursor", "agent"]],
    ["opencode", ["opencode"]],
  ];
  const found: string[] = [];
  const missing: string[] = [];
  for (const [name, bins] of agents) {
    const hit = bins.map((b) => [b, onPath(b)] as const).find(([, p]) => p !== null);
    if (hit) found.push(`${name} (${hit[0]})`);
    else missing.push(name);
  }
  checks.push({
    name: "agents",
    status: found.length > 0 ? "ok" : "warn",
    detail:
      found.length > 0
        ? `found: ${found.join(", ")}${missing.length ? `; not found: ${missing.join(", ")}` : ""}`
        : "no coding-agent CLI found (claude, codex, cursor/cursor-agent/agent, opencode); custom adapters via --adapter-cmd still work",
  });

  // gh
  const gh = onPath("gh");
  checks.push(
    gh
      ? { name: "gh", status: "ok", detail: `gh CLI found at ${gh}` }
      : { name: "gh", status: "warn", detail: "gh CLI not found (optional; --open-pr and open-pr need it unless --gh-cmd/AW_GH_CMD is set)" },
  );

  // Global skill install
  try {
    const st = install({ cwd, global: true, home: opts.home, force: false, action: "status" });
    const skills = st.files.filter((f) => f.path.endsWith("skills/severance/SKILL.md"));
    const installed = skills.filter((f) => f.state === "installed");
    const modified = skills.filter((f) => f.state === "modified");
    if (installed.length > 0) {
      checks.push({ name: "global-skill", status: "ok", detail: `orchestrator skill installed for: ${installed.map((f) => f.target).join(", ")}${modified.length ? `; modified: ${modified.map((f) => f.target).join(", ")}` : ""}` });
    } else if (modified.length > 0) {
      checks.push({ name: "global-skill", status: "warn", detail: `orchestrator skill differs from the template for: ${modified.map((f) => f.target).join(", ")}` });
    } else {
      checks.push({ name: "global-skill", status: "warn", detail: `orchestrator skill not installed globally in ${st.root}; run "sev install --global"` });
    }
  } catch (err) {
    checks.push({ name: "global-skill", status: "warn", detail: `could not read global install status: ${(err as Error).message}` });
  }

  const status: CheckStatus = checks.some((c) => c.status === "fail") ? "fail" : checks.some((c) => c.status === "warn") ? "warn" : "ok";
  return { status, cwd, checks, exitCode: status === "fail" ? 1 : 0 };
}

export function formatDoctor(result: DoctorResult): string {
  const lines = [`sev doctor: ${result.status}`];
  for (const c of result.checks) lines.push(`  [${c.status.padEnd(4)}] ${c.name}: ${c.detail}`);
  return lines.join("\n");
}
