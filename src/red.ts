import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { collectChanges, findRepoRoot, headCommit } from "./git.js";

export const RED_PROOF_PATH = ".workflow/red-proof.json";

export interface RedProof {
  timestamp: string;
  head: string | null;
  command: string;
  exitCode: number;
  outputSnippet: string;
  diffHash: string;
}

export class RedError extends Error {}

export function readRedProof(root: string): RedProof | null {
  const file = path.join(root, RED_PROOF_PATH);
  if (!existsSync(file)) return null;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<RedProof>;
    if (typeof raw.command !== "string" || typeof raw.exitCode !== "number" || raw.exitCode === 0 || raw.exitCode === 126 || raw.exitCode === 127) return null;
    return {
      timestamp: typeof raw.timestamp === "string" ? raw.timestamp : "",
      head: typeof raw.head === "string" ? raw.head : null,
      command: raw.command,
      exitCode: raw.exitCode,
      outputSnippet: typeof raw.outputSnippet === "string" ? raw.outputSnippet : "",
      diffHash: typeof raw.diffHash === "string" ? raw.diffHash : "",
    };
  } catch {
    return null;
  }
}

function snippet(text: string, limit = 2000): string {
  if (text.length <= limit) return text;
  return text.slice(0, limit / 2) + `\n... [truncated] ...\n` + text.slice(-limit / 2);
}

export interface RecordRedResult {
  recorded: boolean;
  exitCode: number;
  proof?: RedProof;
  message: string;
  output: string;
}

export function recordRed(cwd: string, command: string): RecordRedResult {
  const root = findRepoRoot(cwd);
  const res = spawnSync(command, {
    cwd: root,
    shell: true,
    encoding: "utf8",
    timeout: 30 * 60 * 1000,
    maxBuffer: 64 * 1024 * 1024,
  });
  const output = snippet(`${res.stdout ?? ""}${res.stderr ?? ""}${res.error ? "\n" + res.error.message : ""}`);
  if (res.status === 0) {
    return {
      recorded: false,
      exitCode: 1,
      message: `red proof must fail first, but \`${command}\` exited 0. Write a test or reproduction that fails for the intended reason, then record it.`,
      output,
    };
  }
  if (res.status === null) {
    return {
      recorded: false,
      exitCode: 1,
      message: `\`${command}\` did not exit normally${res.signal ? ` (signal ${res.signal})` : ""}; cannot record a red proof.`,
      output,
    };
  }
  if (res.status === 126 || res.status === 127) {
    const why = res.status === 127 ? "command not found" : "command not executable";
    return {
      recorded: false,
      exitCode: 1,
      message: `red proof command did not run a failing test (exit ${res.status}: ${why}): \`${command}\`.`,
      output,
    };
  }
  const proof: RedProof = {
    timestamp: new Date().toISOString(),
    head: headCommit(root),
    command,
    exitCode: res.status,
    outputSnippet: output,
    diffHash: collectChanges(root).diffSha256,
  };
  mkdirSync(path.join(root, ".workflow"), { recursive: true });
  writeFileSync(path.join(root, RED_PROOF_PATH), JSON.stringify(proof, null, 2) + "\n");
  return { recorded: true, exitCode: 0, proof, message: `red proof recorded: \`${command}\` failed with exit ${res.status}`, output };
}
