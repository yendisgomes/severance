import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, openSync, closeSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import type { E2eConfig } from "./config.js";
import { matchesAny } from "./glob.js";
import type { FileChange } from "./git.js";
import { runCommand, type CommandResult } from "./verify.js";

export interface E2eResult {
  ran: boolean;
  skippedReason: string | null;
  server: { command: string; started: boolean; ready: boolean | null; readyUrl: string | null; waitMs: number; stopped: boolean; log: string | null } | null;
  commands: CommandResult[];
  screenshotPath: string | null;
  previewUrl: string | null;
  ok: boolean;
}

export function e2eApplies(cfg: E2eConfig | undefined, files: FileChange[]): { applies: boolean; reason: string | null } {
  if (!cfg || cfg.commands.length === 0) return { applies: false, reason: "no e2e.commands configured" };
  if (cfg.runWhenPathsMatch.length === 0) return { applies: true, reason: null };
  const hit = files.some((f) => matchesAny(f.path, cfg.runWhenPathsMatch) || (f.oldPath ? matchesAny(f.oldPath, cfg.runWhenPathsMatch) : null));
  return hit ? { applies: true, reason: null } : { applies: false, reason: "no changed file matches e2e.runWhenPathsMatch" };
}

/** Poll a URL with fetch until it answers with a 2xx-4xx status, or timeout. Runs in a child Node process so verify stays synchronous. */
function waitForReady(url: string, timeoutMs: number): { ready: boolean; waitMs: number } {
  const script = `
const url = process.argv[1];
const deadline = Date.now() + Number(process.argv[2]);
(async () => {
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(2000) });
      if (res.status >= 200 && res.status < 500) process.exit(0);
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  process.exit(1);
})();
`;
  const start = Date.now();
  const res = spawnSync(process.execPath, ["-e", script, url, String(timeoutMs)], { encoding: "utf8", timeout: timeoutMs + 10000 });
  return { ready: res.status === 0, waitMs: Date.now() - start };
}

/**
 * True when the process group still has a live (non-zombie) member. While verify blocks the
 * event loop, exited children are not reaped and stay as zombies, which still answer kill(pid, 0).
 */
function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
  } catch {
    return false;
  }
  if (process.platform === "linux") {
    let sawMember = false;
    for (const name of readdirSyncSafe("/proc")) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const stat = readFileSync(`/proc/${name}/stat`, "utf8");
        const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        const state = rest[0];
        const pgrp = Number(rest[2]);
        if (pgrp === pgid) {
          sawMember = true;
          if (state !== "Z" && state !== "X") return true;
        }
      } catch {
        // process vanished
      }
    }
    return false && sawMember;
  }
  const ps = spawnSync("ps", ["-o", "stat=", "-g", String(pgid)], { encoding: "utf8" });
  if (ps.error || ps.status === null) return true;
  const states = (ps.stdout ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
  return states.some((st) => !st.startsWith("Z"));
}

function readdirSyncSafe(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // already gone
    }
  }
}

function sleepMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Stop the spawned server and its process group (SIGTERM, then SIGKILL). */
function stopServer(child: ChildProcess): boolean {
  if (!child.pid) return true;
  signalGroup(child, "SIGTERM");
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && groupAlive(child.pid)) sleepMs(50);
  if (groupAlive(child.pid)) {
    signalGroup(child, "SIGKILL");
    const killDeadline = Date.now() + 2000;
    while (Date.now() < killDeadline && groupAlive(child.pid)) sleepMs(50);
  }
  return !groupAlive(child.pid);
}

function tail(file: string, limit = 2000): string {
  try {
    const text = readFileSync(file, "utf8");
    return text.length > limit ? text.slice(-limit) : text;
  } catch {
    return "";
  }
}

export function runE2e(root: string, cfg: E2eConfig | undefined, files: FileChange[]): E2eResult | null {
  if (!cfg) return null;
  const gate = e2eApplies(cfg, files);
  if (!gate.applies) {
    return { ran: false, skippedReason: gate.reason, server: null, commands: [], screenshotPath: null, previewUrl: null, ok: true };
  }
  const result: E2eResult = { ran: true, skippedReason: null, server: null, commands: [], screenshotPath: null, previewUrl: cfg.previewUrl ?? null, ok: true };
  let child: ChildProcess | null = null;
  let logFd: number | null = null;
  const logRel = ".workflow/e2e-server.log";
  try {
    if (cfg.startServerCommand) {
      mkdirSync(path.join(root, ".workflow"), { recursive: true });
      logFd = openSync(path.join(root, logRel), "w");
      child = spawn(cfg.startServerCommand, { cwd: root, shell: true, detached: true, stdio: ["ignore", logFd, logFd] });
      result.server = { command: cfg.startServerCommand, started: true, ready: null, readyUrl: cfg.readyUrl ?? null, waitMs: 0, stopped: false, log: logRel };
      child.on("error", () => {
        if (result.server) result.server.started = false;
      });
    }
    if (cfg.readyUrl) {
      const ready = waitForReady(cfg.readyUrl, cfg.readyTimeoutMs);
      if (result.server) {
        result.server.ready = ready.ready;
        result.server.waitMs = ready.waitMs;
      }
      if (!ready.ready) {
        result.ok = false;
        result.commands.push({
          command: `(e2e) wait for ${cfg.readyUrl}`,
          exitCode: 1,
          signal: null,
          durationMs: ready.waitMs,
          stdout: "",
          stderr: `server not ready within ${cfg.readyTimeoutMs}ms` + (child ? `\n${tail(path.join(root, logRel))}` : ""),
          truncated: false,
          timedOut: true,
        });
        return result;
      }
    }
    for (const cmd of cfg.commands) {
      const r = runCommand(root, cmd);
      result.commands.push({ ...r, command: `(e2e) ${cmd}` });
      if (r.exitCode !== 0) {
        result.ok = false;
        break;
      }
    }
    return result;
  } finally {
    if (child) {
      const stopped = stopServer(child);
      if (result.server) result.server.stopped = stopped;
    }
    if (logFd !== null) {
      try {
        closeSync(logFd);
      } catch {
        // ignore
      }
    }
    if (cfg.screenshotPath) {
      const abs = path.isAbsolute(cfg.screenshotPath) ? cfg.screenshotPath : path.join(root, cfg.screenshotPath);
      try {
        if (existsSync(abs) && statSync(abs).isFile()) result.screenshotPath = cfg.screenshotPath;
      } catch {
        // ignore
      }
    }
  }
}
