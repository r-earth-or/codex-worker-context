import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { accessSync, constants } from "node:fs";
import path from "node:path";

// Codex thread IDs are UUIDv7; the pattern accepts any RFC 4122 layout.
export const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

// Sanitization copied from superagent-core src/shared/diagnostics.ts
// (sanitizeSecrets). The repositories are independent, so the small function
// is duplicated instead of imported across repo boundaries. Keep in sync.
export function sanitizeSecrets(text: string): string {
  for (const [name, value] of Object.entries(process.env)) {
    if (value && value.length >= 12 && /(?:TOKEN|PASSWORD|SECRET|ACCESS_KEY|API_?KEY)$/i.test(name)) {
      text = text.replaceAll(value, () => "[redacted]");
    }
  }
  return text
    .replace(/(\bBearer\s+)[^\s"',;]+/gi, "$1[redacted]")
    .replace(/(\b(?:api[_-]?key|password|passwd|credential|(?:access|refresh|auth|api|bearer|session|secret|client|id|oauth|csrf|worker|cli|web|bot|private|public)[_-]?token|token(?![s\w])|secret)["']?\s*[:=]\s*)("[^"\n]*"|'[^'\n]*'|[^\s&,;}]+)/gi, "$1[redacted]")
    .replace(/\bsk-[A-Za-z0-9_-]{12,}/g, "[redacted]")
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, "$1[redacted]@");
}

/** Case-insensitive PATH lookup (Windows environments often preserve `Path`). */
export function pathEnvValue(env: NodeJS.ProcessEnv): string {
  const entry = Object.entries(env).find(([key]) => key.toLowerCase() === "path");
  return entry?.[1] ?? "";
}

/**
 * Resolve a bare command name on PATH (checking .exe/.cmd/.bat on Windows).
 * Absolute or relative paths are returned unchanged.
 */
export function resolveExecutable(command: string, env: NodeJS.ProcessEnv = process.env): string {
  if (path.isAbsolute(command) || command.includes(path.sep) || command.includes("/")) {
    return command;
  }
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  const mode = process.platform === "win32" ? constants.F_OK : constants.X_OK;
  for (const dir of pathEnvValue(env).split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, command + ext);
      try {
        accessSync(candidate, mode);
        return candidate;
      } catch {
        // keep looking
      }
    }
  }
  return command;
}

/**
 * Spawn an executable, resolving Windows .exe/.cmd/.bat shims and passing
 * shell: true only for .cmd/.bat scripts (Node refuses to spawn them directly).
 */
export function spawnExecutable(command: string, args: string[], options: SpawnOptions): ChildProcess {
  const exe = resolveExecutable(command, options.env ?? process.env);
  if (process.platform === "win32") {
    const hide = options.stdio !== "inherit";
    if (/\.(cmd|bat)$/i.test(exe)) {
      const quoted = exe.includes(" ") ? `"${exe}"` : exe;
      return spawn(quoted, args, { ...options, shell: true, ...(hide && { windowsHide: true }) });
    }
    return spawn(exe, args, { ...options, ...(hide && { windowsHide: true }) });
  }
  return spawn(exe, args, options);
}

/** The worker's own credentials never reach Codex or anything it runs. */
export function childEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("SUPERAGENT_")) delete env[key];
  }
  return env;
}

// On POSIX the child is spawned detached as its own process group leader, so
// a negative-pid kill reaches everything Codex spawned. On Windows, taskkill
// terminates the process tree before falling back to child.kill.
export function killChild(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid) {
    if (process.platform === "win32") {
      try {
        const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
        killer.on("error", () => {});
        killer.unref();
      } catch {
        // Fall through to plain kill below.
      }
    } else {
      try {
        process.kill(-child.pid, signal);
        return;
      } catch {
        // The group is already gone; fall through to the plain kill.
      }
    }
  }
  child.kill(signal);
}

export function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const chars = [...flat];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : flat;
}

/** Cut text at a byte budget without splitting a UTF-8 sequence. */
export function sliceBytes(text: string, budget: number): string {
  if (Buffer.byteLength(text) <= budget) return text;
  const buffer = Buffer.from(text, "utf8");
  let end = budget;
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end -= 1;
  return buffer.subarray(0, end).toString("utf8");
}

/**
 * A TOML basic string for `codex -c key=value`. JSON string escapes are a
 * subset of TOML's; lone surrogates (which TOML rejects) are replaced first.
 */
export function tomlString(value: string): string {
  return JSON.stringify(value.toWellFormed());
}
