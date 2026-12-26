import { spawnSync } from "node:child_process";
import type { NotifyMode } from "./config.js";

export interface NotificationPayload {
  runId: string;
  status: string;
  task: string;
  branch: string | null;
  durationMs: number;
  cyclesUsed: number;
  prUrl: string | null;
}

export interface NotificationResult {
  mode: NotifyMode;
  status: "sent" | "failed" | "skipped";
  detail: string;
}

function osaQuote(text: string): string {
  return '"' + text.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

function notifyOs(payload: NotificationPayload): NotificationResult {
  const title = "sev";
  const body = `${payload.status}: ${payload.task}`.slice(0, 200);
  if (process.platform === "darwin") {
    const res = spawnSync("osascript", ["-e", `display notification ${osaQuote(body)} with title ${osaQuote(title)}`], { encoding: "utf8", timeout: 10000 });
    if (res.error || res.status !== 0) return { mode: "os", status: "failed", detail: `osascript unavailable or failed: ${res.error?.message ?? res.stderr?.trim() ?? "exit " + res.status}` };
    return { mode: "os", status: "sent", detail: "macOS notification sent" };
  }
  if (process.platform === "linux") {
    const res = spawnSync("notify-send", [title, body], { encoding: "utf8", timeout: 10000 });
    if (res.error || res.status !== 0) return { mode: "os", status: "failed", detail: `notify-send unavailable or failed: ${res.error?.message ?? res.stderr?.trim() ?? "exit " + res.status}` };
    return { mode: "os", status: "sent", detail: "desktop notification sent" };
  }
  return { mode: "os", status: "skipped", detail: `OS notifications are not supported on ${process.platform}` };
}

/** POST the payload with fetch in a child Node process (keeps the CLI synchronous). Never throws. */
function notifyWebhook(url: string, payload: NotificationPayload): NotificationResult {
  const script = `
const url = process.argv[1];
const body = process.argv[2];
fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body, signal: AbortSignal.timeout(10000) })
  .then((res) => { console.log(String(res.status)); process.exit(res.ok ? 0 : 1); })
  .catch((err) => { console.log("error: " + (err && err.message ? err.message : String(err))); process.exit(1); });
`;
  const res = spawnSync(process.execPath, ["-e", script, url, JSON.stringify(payload)], { encoding: "utf8", timeout: 15000 });
  const out = (res.stdout ?? "").trim();
  if (res.status === 0) return { mode: "webhook", status: "sent", detail: `webhook responded HTTP ${out}` };
  return { mode: "webhook", status: "failed", detail: `webhook failed: ${out || res.error?.message || "exit " + res.status}` };
}

/** Best-effort completion notification. Never throws and never changes the run outcome. */
export function notifyCompletion(mode: NotifyMode, webhookUrl: string | undefined, payload: NotificationPayload): NotificationResult {
  try {
    if (mode === "none") return { mode, status: "skipped", detail: "notifications disabled" };
    if (mode === "os") return notifyOs(payload);
    if (!webhookUrl) return { mode, status: "skipped", detail: "webhook notification requested but no URL configured (--notify-url or execution.notifyWebhookUrl)" };
    return notifyWebhook(webhookUrl, payload);
  } catch (err) {
    return { mode, status: "failed", detail: `notification error: ${(err as Error).message}` };
  }
}
