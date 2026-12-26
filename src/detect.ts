import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

export interface Detection {
  stacks: string[];
  packageManager: string | null;
  verifyCommands: string[];
}

export const PLACEHOLDER_COMMAND = 'echo "sev: no verification command detected; edit verifyCommands in workflow.config.json" && exit 1';

function exists(dir: string, rel: string): boolean {
  return existsSync(path.join(dir, rel));
}

function detectPackageManager(dir: string): string {
  if (exists(dir, "pnpm-lock.yaml")) return "pnpm";
  if (exists(dir, "yarn.lock")) return "yarn";
  if (exists(dir, "bun.lock") || exists(dir, "bun.lockb")) return "bun";
  if (exists(dir, "package-lock.json")) return "npm";
  try {
    const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")) as { packageManager?: string };
    const pm = pkg.packageManager?.split("@")[0];
    if (pm && ["npm", "pnpm", "yarn", "bun"].includes(pm)) return pm;
  } catch {
    // ignore unreadable package.json
  }
  return "npm";
}

function runScript(pm: string, script: string): string {
  if (pm === "npm") return script === "test" ? "npm test" : `npm run ${script}`;
  if (pm === "yarn") return `yarn ${script}`;
  if (pm === "bun") return `bun run ${script}`;
  return `pnpm ${script}`;
}

export function detectStack(dir: string): Detection {
  const stacks: string[] = [];
  const verifyCommands: string[] = [];
  let packageManager: string | null = null;

  if (exists(dir, "package.json")) {
    packageManager = detectPackageManager(dir);
    let scripts: Record<string, unknown> = {};
    try {
      const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")) as { scripts?: Record<string, unknown> };
      scripts = pkg.scripts ?? {};
    } catch {
      // unreadable package.json: treat as no scripts
    }
    const picked = ["typecheck", "lint", "test", "build"].filter((s) => typeof scripts[s] === "string");
    stacks.push(`node (${packageManager}${picked.length ? `; scripts: ${picked.join(", ")}` : "; no typecheck/lint/test/build scripts"})`);
    for (const s of picked) verifyCommands.push(runScript(packageManager, s));
  }

  const pyproject = exists(dir, "pyproject.toml") ? readFileSync(path.join(dir, "pyproject.toml"), "utf8") : "";
  if (exists(dir, "pytest.ini") || /\[tool\.pytest/.test(pyproject) || exists(dir, "pyproject.toml") || exists(dir, "setup.py") || exists(dir, "requirements.txt")) {
    stacks.push("python");
    verifyCommands.push("pytest");
  }

  if (exists(dir, "go.mod")) {
    stacks.push("go");
    verifyCommands.push("go test ./...");
  }

  if (exists(dir, "Cargo.toml")) {
    stacks.push("rust");
    verifyCommands.push("cargo test");
  }

  if (verifyCommands.length === 0) verifyCommands.push(PLACEHOLDER_COMMAND);
  return { stacks, packageManager, verifyCommands };
}
