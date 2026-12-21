import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import type { AppServer } from "./app-server.js";
import { clip, sanitizeSecrets, sliceBytes, UUID_PATTERN } from "./util.js";

/* ---------- app-server wire types (the subset this plugin reads) ---------- */

interface WireThread {
  id: string;
  forkedFromId: string | null;
  parentThreadId: string | null;
  preview: string;
  ephemeral: boolean;
  modelProvider: string;
  model: string | null;
  createdAt: number;
  updatedAt: number;
  status: { type: string };
  path: string | null;
  cwd: string;
  source: unknown;
  gitInfo: { branch?: string | null; sha?: string | null } | null;
  name: string | null;
}

type WireItem = { type: string; id: string } & Record<string, unknown>;

interface WireTurn {
  id: string;
  items: WireItem[];
  status: string;
  startedAt: number | null;
  completedAt: number | null;
}

interface Page<T> {
  data: T[];
  nextCursor: string | null;
}

/* ---------- public shapes ---------- */

export const SESSION_READ_MAX_BYTES = 64 * 1024;
const TITLE_MAX_CHARS = 80;
const LIST_MAX = 1024;
const TRUNCATION_MARKER = "…[truncated]";

/** Same five fields as the Claude Code plugin, so the Worker's catalog code applies unchanged. */
export interface SessionListEntry {
  sessionId: string;
  updatedAt: string;
  sizeBytes: number;
  title: string | null;
  resumable: boolean;
}

/** Codex-specific thread facts beyond the common list entry. */
export interface CodexThreadSummary extends SessionListEntry {
  /** Codex's own thread name (generated or set by the user). */
  name: string | null;
  preview: string;
  model: string | null;
  modelProvider: string;
  /** cli, vscode (desktop / IDE), exec, appServer. */
  source: string;
  gitBranch: string | null;
  createdAt: string;
  status: string;
}

export interface SessionReadResult {
  sessionId: string;
  workspace: string;
  excerpt: string;
  truncated: boolean;
  /** Item count known so far (exact when not truncated). */
  totalBytes: number;
  servedBytes: number;
  /** Item position this read started from (0 for tail reads). */
  offsetBytes: number;
  /** Item position to continue a forward read from. */
  nextOffsetBytes: number;
  sourceFormat: "codex-thread-items";
  offsetUnit: "items";
  fetchedAt: string;
}

export interface SessionOutline {
  sessionId: string;
  updatedAt: string;
  sizeBytes: number;
  /** Codex's own thread name. */
  aiTitle: string | null;
  firstPrompt: string | null;
  recentPrompts: string[];
  /** Codex compaction items carry no readable summary; always null. */
  compactSummary: null;
  userTurns: number;
  fromCenter: boolean;
  /** Codex thread goal (`/goal`), if one is set. */
  goal: { objective: string; status: string } | null;
  /** The thread this one was forked from (Codex reports it on read, not in lists). */
  forkedFromId: string | null;
}

export interface CodexQuotaWindow {
  usedPercent: number;
  windowMinutes: number | null;
  resetsAt: string | null;
}

export interface CodexQuota {
  /** Metered bucket, e.g. `codex`. Threads on one ChatGPT account share it across devices. */
  limitId: string | null;
  accountId: string | null;
  planType: string | null;
  primary: CodexQuotaWindow | null;
  secondary: CodexQuotaWindow | null;
  credits: { hasCredits: boolean; unlimited: boolean; balance: string | null } | null;
  /** Whether ordinary usage is currently allowed; null when the backend did not say. */
  usageAllowed: boolean | null;
  limitReached: string | null;
  fetchedAt: string;
}

/* ---------- helpers ---------- */

// Threads the user or the center can meaningfully resume: subagent and
// guardian-review threads are internal to Codex and excluded.
const SOURCE_KINDS = ["cli", "vscode", "exec", "appServer"];

function stripExtendedPrefix(p: string): string {
  return process.platform === "win32" && p.startsWith("\\\\?\\") ? p.slice(4) : p;
}

