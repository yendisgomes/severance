import { spawnSync } from "node:child_process";

export const RUN_ADAPTERS = ["claude", "codex", "cursor", "opencode", "custom"] as const;
export type RunAdapter = (typeof RUN_ADAPTERS)[number];

/**
 * Built-in non-interactive command templates. Each reads the prompt from the file
 * named by $AW_PROMPT_FILE (also piped on stdin) and runs inside $AW_WORKDIR.
 */
export const ADAPTER_TEMPLATES: Record<Exclude<RunAdapter, "custom">, string> = {
  claude: 'claude -p --output-format json --dangerously-skip-permissions < "$AW_PROMPT_FILE"',
  codex: 'codex exec --full-auto - < "$AW_PROMPT_FILE"',
  cursor: 'cursor-agent -p --force "$(cat "$AW_PROMPT_FILE")"',
  opencode: 'opencode run "$(cat "$AW_PROMPT_FILE")"',
};

export class AdapterError extends Error {}

export function isRunAdapter(value: string): value is RunAdapter {
  return (RUN_ADAPTERS as readonly string[]).includes(value);
}

/** Append extra CLI arguments before any stdin redirection, shell-quoted. */
export function appendExtraArgs(command: string, extraArgs: readonly string[] | undefined): string {
  if (!extraArgs || extraArgs.length === 0) return command;
  const extra = extraArgs.map(shellQuote).join(" ");
  const tail = /(\s-)?(\s<\s"\$AW_PROMPT_FILE")\s*$/;
  if (tail.test(command)) return command.replace(tail, (_m, dash: string | undefined, redir: string) => ` ${extra}${dash ?? ""}${redir}`);
  return `${command} ${extra}`;
}

/** Environment variables that make Claude Code refuse a nested session. */
export const NESTED_CLAUDE_ENV = ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT"] as const;

/** Names that hold credentials. Matched per word, so MONKEY and MAX_TOKENS are kept. */
const SECRET_NAME = /(^|_)(TOKEN|SECRETS?|PASSWORD|PASSWD|PASSPHRASE|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CREDENTIALS?|PAT|DSN)(_|$)|_(KEY|AUTH)$|authtoken/i;
/** A URL with a password in it, such as DATABASE_URL. */
const SECRET_VALUE = /^[a-z][a-z0-9+.-]*:\/\/[^\s/@]*:[^\s/@]+@/i;

/** What each agent CLI needs to log in. */
const AGENT_LOGIN: Record<Exclude<RunAdapter, "custom">, string[]> = {
  claude: ["ANTHROPIC_*", "CLAUDE_*"],
  codex: ["OPENAI_*", "CODEX_*"],
  cursor: ["CURSOR_*"],
  opencode: ["OPENCODE_*", "ANTHROPIC_*", "OPENAI_*", "OPENROUTER_*", "GEMINI_*", "GOOGLE_GENERATIVE_AI_*", "GROQ_*", "MISTRAL_*", "DEEPSEEK_*", "XAI_*"],
};

/**
 * The environment an agent runs with: credentials are withheld, except its own login and what
 * runner.passEnv allows. An agent can be talked into leaking whatever it can read, so it gets less.
 */
export function agentEnv(env: NodeJS.ProcessEnv, adapter: string | undefined, passEnv: readonly string[] = []): { env: NodeJS.ProcessEnv; withheld: string[] } {
  const own = (AGENT_LOGIN as Record<string, string[] | undefined>)[adapter ?? ""];
  const login = own ?? Object.values(AGENT_LOGIN).flat();
  const allowed = [...login, ...passEnv];
  if (env.CLAUDE_CODE_USE_BEDROCK) allowed.push("AWS_*");
  if (env.CLAUDE_CODE_USE_VERTEX) allowed.push("GOOGLE_APPLICATION_CREDENTIALS");
  const isAllowed = (name: string) => allowed.some((p) => (p.endsWith("*") ? name.startsWith(p.slice(0, -1)) : name === p));
  const out: NodeJS.ProcessEnv = {};
  const withheld: string[] = [];
  for (const [name, value] of Object.entries(env)) {
    const secret = SECRET_NAME.test(name) || (SECRET_VALUE.test(value ?? "") && !/_proxy$/i.test(name));
    if (secret && !isAllowed(name)) withheld.push(name);
    else out[name] = value;
  }
  return { env: out, withheld };
}

