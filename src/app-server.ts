import { type ChildProcess } from "node:child_process";
import os from "node:os";
import { createInterface } from "node:readline";
import { childEnv, killChild, spawnExecutable } from "./util.js";

/**
 * A minimal client for `codex app-server`, Codex's own JSON-RPC interface over
 * stdio (the protocol the Codex IDE extension and desktop app use). Session
 * listing, history and quota go through it rather than through Codex's
 * on-disk files: most threads now keep their history in Codex's SQLite store,
 * and the server is the supported reader of both formats.
 *
 * One server process is started on demand and shared by concurrent requests.
 * It exits after a short idle period so a quiet Worker holds no Codex process.
 */

export interface AppServerOptions {
  /** Codex executable, default `codex`. */
  command?: string;
  /** Extra arguments placed before `app-server` (tests use this for a fake server). */
  prefixArgs?: string[];
  cwd?: string;
  requestTimeoutMs?: number;
  idleMs?: number;
}

export type NotificationListener = (method: string, params: unknown) => void;
export type ServerRequestHandler = (method: string, params: unknown) => Promise<unknown> | unknown;
export type ExitListener = (error: Error) => void;

export interface AppServer {
  request<T>(method: string, params?: unknown): Promise<T>;
  onNotification(listener: NotificationListener): () => void;
  onServerRequest(handler: ServerRequestHandler | null): void;
  onExit(listener: ExitListener): () => void;
  /** True while a server process is (believed to be) running. */
  isAlive(): boolean;
  /** Stop the process; resolves once it has exited. */
  close(): Promise<void>;
}

export class AppServerError extends Error {
  constructor(message: string, readonly code?: number) {
    super(message);
  }
}

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}

const CLIENT_INFO = { name: "superagent_worker", title: "Superagent Worker", version: "0.1.0" };

export function createAppServer(options: AppServerOptions = {}): AppServer {
  const command = options.command ?? "codex";
  const requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
  const idleMs = options.idleMs ?? 30_000;
  let child: ChildProcess | null = null;
  let ready: Promise<void> | null = null;
  let nextId = 0;
  const pending = new Map<number, Pending>();
  const listeners = new Set<NotificationListener>();
  const exitListeners = new Set<ExitListener>();
  let serverRequestHandler: ServerRequestHandler | null = null;
  let idleTimer: NodeJS.Timeout | undefined;
  let stderr = "";

  const failAll = (error: Error) => {
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      pending.delete(id);
      entry.reject(error);
    }
  };

  const send = (message: object) => {
    if (child?.stdin?.writable) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    }
  };

  const call = (method: string, params: unknown): Promise<unknown> => new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new AppServerError(`codex app-server: ${method} timed out`));
    }, requestTimeoutMs);
    timer.unref();
    pending.set(id, { resolve, reject, timer });
    send({ id, method, ...(params !== undefined && { params }) });
  });

  const handleLine = (line: string) => {
    let message: { id?: unknown; method?: unknown; params?: unknown; result?: unknown; error?: { code?: number; message?: string } };
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof message.id === "number" && message.method === undefined) {
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) {
        entry.reject(new AppServerError(message.error.message ?? "codex app-server error", message.error.code));
      } else {
        entry.resolve(message.result);
      }
      return;
    }
    if (message.id !== undefined && typeof message.method === "string") {
      if (serverRequestHandler) {
        Promise.resolve(serverRequestHandler(message.method, message.params)).then(
          result => send({ id: message.id, result: result ?? {} }),
          err => send({ id: message.id, error: { code: -32601, message: err instanceof Error ? err.message : String(err) } }),
        );
      } else {
        send({ id: message.id, error: { code: -32601, message: "not supported by this client" } });
      }
      return;
    }
    if (message.id === undefined && typeof message.method === "string") {
      for (const listener of listeners) {
        try {
          listener(message.method, message.params);
        } catch {
          // isolate listener errors
        }
      }
    }
  };

  const start = (): Promise<void> => {
    stderr = "";
    const proc = spawnExecutable(command, [...(options.prefixArgs ?? []), "app-server", "--listen", "stdio://"], {
      cwd: options.cwd ?? os.homedir(),
      env: childEnv(),
      stdio: ["pipe", "pipe", "pipe"],
      ...(process.platform !== "win32" ? { detached: true } : {}),
    });
    child = proc;
    proc.stdin?.on("error", () => {});
    proc.stderr?.setEncoding("utf8");
    proc.stderr?.on("data", (chunk: string) => {
      if (stderr.length < 8192) stderr += chunk.slice(0, 8192 - stderr.length);
    });
    createInterface({ input: proc.stdout! }).on("line", handleLine);
    const onGone = (error: Error) => {
      if (child === proc) {
        child = null;
        ready = null;
      }
      failAll(error);
      for (const listener of exitListeners) {
        try {
          listener(error);
        } catch {
          // isolate listener errors
        }
      }
    };
    proc.once("error", cause => onGone(new AppServerError(`failed to start codex app-server: ${cause.message}`)));
    proc.once("exit", (code, signal) => {
      const detail = stderr.trim();
      onGone(new AppServerError(`codex app-server exited (${code ?? signal})${detail ? `: ${detail}` : ""}`));
    });
    return (async () => {
      // experimentalApi opts into experimental methods/fields, which the
      // schema marks item/tool/requestUserInput as. It adds no other
      // behaviour this client depends on.
      await call("initialize", { clientInfo: CLIENT_INFO, capabilities: { experimentalApi: true, requestAttestation: false } });
      send({ method: "initialized" });
    })();
  };

  const touch = () => {
    if (idleMs <= 0) return;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (pending.size === 0) void close();
      else touch();
    }, idleMs);
    idleTimer.unref();
  };

  function close(): Promise<void> {
    clearTimeout(idleTimer);
    const proc = child;
    child = null;
    ready = null;
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve();
    const exited = new Promise<void>(resolve => {
      proc.once("exit", () => resolve());
      proc.once("error", () => resolve());
    });
    proc.stdin?.end();
    killChild(proc, "SIGTERM");
    const force = setTimeout(() => killChild(proc, "SIGKILL"), 3_000);
    force.unref();
    return exited.finally(() => clearTimeout(force));
  }

  return {
    async request<T>(method: string, params?: unknown): Promise<T> {
      touch();
      if (!ready) {
        ready = start();
        ready.catch(() => close());
      }
      await ready;
      try {
        return await call(method, params) as T;
      } finally {
        touch();
      }
    },
    onNotification(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    onServerRequest(handler) {
      serverRequestHandler = handler;
    },
    onExit(listener) {
      exitListeners.add(listener);
      return () => { exitListeners.delete(listener); };
    },
    isAlive() {
      return child !== null;
    },
    close,
  };
}