function normWorkspaceKey(p: string): string {
  const clean = stripExtendedPrefix(path.resolve(p));
  return process.platform === "win32" ? clean.toLowerCase() : clean;
}

function sameWorkspacePath(a: string, b: string): boolean {
  return normWorkspaceKey(a) === normWorkspaceKey(b);
}

function cwdFilterFor(cwd: string): string | string[] {
  const clean = stripExtendedPrefix(path.resolve(cwd));
  if (process.platform === "win32" && /^[A-Za-z]:\\/.test(clean)) {
    return [clean, `\\\\?\\${clean}`];
  }
  return clean;
}

export function codexScratchRoot(cwd: string): string | null {
  const clean = stripExtendedPrefix(path.resolve(cwd));
  const match = /^(.+[/\\]Documents[/\\]Codex)[/\\].+$/i.exec(clean);
  return match ? match[1] : null;
}

export function isCodexScratchRoot(cwd: string): boolean {
  return /[/\\]Documents[/\\]Codex$/i.test(stripExtendedPrefix(path.resolve(cwd)));
}

function assertWorkspace(workspace: string): string {
  if (typeof workspace !== "string" || !workspace.trim() || workspace.length > 4096 || workspace.includes("\0")) {
    throw new Error("workspace path is missing or invalid");
  }
  return stripExtendedPrefix(path.resolve(workspace));
}

function assertThreadId(threadId: string): void {
  if (typeof threadId !== "string" || !UUID_PATTERN.test(threadId)) throw new Error("sessionId must be a UUID");
}

const iso = (seconds: number | null | undefined) =>
  typeof seconds === "number" ? new Date(seconds * 1000).toISOString() : null;

function sourceName(source: unknown): string {
  if (typeof source === "string") return source;
  if (source && typeof source === "object") return Object.keys(source)[0] ?? "unknown";
  return "unknown";
}

async function sizeOf(file: string | null): Promise<number> {
  if (!file) return 0;
  try {
    return (await stat(file)).size;
  } catch {
    return 0;
  }
}

function userText(item: WireItem): string {
  if (item.type !== "userMessage" || !Array.isArray(item.content)) return "";
  return (item.content as { type?: string; text?: unknown }[])
    .filter(part => part?.type === "text" && typeof part.text === "string")
    .map(part => part.text as string)
    .join("\n");
}