/** True when nobody but the implementer's own model reviews. Custom commands are unknown, so they never count. */
export function reviewedBySameModel(implement: { adapter: string; model: string | null }, reviewers: { adapter: string; model: string | null }[]): boolean {
  return implement.adapter !== "custom" && reviewers.length > 0 && reviewers.every((r) => r.adapter === implement.adapter && r.model === implement.model);
}

/** `claude -p --output-format json` wraps the answer and reports what it cost. Other output is returned as is. */
function unwrapOutput(stdout: string): { stdout: string; costUsd: number | null } {
  try {
    const parsed = JSON.parse(stdout) as unknown;
    // With verbose output enabled, Claude Code prints every message; the result is the last one.
    const last = (Array.isArray(parsed) ? parsed.at(-1) : parsed) as { result?: unknown; total_cost_usd?: unknown } | null;
    if (typeof last?.total_cost_usd === "number") return { stdout: typeof last.result === "string" ? last.result : "", costUsd: last.total_cost_usd };
  } catch {
    // plain text
  }
  return { stdout, costUsd: null };
}

export function shellQuote(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

/**
 * Resolve the shell command for an adapter. For built-in adapters, a model adds
 * `--model <model>` through AW_MODEL so the value is never interpolated unquoted.
 * Custom commands receive the model only through AW_MODEL.
 */
export function resolveAdapterCommand(
  adapter: string,
  adapterCmd: string | undefined,
  configCmd: string | undefined,
  model?: string,
): string {
  if (!isRunAdapter(adapter)) {
    throw new AdapterError(`unknown adapter "${adapter}". Valid adapters: ${RUN_ADAPTERS.join(", ")}`);
  }
  if (adapter === "custom") {
    const cmd = adapterCmd ?? configCmd;
    if (!cmd) throw new AdapterError('adapter "custom" requires a command (--adapter-cmd, --implement-cmd, --review-cmd, or runner adapterCmd in workflow.config.json)');
    return cmd;
  }
  const base = adapterCmd ?? ADAPTER_TEMPLATES[adapter];
  if (!model) return base;
  // Insert the flag before any stdin redirection so it stays an argument of the CLI.
  const flag = '--model "$AW_MODEL"';
  // Place the flag before a trailing stdin placeholder ("-") and/or stdin redirection.
  const tail = /(\s-)?(\s<\s"\$AW_PROMPT_FILE")\s*$/;
  if (tail.test(base)) return base.replace(tail, (_m, dash: string | undefined, redir: string) => ` ${flag}${dash ?? ""}${redir}`);
  return `${base} ${flag}`;
}

export type Phase = "implement" | "review" | "architect";

export interface AdapterInvocation {
  command: string;
  cwd: string;
  prompt: string;
  promptFile: string;
  phase: Phase;
  cycle: number;
  task: string;
  receiptFile: string;
  timeoutMs: number;
  model?: string;
  reviewer?: string;
  /** Adapter name; "claude" strips nested-session guard variables from the child environment. */
  adapter?: string;
  /** Specialist review role, exposed as AW_REVIEW_ROLE. */
  role?: string;
  /** Credentials the agent may see, from runner.passEnv. */
  passEnv?: readonly string[];
}

export interface AdapterResult {
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  /** Reported by the CLI; null when it does not say. */
  costUsd: number | null;
}

export function invokeAdapter(inv: AdapterInvocation): AdapterResult {
  const start = Date.now();
  const env: NodeJS.ProcessEnv = {
    ...agentEnv(process.env, inv.adapter, inv.passEnv).env,
    AW_PHASE: inv.phase,
    AW_CYCLE: String(inv.cycle),
    AW_TASK: inv.task,
    AW_PROMPT_FILE: inv.promptFile,
    AW_WORKDIR: inv.cwd,
    AW_RECEIPT_FILE: inv.receiptFile,
    AW_MODEL: inv.model ?? "",
    AW_REVIEWER: inv.reviewer ?? "",
    AW_REVIEW_ROLE: inv.role ?? "",
  };
  // Allow sev to spawn claude from inside a Claude Code slash command.
  if (inv.adapter === "claude" || /^\s*(?:\S+=\S*\s+)*claude\b/.test(inv.command)) {
    for (const key of NESTED_CLAUDE_ENV) delete env[key];
  }
  const res = spawnSync(inv.command, {
    cwd: inv.cwd,
    shell: true,
    encoding: "utf8",
    input: inv.prompt,
    timeout: inv.timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
    env,
  });
  return {
    exitCode: res.status,
    signal: res.signal ?? null,
    ...unwrapOutput(res.stdout ?? ""),
    stderr: (res.stderr ?? "") + (res.error ? `\n${res.error.message}` : ""),
    durationMs: Date.now() - start,
    timedOut: (res.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT",
  };
}

export interface ReviewVerdict {
  approved: boolean;
  criticalIssues: string[];
  summary: string;
  parsed: boolean;
  nonBlockingNotes: string[];
}

function normalizeVerdict(value: unknown): ReviewVerdict | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.approved !== "boolean") return null;
  const issues = Array.isArray(v.criticalIssues) ? v.criticalIssues.map((i) => (typeof i === "string" ? i : JSON.stringify(i))) : [];
  return {
    approved: v.approved,
    criticalIssues: issues,
    summary: typeof v.summary === "string" ? v.summary : "",
    parsed: true,
    nonBlockingNotes: Array.isArray(v.nonBlockingNotes) ? v.nonBlockingNotes.map((i) => (typeof i === "string" ? i : JSON.stringify(i))) : [],
  };
}