// Dispatches from the center open their thread with this JSON preamble, or
// with the labeled task prompt of an unbriefed start.
const CENTER_PREAMBLE = /^\s*(?:\{\s*"source"\s*:\s*"center"|# 中心派工任务)/;

/** Load a thread and check it belongs to the workspace the query was authorized for. */
async function threadIn(server: AppServer, workspace: string, threadId: string): Promise<WireThread> {
  assertThreadId(threadId);
  const resolved = assertWorkspace(workspace);
  const { thread } = await server.request<{ thread: WireThread }>("thread/read", { threadId, includeTurns: false });
  const scratchRoot = isCodexScratchRoot(resolved) ? codexScratchRoot(thread.cwd) : null;
  if (!sameWorkspacePath(thread.cwd, resolved) && !(scratchRoot && sameWorkspacePath(scratchRoot, resolved))) {
    throw new Error("session does not belong to this workspace");
  }
  return thread;
}

/** A center dispatch opens with JSON; its goal is the readable part. */
function centerGoal(preview: string): string | null {
  const match = /^\s*\{\s*"source"\s*:\s*"center"[^]*?"goal"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(preview);
  if (!match) return null;
  try {
    return JSON.parse(`"${match[1]}"`) as string;
  } catch {
    return match[1]; // cut mid-escape by the preview length
  }
}

async function summarize(thread: WireThread): Promise<CodexThreadSummary> {
  const goal = thread.name?.trim() ? null : centerGoal(thread.preview);
  const title = thread.name?.trim() || (goal ? `[center] ${goal}` : thread.preview.trim());
  return {
    sessionId: thread.id,
    updatedAt: iso(thread.updatedAt) ?? new Date(0).toISOString(),
    sizeBytes: await sizeOf(thread.path),
    title: title ? sanitizeSecrets(clip(title, TITLE_MAX_CHARS)) : null,
    resumable: !thread.ephemeral && thread.status.type !== "systemError",
    name: thread.name ? sanitizeSecrets(clip(thread.name, TITLE_MAX_CHARS)) : null,
    preview: sanitizeSecrets(clip(thread.preview, 300)),
    model: thread.model,
    modelProvider: thread.modelProvider,
    source: sourceName(thread.source),
    gitBranch: thread.gitInfo?.branch ?? null,
    createdAt: iso(thread.createdAt) ?? new Date(0).toISOString(),
    status: thread.status.type,
  };
}

/* ---------- list ---------- */

export async function listCodexThreads(server: AppServer, workspace: string): Promise<CodexThreadSummary[]> {
  const cwd = assertWorkspace(workspace);
  const scratch = isCodexScratchRoot(cwd);
  const threads: WireThread[] = [];
  let cursor: string | null = null;
  let scanned = 0;
  do {
    const page: Page<WireThread> = await server.request("thread/list", {
      ...(!scratch && { cwd: cwdFilterFor(cwd) }), cursor, limit: 100, sortKey: "updated_at", sortDirection: "desc",
      sourceKinds: SOURCE_KINDS, modelProviders: [], useStateDbOnly: true,
    });
    for (const thread of page.data) {
      if (thread.parentThreadId) continue;
      if (scratch) {
        const root = codexScratchRoot(thread.cwd);
        if (!sameWorkspacePath(thread.cwd, cwd) && !(root && sameWorkspacePath(root, cwd))) continue;
      }
      threads.push(thread);
    }
    scanned += page.data.length;
    cursor = page.nextCursor;
  } while (cursor && threads.length < LIST_MAX && (!scratch || scanned < LIST_MAX * 4));
  return Promise.all(threads.slice(0, LIST_MAX).map(summarize));
}

export async function listCodexSessions(server: AppServer, workspace: string): Promise<SessionListEntry[]> {
  return (await listCodexThreads(server, workspace)).map(({ sessionId, updatedAt, sizeBytes, title, resumable }) =>
    ({ sessionId, updatedAt, sizeBytes, title, resumable }));
}

/**
 * Workspaces the user has worked in with Codex, most recent first. Temporary
 * directories and paths that no longer exist are skipped.
 */
export async function discoverCodexWorkspaces(server: AppServer, options: { maxThreads?: number } = {}): Promise<string[]> {
  const maxThreads = options.maxThreads ?? 500;
  const seen = new Set<string>();
  const ordered: string[] = [];
  let cursor: string | null = null;
  let scanned = 0;
  do {
    const page: Page<WireThread> = await server.request("thread/list", {
      cursor, limit: 100, sortKey: "updated_at", sortDirection: "desc",
      sourceKinds: SOURCE_KINDS, modelProviders: [], useStateDbOnly: true,
    });
    for (const thread of page.data) {
      const rawCwd = stripExtendedPrefix(path.resolve(thread.cwd));
      const cwd = codexScratchRoot(rawCwd) ?? rawCwd;
      const key = normWorkspaceKey(cwd);
      if (!seen.has(key)) {
        seen.add(key);
        ordered.push(cwd);
      }
    }
    scanned += page.data.length;
    cursor = page.nextCursor;
  } while (cursor && scanned < maxThreads);
  const tmpRoots = new Set(["/tmp", path.resolve(os.tmpdir())]);
  if (process.env.TMPDIR) tmpRoots.add(path.resolve(process.env.TMPDIR));
  const norm = (value: string) => process.platform === "win32" ? value.toLowerCase() : value;
  const isTmpPath = (cwd: string) => {
    const candidate = norm(cwd);
    for (const root of tmpRoots) {
      const target = norm(root);
      if (candidate === target || candidate.startsWith(target + path.sep) || candidate.startsWith(target + "/")) return true;
    }
    return false;
  };
  const result: string[] = [];
  for (const cwd of ordered) {
    if (isTmpPath(cwd)) continue;
    try {
      if ((await stat(cwd)).isDirectory()) result.push(cwd);
    } catch {
      // gone
    }
  }
  return result;
}

/* ---------- read ---------- */

function changeKind(kind: unknown): string {
  return kind && typeof kind === "object" && typeof (kind as { type?: unknown }).type === "string"
    ? (kind as { type: string }).type
    : "update";
}

/** One readable line per item; reasoning and internal bookkeeping are omitted. */
export function summarizeItem(item: WireItem): string | null {
  switch (item.type) {
    case "userMessage": {
      const text = userText(item).trim();
      return text ? `[user] ${text}` : null;
    }
    case "agentMessage": {
      const text = typeof item.text === "string" ? item.text.trim() : "";
      if (!text) return null;
      return item.phase === "commentary" ? `[assistant:commentary] ${text}` : `[assistant] ${text}`;
    }
    case "plan":
      return typeof item.text === "string" && item.text.trim() ? `[plan] ${item.text.trim()}` : null;
    case "commandExecution": {
      const command = typeof item.command === "string" ? clip(item.command, 240) : "?";
      const exit = typeof item.exitCode === "number" ? ` exit=${item.exitCode}` : "";
      return `[command] ${command}${exit}`;
    }
    case "fileChange": {
      const changes = Array.isArray(item.changes) ? item.changes as { path?: unknown; kind?: unknown }[] : [];
      const list = changes.slice(0, 20).map(change => `${changeKind(change.kind)} ${String(change.path ?? "?")}`);
      if (changes.length > 20) list.push(`+${changes.length - 20} more`);
      return `[file_change] ${list.join(", ")}`;
    }
    case "mcpToolCall":
      return `[tool: ${String(item.server ?? "?")}.${String(item.tool ?? "?")}]`;
    case "dynamicToolCall":
      return `[tool: ${item.namespace ? `${String(item.namespace)}.` : ""}${String(item.tool ?? "?")}]`;
    case "webSearch":
      return `[web_search] ${clip(String(item.query ?? ""), 200)}`;
    case "contextCompaction":
      return "[context compacted]";
    case "enteredReviewMode":
      return "[review started]";
    case "exitedReviewMode":
      return typeof item.review === "string" ? `[review] ${item.review.trim()}` : "[review finished]";
    default:
      return null;
  }
}

interface ItemEntry { turnId: string; item: WireItem }

const ITEM_PAGE = 200;

/**
 * Read a thread as readable lines, at most `limitBytes` per page.
 *
 * Positions count raw thread items (reasoning included), so `offsetBytes` and
 * `nextOffsetBytes` are item indices for the "codex-thread-items" format; the
 * names follow the common read protocol. History is append-only, so an index
 * stays valid between reads. A tail read returns the latest lines that fit.
 * Every line is redacted before it counts toward the limit.
 */
export async function readCodexSession(
  server: AppServer,
  workspace: string,
  threadId: string,
  options: { offsetBytes?: number; limitBytes?: number; tail?: boolean } = {},
): Promise<SessionReadResult> {
  const limitBytes = options.limitBytes ?? SESSION_READ_MAX_BYTES;
  if (!Number.isInteger(limitBytes) || limitBytes < 1 || limitBytes > SESSION_READ_MAX_BYTES) {
    throw new Error(`limitBytes must be an integer between 1 and ${SESSION_READ_MAX_BYTES}`);
  }
  const offset = options.offsetBytes ?? 0;
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("offsetBytes must be a non-negative item position");
  const tail = options.tail === true && options.offsetBytes === undefined;
  await threadIn(server, workspace, threadId);

  const lines: string[] = [];
  let used = 0;
  let truncated = false;

  // Returns false when the line does not fit behind what is already served.
  const fit = (line: string): boolean => {
    const addition = (lines.length ? 1 : 0) + Buffer.byteLength(line);
    if (used + addition <= limitBytes) {
      lines.push(line);
      used += addition;
      return true;
    }
    if (lines.length) return false;
    // A single line larger than a page still surfaces, marked as cut.
    lines.push(sliceBytes(line, Math.max(0, limitBytes - Buffer.byteLength(TRUNCATION_MARKER))) + TRUNCATION_MARKER);
    used = limitBytes;
    return true;
  };

  let cursor: string | null = null;
  let base = 0; // item index of the current page's first entry
  let next = tail ? 0 : offset;
  let seen = 0;
  scan: while (true) {
    const page: Page<ItemEntry> = await server.request("thread/items/list", {
      threadId, cursor, limit: ITEM_PAGE, sortDirection: tail ? "desc" : "asc",
    });
    seen = base + page.data.length;
    for (let index = Math.max(0, (tail ? 0 : offset) - base); index < page.data.length; index += 1) {
      const summary = summarizeItem(page.data[index].item);
      if (summary !== null && !fit(sanitizeSecrets(summary))) {
        truncated = true;
        next = base + index;
        break scan;
      }
      next = base + index + 1;
    }
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
    base = seen;
  }
  if (tail) lines.reverse();
  const excerpt = lines.join("\n");
  return {
    sessionId: threadId,
    workspace,
    excerpt,
    truncated,
    // Items known so far: exact once the end was reached.
    totalBytes: tail ? seen : Math.max(seen, next),
    servedBytes: Buffer.byteLength(excerpt),
    offsetBytes: tail ? 0 : offset,
    nextOffsetBytes: tail ? seen : next,
    sourceFormat: "codex-thread-items",
    offsetUnit: "items",
    fetchedAt: new Date().toISOString(),
  };
}

/* ---------- outline (device index material) ---------- */

export const OUTLINE_PROMPT_CHARS = 300;
export const OUTLINE_RECENT_PROMPTS = 5;
const OUTLINE_MAX_TURNS = 2000;

function normalizeGoal(goal: unknown): SessionOutline["goal"] {
  if (!goal || typeof goal !== "object") return null;
  const value = goal as { objective?: unknown; status?: unknown };
  if (typeof value.objective !== "string" || !value.objective.trim() || typeof value.status !== "string") return null;
  const objective = sanitizeSecrets(value.objective);
  return {
    objective: objective.length > 1200 ? `${objective.slice(0, 1199).toWellFormed()}…` : objective,
    status: clip(value.status, 64),
  };
}

async function readThreadGoal(server: AppServer, thread: WireThread): Promise<SessionOutline["goal"]> {
  try {
    const response = await server.request<{ goal: unknown }>("thread/goal/get", { threadId: thread.id });
    const liveGoal = normalizeGoal(response.goal);
    if (liveGoal) return liveGoal;
  } catch {
    // Some servers do not support the goal RPC.
  }
  // Imported and older threads can preserve their goal only in the rollout
  // the app server returned for this authorized thread.
  if (!thread.path) return null;
  try {
    if (!(await stat(thread.path)).isFile()) return null;
    const stream = createReadStream(thread.path, { encoding: "utf8" });
    try {
      const lines = createInterface({ input: stream, crlfDelay: Infinity });
      let goal: SessionOutline["goal"] = null;
      for await (const line of lines) {
        if (!line.includes('"thread_goal_')) continue;
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        const payload = event?.payload;
        if (event?.type !== "event_msg" || payload?.threadId !== thread.id) continue;
        if (payload.type === "thread_goal_cleared") goal = null;
        else if (payload.type === "thread_goal_updated") goal = normalizeGoal(payload.goal) ?? goal;
      }
      return goal;
    } finally {
      stream.destroy();
    }
  } catch {
    return null;
  }
}

/**
 * Titles and the user's own prompts of one thread, for the device index.
 * Codex's turn summaries carry each turn's prompt and final answer, so the
 * outline never pages through tool traffic.
 */
export async function outlineCodexSession(server: AppServer, workspace: string, threadId: string,
  options?: { onAnswer?(text: string): void }): Promise<SessionOutline> {
  const thread = await threadIn(server, workspace, threadId);
  const goal = readThreadGoal(server, thread);
  const prompts: string[] = [];
  let firstPrompt: string | null = null;
  let userTurns = 0;
  let cursor: string | null = null;
  let scanned = 0;
  do {
    const page: Page<WireTurn> = await server.request("thread/turns/list", {
      threadId, cursor, limit: 100, sortDirection: "asc", itemsView: "summary",
    });
    for (const turn of page.data) {
      if (options?.onAnswer) {
        const answer = turn.items.findLast(item => item.type === "agentMessage" && item.phase !== "commentary");
        if (typeof answer?.text === "string" && answer.text.trim()) options.onAnswer(sanitizeSecrets(answer.text));
      }
      const text = turn.items.map(userText).find(value => value.trim())?.trim();
      if (!text) continue;
      firstPrompt ??= text;
      userTurns += 1;
      prompts.push(clip(text, OUTLINE_PROMPT_CHARS));
      if (prompts.length > OUTLINE_RECENT_PROMPTS + 1) prompts.shift();
    }
    scanned += page.data.length;
    cursor = page.nextCursor;
  } while (cursor && scanned < OUTLINE_MAX_TURNS);
  // While the window still holds the first prompt, drop it: it is reported separately.
  const recent = userTurns > OUTLINE_RECENT_PROMPTS ? prompts.slice(-OUTLINE_RECENT_PROMPTS) : prompts.slice(1);
  return {
    sessionId: thread.id,
    updatedAt: iso(thread.updatedAt) ?? new Date(0).toISOString(),
    sizeBytes: await sizeOf(thread.path),
    aiTitle: thread.name ? sanitizeSecrets(clip(thread.name, TITLE_MAX_CHARS)) : null,
    firstPrompt: firstPrompt && sanitizeSecrets(clip(firstPrompt, OUTLINE_PROMPT_CHARS)),
    recentPrompts: recent.map(sanitizeSecrets),
    compactSummary: null,
    userTurns,
    fromCenter: firstPrompt !== null && CENTER_PREAMBLE.test(firstPrompt),
    goal: await goal,
    forkedFromId: thread.forkedFromId,
  };
}

/* ---------- quota ---------- */

interface WireWindow { usedPercent: number; windowDurationMins: number | null; resetsAt: number | null }
interface WireSnapshot {
  limitId: string | null;
  primary: WireWindow | null;
  secondary: WireWindow | null;
  credits: { hasCredits: boolean; unlimited: boolean; balance: string | null } | null;
  planType: string | null;
  rateLimitReachedType: string | null;
}

const toWindow = (window: WireWindow | null): CodexQuotaWindow | null => {
  if (!window || typeof window.usedPercent !== "number" || !Number.isFinite(window.usedPercent)) return null;
  const usedPercent = Math.max(0, Math.min(100, window.usedPercent));
  const rawMinutes = window.windowDurationMins;
  const windowMinutes = typeof rawMinutes === "number" && Number.isFinite(rawMinutes) && rawMinutes > 0
    ? Math.round(rawMinutes)
    : null;
  const rawReset = iso(window.resetsAt);
  const resetsAt = rawReset && rawReset.trim().length > 0 ? rawReset.trim() : null;
  return { usedPercent, windowMinutes, resetsAt };
};

/**
 * The account's live Codex usage limits. Every device signed in to the same
 * ChatGPT account reports the same buckets, so the center can pool them.
 */
export async function readCodexQuota(server: AppServer): Promise<CodexQuota[]> {
  const response = await server.request<{
    ordinaryUsageAllowed: boolean | null;
    rateLimits: WireSnapshot;
    rateLimitsByLimitId: Record<string, WireSnapshot | undefined> | null;
    accountId: string | null;
  }>("account/rateLimits/read");
  const snapshots = response.rateLimitsByLimitId
    ? Object.values(response.rateLimitsByLimitId).filter((value): value is WireSnapshot => Boolean(value))
    : [response.rateLimits];
  const fetchedAt = new Date().toISOString();
  return snapshots.map(snapshot => ({
    limitId: snapshot.limitId,
    accountId: response.accountId,
    planType: snapshot.planType,
    primary: toWindow(snapshot.primary),
    secondary: toWindow(snapshot.secondary),
    credits: snapshot.credits,
    usageAllowed: response.ordinaryUsageAllowed,
    limitReached: snapshot.rateLimitReachedType,
    fetchedAt,
  }));
}