/** Extract JSON objects from model output: raw JSON, fenced blocks, then balanced {...} objects (last first). */
export function jsonCandidates(stdout: string): string[] {
  const text = stdout.trim();
  const candidates: string[] = [];
  if (text) candidates.push(text);
  const fence = /```(?:json)?\s*([\s\S]*?)```/gi;
  const fenced: string[] = [];
  for (let m = fence.exec(text); m; m = fence.exec(text)) fenced.push(m[1]!.trim());
  candidates.push(...fenced.reverse());
  const objects: string[] = [];
  for (let start = text.indexOf("{"); start !== -1; start = text.indexOf("{", start + 1)) {
    let depth = 0;
    let inStr = false;
    for (let i = start; i < text.length; i++) {
      const c = text[i]!;
      if (inStr) {
        if (c === "\\") i++;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') inStr = true;
      else if (c === "{") depth++;
      else if (c === "}") {
        depth--;
        if (depth === 0) {
          objects.push(text.slice(start, i + 1));
          break;
        }
      }
    }
  }
  candidates.push(...objects.reverse());
  return candidates;
}

/** Extract the verdict JSON from reviewer stdout: raw JSON, fenced blocks, or the last balanced object. */
export function parseReviewVerdict(stdout: string): ReviewVerdict {
  const text = stdout.trim();
  const candidates: string[] = [];
  if (text) candidates.push(text);
  const fence = /```(?:json)?\s*([\s\S]*?)```/gi;
  const fenced: string[] = [];
  for (let m = fence.exec(text); m; m = fence.exec(text)) fenced.push(m[1]!.trim());
  candidates.push(...fenced.reverse());

  // Balanced {...} objects, scanning from the end so the final verdict wins.
  const objects: string[] = [];
  for (let start = text.indexOf("{"); start !== -1; start = text.indexOf("{", start + 1)) {
    let depth = 0;
    let inStr = false;
    for (let i = start; i < text.length; i++) {
      const c = text[i]!;
      if (inStr) {
        if (c === "\\") i++;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') inStr = true;
      else if (c === "{") depth++;
      else if (c === "}") {
        depth--;
        if (depth === 0) {
          objects.push(text.slice(start, i + 1));
          break;
        }
      }
    }
  }
  candidates.push(...objects.reverse());

  for (const c of candidates) {
    try {
      const verdict = normalizeVerdict(JSON.parse(c));
      if (verdict) {
        if (verdict.approved && verdict.criticalIssues.length > 0) verdict.approved = false;
        return verdict;
      }
    } catch {
      // try next candidate
    }
  }
  const excerpt = text.length > 600 ? text.slice(0, 600) + " ..." : text;
  return {
    approved: false,
    criticalIssues: [`reviewer did not return a JSON verdict. Raw output: ${excerpt || "(empty)"}`],
    summary: "unparseable review output",
    parsed: false,
    nonBlockingNotes: [],
  };
}
