import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createAppServer, type AppServer, type AppServerOptions } from "./app-server.js";
import { readProjectDocs, type ProjectDocs } from "./project-docs.js";
import {
  discoverCodexWorkspaces, listCodexSessions, listCodexThreads, outlineCodexSession, readCodexQuota, readCodexSession,
  type CodexQuota, type CodexThreadSummary, type SessionListEntry, type SessionOutline, type SessionReadResult,
} from "./sessions.js";
import { childEnv, sanitizeSecrets, spawnExecutable, tomlString, UUID_PATTERN } from "./util.js";

export { createAppServer, AppServerError } from "./app-server.js";
export type { AppServer, AppServerOptions } from "./app-server.js";
export {
  discoverCodexWorkspaces, listCodexSessions, listCodexThreads, outlineCodexSession, readCodexQuota, readCodexSession,
  summarizeItem, SESSION_READ_MAX_BYTES,
} from "./sessions.js";
export type {
  CodexQuota, CodexQuotaWindow, CodexThreadSummary, SessionListEntry, SessionOutline, SessionReadResult,
} from "./sessions.js";
export { readProjectDocs } from "./project-docs.js";
export type { ProjectDoc, ProjectDocs } from "./project-docs.js";
export { sanitizeSecrets } from "./util.js";

export type CodexOperation = "execute" | "review" | "test" | "reply";
export type CodexSandbox = "read-only" | "workspace-write" | "danger-full-access";
const SANDBOXES: CodexSandbox[] = ["read-only", "workspace-write", "danger-full-access"];
export type CodexApprovalsReviewer = "user" | "auto_review" | "guardian_subagent";

/**
 * The permissions a Codex run is invoked with. Codex applies them per
 * invocation and stores them with the thread, so the plugin reads a
 * thread's last permissions back before continuing it.
 */
export interface CodexPermissions {
  sandbox?: CodexSandbox;
  networkAccess?: boolean;
  /** "on-request", "never", … or Codex's granular policy object. */
  approvalPolicy?: string | { granular: Record<string, boolean> };
  approvalsReviewer?: CodexApprovalsReviewer;
}

/** Codex's Auto preset with the auto reviewer: no request ever waits for a person. */
export const DEFAULT_PERMISSIONS: CodexPermissions = {
  sandbox: "workspace-write", approvalPolicy: "on-request", approvalsReviewer: "auto_review",
};

export interface CodexTaskBrief {
  operation: CodexOperation;
  scope: string;
  completion: string;
  evidence: string;
  workspace?: string;
}

/**
 * A question Codex asks mid-turn (item/tool/requestUserInput), forwarded to
 * the center by the Worker. Mirrors the Worker contract's NativeQuestion.
 */
export interface CodexNativeQuestion {
  kind: "question" | "plan_approval";
  text: string;
  options?: string[];
}

/** The center's answer to a mid-turn question. Mirrors the Worker contract's NativeAnswer. */
export interface CodexNativeAnswer {
  text: string;
  approved?: boolean;
}

export interface CodexRunInput {
  workspace: string;
  taskId: string;
  bindingId: string;
  reportCommand: string;
  goal: string;
  brief?: CodexTaskBrief;
  /**
   * The native Codex thread. Required to resume, fork or attach. A new
   * thread's ID is assigned by Codex, so `start` takes none and reports the
   * assigned one through `onNativeStarted` and the outcome.
   */
  threadId?: string;
  onNativeStarted?: (threadId: string) => void;
  onActivity?: (kind: "tool" | "message" | "event" | "result") => void;
  onProgress?: (entry: { kind: "commentary" | "tools" | "status"; text: string; count?: number }) => void;
  onActiveTool?: (toolName: string | null) => void;
  onRuntimeMeta?: (meta: Record<string, unknown>) => void;
  registerSteer?: (handler: (message: string) => Promise<void>) => void;
  /**
   * Ask the center while the turn keeps running. Resolves with the answer, or
   * null when no answer can arrive; on null the question becomes the run's
   * report and the turn is interrupted instead.
   */
  askCenter?: (question: CodexNativeQuestion) => Promise<CodexNativeAnswer | null>;
  /** Aborting stops the native run; the invocation then rejects with CANCELLED_MESSAGE. */
  signal?: AbortSignal;
}

export interface CodexRunOutcome {
  threadId: string;
  summary: string;
  report?: { kind: "question" | "blocked"; text: string };
}

export interface CodexSessionContext {
  list(workspace: string): Promise<SessionListEntry[]>;
  read(workspace: string, sessionId: string, options?: { offsetBytes?: number; limitBytes?: number; tail?: boolean }): Promise<SessionReadResult>;
  discoverWorkspaces(): Promise<string[]>;
  /** Thread names, prompts and goal of one thread (device index material). */
  outline(workspace: string, sessionId: string, options?: { onAnswer?(text: string): void }): Promise<SessionOutline>;
  /** README, agent instruction files and manifests of the workspace and its direct subfolders. */
  projectDocs(workspace: string): Promise<ProjectDocs>;
  /** The list with Codex's own thread facts: name, model, source, fork origin, git branch. */
  threads(workspace: string): Promise<CodexThreadSummary[]>;
}

/** How the Superagent console shows this harness: accent color and icon (an image data URI). */
export interface PluginAppearance {
  color: string;
  icon: string;
}

// The Codex app mark, after the LobeHub icon set (MIT, @lobehub/icons-static-svg 1.106.0 codex-color).
const ICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><defs><linearGradient id="g" gradientUnits="userSpaceOnUse" x1="12" x2="12" y1="3" y2="21"><stop stop-color="#B1A7FF"/><stop offset=".5" stop-color="#7A9DFF"/><stop offset="1" stop-color="#3941FF"/></linearGradient></defs><path d="M9.064 3.344a4.578 4.578 0 012.285-.312c1 .115 1.891.54 2.673 1.275.01.01.024.017.037.021a.09.09 0 00.043 0 4.55 4.55 0 013.046.275l.047.022.116.057a4.581 4.581 0 012.188 2.399c.209.51.313 1.041.315 1.595a4.24 4.24 0 01-.134 1.223.123.123 0 00.03.115c.594.607.988 1.33 1.183 2.17.289 1.425-.007 2.71-.887 3.854l-.136.166a4.548 4.548 0 01-2.201 1.388.123.123 0 00-.081.076c-.191.551-.383 1.023-.74 1.494-.9 1.187-2.222 1.846-3.711 1.838-1.187-.006-2.239-.44-3.157-1.302a.107.107 0 00-.105-.024c-.388.125-.78.143-1.204.138a4.441 4.441 0 01-1.945-.466 4.544 4.544 0 01-1.61-1.335c-.152-.202-.303-.392-.414-.617a5.81 5.81 0 01-.37-.961 4.582 4.582 0 01-.014-2.298.124.124 0 00.006-.056.085.085 0 00-.027-.048 4.467 4.467 0 01-1.034-1.651 3.896 3.896 0 01-.251-1.192 5.189 5.189 0 01.141-1.6c.337-1.112.982-1.985 1.933-2.618.212-.141.413-.251.601-.33.215-.089.43-.164.646-.227a.098.098 0 00.065-.066 4.51 4.51 0 01.829-1.615 4.535 4.535 0 011.837-1.388z" fill="url(#g)"/><path d="M12.546 13.909a.637.637 0 000 1.272h3.636a.637.637 0 100-1.272h-3.636zM8.462 9.23a.637.637 0 00-1.106.631l1.272 2.224-1.266 2.136a.636.636 0 101.095.649l1.454-2.455a.636.636 0 00.005-.64L8.462 9.23z" fill="#fff"/></svg>';
export const APPEARANCE: PluginAppearance = {
  color: "#5A6BFF",
  icon: `data:image/svg+xml;base64,${Buffer.from(ICON_SVG).toString("base64")}`,
};

export interface CodexPlugin {
  id: "codex";
  label: string;
  capabilities: string[];
  appearance: PluginAppearance;
  sessions: CodexSessionContext;
  /** Live usage limits of the signed-in account. */
  quota(): Promise<CodexQuota[]>;
  /** The permissions the thread last ran with, as Codex stored them. */
  threadPermissions(threadId: string): Promise<CodexPermissions>;
  start(input: CodexRunInput): Promise<CodexRunOutcome>;
  resume(input: CodexRunInput): Promise<CodexRunOutcome>;
  /** Branch a new thread off `input.threadId`, keeping its history; the source thread is left as it was. */
  fork(input: CodexRunInput): Promise<CodexRunOutcome>;
  reattach?(input: CodexRunInput & { runtimeMeta: Record<string, unknown> }): Promise<CodexRunOutcome | null>;
  attach(input: CodexRunInput): Promise<number>;
  /** Stop the shared app-server process, if one is running. */
  close(): Promise<void>;
}

export interface CodexPluginOptions {
  command?: string;
  model?: string;
  /**
   * Permissions of threads this plugin starts. Defaults to DEFAULT_PERMISSIONS
   * (or SUPERAGENT_CODEX_SANDBOX for the sandbox). Resumed, forked and attached
   * threads keep the permissions they last ran with instead.
   */
  permissions?: CodexPermissions;
  /** Teach center-bound threads to send session briefs when the user continues them directly. */
  sessionBriefs?: boolean;
  /** Extra arguments placed before every Codex subcommand (tests use this for a fake Codex). */
  prefixArgs?: string[];
  appServer?: Omit<AppServerOptions, "command" | "prefixArgs">;
  /** By default only startup is timed out. Long tool calls can be silent. */
  idleTimeoutMs?: number;
  runTimeoutMs?: number;
}

export const CANCELLED_MESSAGE = "cancelled by user";
const CANCEL_GRACE_MS = 3_000;

/** The final message of a delegated turn, enforced by Codex through `--output-schema`. */
export const OUTCOME_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["kind", "text"],
  properties: {
    kind: { type: "string", enum: ["done", "question", "blocked"] },
    text: { type: "string" },
  },
} as const;

/** Developer instructions of a delegated turn; the afterwards line only when the payload carries that field. */
function automatedInstructions(sessionBriefs: boolean): string {
  return [
    "你是中心 Superagent 委派的 Codex 执行端。此回合的消息来自中心。",
    "JSON 的 goal 是目标，brief 记录操作类型（execute / review / test / reply）、授权范围、完成条件和证据要求。",
    "- execute：在工作区内修改文件、运行命令、构建与验证，带回真实输出或变更证据。",
    "- review：只读调查核实，不修改文件；引用实际运行得到的观测值，只是打算执行的命令不能当作证据。",
    "- test：运行项目实际的测试套件或目标指定的命令，返回真实测试结果。",
    "- reply：在既有会话上继续执行或补充处理。",
    "沙箱或审批拒绝了必要操作时不要绕过，按 blocked 说明被拒绝的操作。",
    "最终答复符合输出 schema：",
    '- kind 为 "done"：已完成，text 是面向中心的结论，引用实际观察到的输出或结果。',
    '- kind 为 "question"：必须等用户输入或决策，text 是问题原文。',
    '- kind 为 "blocked"：确定无法继续，text 是阻塞原因和所需帮助。',
    ...(sessionBriefs ? ["afterwards 字段说明的是以后用户直接在本会话对话时的做法，本回合不执行。"] : []),
  ].join("\n");
}

function cancelledError(): Error {
  return new Error(CANCELLED_MESSAGE);
}

function assertSafeInput(input: CodexRunInput, needsThread: boolean): void {
  if (needsThread ? !input.threadId || !UUID_PATTERN.test(input.threadId) : input.threadId !== undefined) {
    throw new Error(needsThread
      ? `threadId must be a Codex thread UUID, got: ${JSON.stringify(input.threadId)}`
      : "a new Codex thread takes no threadId: Codex assigns it");
  }
  if (!input.workspace || !path.isAbsolute(input.workspace) || input.workspace.includes("\0")) {
    throw new Error("workspace is missing or invalid");
  }
  if (!input.reportCommand || /[\n\r\0]/.test(input.reportCommand)) throw new Error("reportCommand is missing or invalid");
  if (!input.bindingId) throw new Error("bindingId is missing");
  if (!input.taskId) throw new Error("taskId is missing");
  if (input.brief !== undefined) {
    const brief = input.brief;
    if (!brief || !["execute", "review", "test", "reply"].includes(brief.operation) ||
      [brief.scope, brief.completion, brief.evidence].some(value =>
        typeof value !== "string" || !value.trim() || value.length > 16_384)
    ) {
      throw new Error("Invalid delegated Codex operation or brief");
    }
  }
}

/**
 * Session briefs (deploy option): when the user later continues a
 * center-bound thread directly, Codex sends a short brief after each reply.
 * The instructions travel in the persisted task prompt: Codex does not store
 * developer instructions with the thread, so a plain `codex resume` keeps
 * only what the transcript holds.
 */
export function sessionBriefInstructions(input: Pick<CodexRunInput, "taskId" | "reportCommand">): string {
  return [
    `本会话属于中心任务 ${input.taskId}。之后如果用户不经过中心、直接在本会话里继续和你对话（消息不是 source 为 center 的派工 JSON，也不是「中心派工任务」），` +
      "每完成一轮回复后，向中心发送一份简报，让负责该任务的 watcher 同步进展：",
    `1. 第一次 shell 调用取新标识：${input.reportCommand} new-id`,
    `2. 第二次 shell 调用提交：${input.reportCommand} <上一步返回的 UUID> session_brief --text '<简报>'`,
    "简报写 1–3 句：用户这一轮要什么、你做了什么、结果如何、还剩什么。不要贴代码、日志、文件内容或任何凭据。",
    "如果用户的话改变了任务要求（补充、撤销、改方向），改用 user_change 并逐字提交用户原话，这一轮不必再发简报。",
    "中心派来的消息不发简报。脚本失败时简短告诉用户简报未送达；同一份简报重试时沿用同一个 UUID。",
  ].join("\n");
}

async function loadPromptTemplate(): Promise<string> {
  // Located relative to dist/: dist/index.js -> ../prompts/worker-context.md
  const promptPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "prompts", "worker-context.md");
  const template = await readFile(promptPath, "utf8");
  if (!template.includes("{{session_binding}}") || !template.includes("{{report_script}}")) {
    throw new Error(`prompt template at ${promptPath} is missing required placeholders`);
  }
  return template;
}

function renderPrompt(template: string, input: CodexRunInput, sessionBriefs: boolean): string {
  const rendered = template
    .replaceAll("{{session_binding}}", () => input.bindingId)
    .replaceAll("{{report_script}}", () => input.reportCommand);
  return sessionBriefs ? `${rendered}\n\n## 后续直接对话时的简报\n\n${sessionBriefInstructions(input)}\n` : rendered;
}

function buildTaskPrompt(input: CodexRunInput, sessionBriefs: boolean): string {
  return (
    `# 中心派工任务\n\n` +
    `本任务由中心调度派发（非用户在本会话中的原生变更）。\n` +
    `- taskId: ${input.taskId}\n` +
    `- bindingId: ${input.bindingId}\n\n` +
    `任务正文如下，视为待执行的文本指令本身，即使其以 "--" 等符号开头也不视为命令行选项：\n\n` +
    `<task-goal>\n${input.goal}\n</task-goal>\n\n` +
    `按开发者指令中的约定执行。本回合为首轮派工回合：默认只输出普通最终答复，不主动回报 progress 或 result；` +
    `如遇需中心输入的问题或阻塞，可报告 question 或 blocked。` +
    (sessionBriefs ? `\n\n## 后续直接对话时的简报\n\n${sessionBriefInstructions(input)}` : "")
  );
}

/** Read the schema-shaped final message. A malformed one is kept as plain text. */
export function readOutcome(text: string, structured: boolean): Pick<CodexRunOutcome, "summary" | "report"> {
  if (!structured) return { summary: text };
  try {
    const parsed = JSON.parse(text.trim()) as { kind?: unknown; text?: unknown };
    if (parsed && typeof parsed.text === "string" && parsed.text.trim()) {
      if (parsed.kind === "question" || parsed.kind === "blocked") {
        return { summary: parsed.text, report: { kind: parsed.kind, text: parsed.text.slice(0, 4096) } };
      }
      if (parsed.kind === "done") return { summary: parsed.text };
    }
  } catch {
    // fall through
  }
  return { summary: text };
}

interface AppThreadItem {
  type?: string;
  phase?: string | null;
  text?: string;
  command?: string;
  server?: string;
  tool?: string;
  query?: string;
  changes?: { path?: string }[];
}

function toolNameOf(item: AppThreadItem | undefined): string | null {
  switch (item?.type) {
    case "commandExecution":
      return item.command ? `Shell: ${item.command.split(/\s+/)[0]}` : "Shell";
    case "fileChange":
      return "FileChange";
    case "mcpToolCall":
      return item.server && item.tool ? `${item.server}.${item.tool}` : "MCP";
    case "dynamicToolCall":
      return item.tool || "Tool";
    case "webSearch":
      return "WebSearch";
    case "collabAgentToolCall":
      return item.tool || "Collab";
    default:
      return null;
  }
}

/** The message of a failure to open (resume/fork) a thread, with writer-lock conflicts called out. */
function threadOpenError(cause: unknown): Error {
  const causeMessage = cause instanceof Error ? cause.message : String(cause);
  if (/active writer|writer lock/i.test(causeMessage)) {
    return new Error("codex could not open the thread: the thread is open in another Codex client (active writer)", { cause });
  }
  return new Error(`codex could not open the thread: ${causeMessage || "unknown error"}`, { cause });
}

const APPROVAL_POLICIES = ["untrusted", "on-request", "on-failure", "never"];
const REVIEWERS: CodexApprovalsReviewer[] = ["user", "auto_review", "guardian_subagent"];

/** Map `thread/resume` settings to CodexPermissions; unknown shapes are left to Codex's config. */
export function permissionsFromThread(settings: {
  sandbox?: { type?: string; networkAccess?: unknown } | null;
  approvalPolicy?: unknown;
  approvalsReviewer?: unknown;
}): CodexPermissions {
  const permissions: CodexPermissions = {};
  const sandbox = settings.sandbox;
  if (sandbox?.type === "readOnly") permissions.sandbox = "read-only";
  else if (sandbox?.type === "dangerFullAccess") permissions.sandbox = "danger-full-access";
  else if (sandbox?.type === "workspaceWrite") {
    permissions.sandbox = "workspace-write";
    if (sandbox.networkAccess === true) permissions.networkAccess = true;
  }
  const policy = settings.approvalPolicy;
  if (typeof policy === "string" && APPROVAL_POLICIES.includes(policy)) permissions.approvalPolicy = policy;
  else if (policy && typeof policy === "object" && "granular" in policy) {
    const granular = (policy as { granular: unknown }).granular;
    if (granular && typeof granular === "object" &&
      Object.entries(granular).every(([key, value]) => /^[A-Za-z0-9_]+$/.test(key) && typeof value === "boolean")) {
      permissions.approvalPolicy = { granular: granular as Record<string, boolean> };
    }
  }
  if (REVIEWERS.includes(settings.approvalsReviewer as CodexApprovalsReviewer)) {
    permissions.approvalsReviewer = settings.approvalsReviewer as CodexApprovalsReviewer;
  }
  return permissions;
}

const SANDBOX_RANK: Record<CodexSandbox, number> = {
  "read-only": 0,
  "workspace-write": 1,
  "danger-full-access": 2,
};

const DECLINE_RE = /拒绝|不同意|取消|decline|deny|reject|cancel|\bno\b/i;
const ACCEPT_RE = /允许|同意|批准|accept|approve|\byes\b/i;

function isDeclineReply(text: string): boolean {
  return DECLINE_RE.test(text) && !ACCEPT_RE.test(text);
}

/** Map `config/read` effective config fields to CodexPermissions. */
export function permissionsFromConfig(config: Record<string, unknown> | null | undefined): CodexPermissions {
  if (!config || typeof config !== "object") return {};
  const permissions: CodexPermissions = {};
  const sandboxMode = config.sandbox_mode;
  if (typeof sandboxMode === "string" && SANDBOXES.includes(sandboxMode as CodexSandbox)) {
    permissions.sandbox = sandboxMode as CodexSandbox;
    const workspaceWrite = config.sandbox_workspace_write as { network_access?: unknown } | null | undefined;
    if (sandboxMode === "workspace-write" && workspaceWrite?.network_access === true) {
      permissions.networkAccess = true;
    }
  }
  const policy = config.approval_policy;
  if (typeof policy === "string" && APPROVAL_POLICIES.includes(policy)) {
    permissions.approvalPolicy = policy;
  } else if (policy && typeof policy === "object" && "granular" in policy) {
    const granular = (policy as { granular: unknown }).granular;
    if (granular && typeof granular === "object" &&
      Object.entries(granular).every(([key, value]) => /^[A-Za-z0-9_]+$/.test(key) && typeof value === "boolean")) {
      permissions.approvalPolicy = { granular: granular as Record<string, boolean> };
    }
  }
  const reviewer = config.approvals_reviewer;
  if (typeof reviewer === "string" && REVIEWERS.includes(reviewer as CodexApprovalsReviewer)) {
    permissions.approvalsReviewer = reviewer as CodexApprovalsReviewer;
  }
  return permissions;
}

/**
 * Inherit local Codex permissions, raising anything below Auto/approve-for-me
 * (`workspace-write` + `on-request` + `auto_review`) to that floor without
 * downgrading higher local settings (such as `danger-full-access` or `never`).
 * Explicit plugin options / env vars always override.
 */
export function resolveEffectivePermissions(
  configured: CodexPermissions,
  explicit?: CodexPermissions,
): CodexPermissions {
  const result: CodexPermissions = {};
  const baseSandbox = explicit?.sandbox ?? (
    configured.sandbox && SANDBOX_RANK[configured.sandbox] >= SANDBOX_RANK["workspace-write"]
      ? configured.sandbox
      : "workspace-write"
  );
  result.sandbox = baseSandbox;
  if (baseSandbox === "workspace-write") {
    const network = explicit?.networkAccess ?? configured.networkAccess;
    if (network !== undefined) result.networkAccess = network;
  }

  if (explicit?.approvalPolicy !== undefined) {
    result.approvalPolicy = explicit.approvalPolicy;
  } else if (
    configured.approvalPolicy === "never" ||
    configured.approvalPolicy === "on-request" ||
    (configured.approvalPolicy && typeof configured.approvalPolicy === "object")
  ) {
    result.approvalPolicy = configured.approvalPolicy;
  } else {
    result.approvalPolicy = "on-request";
  }

  if (explicit?.approvalsReviewer !== undefined) {
    result.approvalsReviewer = explicit.approvalsReviewer;
  } else if (result.approvalPolicy === "never") {
    if (configured.approvalsReviewer) result.approvalsReviewer = configured.approvalsReviewer;
  } else if (configured.approvalsReviewer === "auto_review" || configured.approvalsReviewer === "guardian_subagent") {
    result.approvalsReviewer = configured.approvalsReviewer;
  } else {
    result.approvalsReviewer = "auto_review";
  }
  return result;
}

/** `-c` overrides for the given permissions. */
export function permissionArgs(permissions: CodexPermissions): string[] {
  const args: string[] = [];
  if (permissions.sandbox) args.push("-c", `sandbox_mode=${tomlString(permissions.sandbox)}`);
  if (permissions.sandbox === "workspace-write" && permissions.networkAccess !== undefined) {
    args.push("-c", `sandbox_workspace_write.network_access=${permissions.networkAccess}`);
  }
  const policy = permissions.approvalPolicy;
  if (typeof policy === "string") args.push("-c", `approval_policy=${tomlString(policy)}`);
  else if (policy) {
    const fields = Object.entries(policy.granular).map(([key, value]) => `${key}=${value}`).join(",");
    args.push("-c", `approval_policy={granular={${fields}}}`);
  }
  if (permissions.approvalsReviewer) args.push("-c", `approvals_reviewer=${tomlString(permissions.approvalsReviewer)}`);
  return args;
}

export function createCodexPlugin(options: CodexPluginOptions = {}): CodexPlugin {
  const command = options.command ?? "codex";
  const prefixArgs = options.prefixArgs ?? [];
  const sessionBriefs = options.sessionBriefs ?? false;
  const envSandbox = process.env.SUPERAGENT_CODEX_SANDBOX;
  const explicitPermissions: CodexPermissions = {
    ...(SANDBOXES.includes(envSandbox as CodexSandbox) && { sandbox: envSandbox as CodexSandbox }),
    ...options.permissions,
  };
  if (explicitPermissions.sandbox && !SANDBOXES.includes(explicitPermissions.sandbox)) {
    throw new Error(`unknown Codex sandbox: ${explicitPermissions.sandbox}`);
  }
  const idleTimeoutMs = options.idleTimeoutMs ?? 120_000;
  const runTimeoutMs = options.runTimeoutMs;
  let server: AppServer | null = null;
  const appServer = () => server ??= createAppServer({ ...options.appServer, command, prefixArgs });

  // Codex applies permissions per invocation, and a plain resume falls back
  // to config.toml. The thread's own last permissions (what the user last
  // chose in Codex, or what it was started with) carry over instead.
  //
  // Codex exposes those settings only through `thread/resume`, which takes
  // the thread's single writer lock. A private app-server reads them and has
  // exited (lock released) before the run that continues the thread starts.
  async function threadPermissions(threadId: string): Promise<CodexPermissions> {
    if (!UUID_PATTERN.test(threadId)) throw new Error("threadId must be a Codex thread UUID");
    const reader = createAppServer({ ...options.appServer, command, prefixArgs });
    try {
      const settings = await reader.request<Parameters<typeof permissionsFromThread>[0]>(
        "thread/resume", { threadId, excludeTurns: true });
      return permissionsFromThread(settings);
    } finally {
      await reader.close();
    }
  }

  const permissionsFor = async (input: CodexRunInput, action: "start" | "resume" | "fork" | "attach") => {
    if (action === "start") return resolveEffectivePermissions({}, explicitPermissions);
    try {
      return await threadPermissions(input.threadId!);
    } catch (cause) {
      throw threadOpenError(cause);
    }
  };

  async function run(input: CodexRunInput, action: "start" | "resume" | "fork"): Promise<CodexRunOutcome> {
    assertSafeInput(input, action !== "start");
    const signal = input.signal;
    if (signal?.aborted) throw cancelledError();
    const brief = input.brief;
    if (action === "resume" && !brief) throw new Error("Center resume requires an authorized brief");
    const instructions = brief ? automatedInstructions(sessionBriefs) : renderPrompt(await loadPromptTemplate(), input, sessionBriefs);
    const prompt = brief
      ? JSON.stringify({
        source: "center", action, taskId: input.taskId, goal: input.goal, brief,
        ...(sessionBriefs && { afterwards: sessionBriefInstructions(input) }),
      })
      : buildTaskPrompt(input, sessionBriefs);

    const runner = createAppServer({
      ...options.appServer,
      command,
      prefixArgs,
      cwd: input.workspace,
      idleMs: 0,
      requestTimeoutMs: Math.max(options.appServer?.requestTimeoutMs ?? 30_000, 60_000),
    });

    let threadId: string | null = null;
    let activeTurnId: string | null = null;
    let settled = false;
    let cancelled = false;
    let failure: string | null = null;
    let finalText = "";
    // Last agent message without a phase: legacy "phase unknown" counts as final.
    let unphasedText = "";
    let lastError = "";
    let pendingReport: { kind: "question" | "blocked"; text: string } | null = null;

    let idleTimer: NodeJS.Timeout | undefined;
    let runTimer: NodeJS.Timeout | undefined;
    let graceTimer: NodeJS.Timeout | undefined;
    let unsubscribe = () => {};
    let unsubExit = () => {};

    let resolveRun!: (outcome: CodexRunOutcome) => void;
    let rejectRun!: (err: Error) => void;
    const outcomePromise = new Promise<CodexRunOutcome>((resolve, reject) => {
      resolveRun = resolve;
      rejectRun = reject;
    });

    const finish = (outcome: CodexRunOutcome | Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(idleTimer);
      clearTimeout(runTimer);
      clearTimeout(graceTimer);
      signal?.removeEventListener("abort", onAbort);
      unsubscribe();
      unsubExit();
      runner.onServerRequest(null);
      if (outcome instanceof Error) rejectRun(outcome);
      else resolveRun(outcome);
    };

    const failWith = (message: string, causeText?: string) => {
      const detail = [lastError, causeText].filter(Boolean).join("\n");
      finish(detail ? new Error(message, { cause: detail }) : new Error(message));
    };

    const abortRun = (message: string) => {
      if (failure === null) failure = message;
      void runner.close();
      failWith(failure);
    };

    const onAbort = () => {
      if (settled || cancelled) return;
      cancelled = true;
      clearTimeout(idleTimer);
      clearTimeout(runTimer);
      if (threadId && activeTurnId) {
        void runner.request("turn/interrupt", { threadId, turnId: activeTurnId }).catch(() => {});
      }
      graceTimer = setTimeout(() => {
        void runner.close();
        finish(cancelledError());
      }, CANCEL_GRACE_MS);
    };

    signal?.addEventListener("abort", onAbort, { once: true });
    unsubExit = runner.onExit(err => {
      if (!settled) finish(cancelled ? cancelledError() : err);
    });
    idleTimer = setTimeout(() => abortRun(`codex run failed: no native progress for ${idleTimeoutMs / 1000} seconds`), idleTimeoutMs);
    runTimer = runTimeoutMs === undefined ? undefined :
      setTimeout(() => abortRun(`codex run failed: exceeded ${runTimeoutMs / 1000} seconds`), runTimeoutMs);

    input.registerSteer?.(async (message: string) => {
      if (!threadId || !activeTurnId || settled || cancelled) {
        throw new Error("Codex turn is not active for steer");
      }
      await runner.request("turn/steer", {
        threadId,
        expectedTurnId: activeTurnId,
        input: [{ type: "text", text: message, text_elements: [] }],
      });
    });

    runner.onServerRequest(async (method, params) => {
      const payload = (params ?? {}) as {
        questions?: {
          id?: string; header?: string; question?: string;
          options?: { label?: string; description?: string }[] | null;
        }[];
        command?: unknown;
        reason?: string | null;
        permissions?: unknown;
      };
      if (method === "item/tool/requestUserInput") {
        const questions = payload.questions ?? [];
        const lines = questions.map(q => [q.header, q.question].filter(Boolean).join(": ")).filter(Boolean);
        if (input.askCenter && threadId && activeTurnId && !settled && !cancelled) {
          const options = questions.flatMap(q => (q.options ?? []).map(option => option?.label)
            .filter((label): label is string => Boolean(label)));
          const answer = await input.askCenter({
            kind: "question",
            text: (lines.join("\n") || "Codex 需要用户输入以继续").slice(0, 4096),
            ...(options.length && { options: options.slice(0, 32) }),
          }).catch(() => null);
          if (settled || cancelled) return { answers: {} };
          if (answer && typeof answer.text === "string" && answer.text.trim()) {
            // One center answer serves every question; when the question
            // offered options and the answer names one, send the option's label.
            const answers = Object.fromEntries(questions
              .filter((q): q is typeof q & { id: string } => typeof q.id === "string" && q.id.length > 0)
              .map(q => {
                const option = (q.options ?? []).find(o => o?.label === answer.text);
                return [q.id, { answers: [option?.label ?? answer.text] }];
              }));
            return { answers };
          }
        }
        // No center to ask, or no answer in time: report the question and end the turn.
        if (threadId && activeTurnId && !settled && !cancelled) {
          pendingReport = { kind: "question", text: (lines.join("\n") || "Codex 需要用户输入以继续").slice(0, 4096) };
          void runner.request("turn/interrupt", { threadId, turnId: activeTurnId }).catch(() => {});
        }
        return { answers: {} };
      }
      if (method === "mcpServer/elicitation/request") {
        const elicit = (params ?? {}) as {
          serverName?: unknown; mode?: unknown; message?: unknown; url?: unknown;
        };
        const serverName = typeof elicit.serverName === "string" && elicit.serverName ? elicit.serverName : "MCP";
        const mode = typeof elicit.mode === "string" ? elicit.mode : "form";
        const message = typeof elicit.message === "string" && elicit.message.trim()
          ? elicit.message.trim()
          : `${serverName} 请求确认`;
        const url = typeof elicit.url === "string" && elicit.url.trim() ? ` (${elicit.url.trim()})` : "";
        const promptText = `[Codex MCP 请求] ${serverName}: ${message}${url}`.slice(0, 4096);
        if (input.askCenter && threadId && activeTurnId && !settled && !cancelled) {
          const answer = await input.askCenter({
            kind: "question",
            text: promptText,
            options: ["允许", "拒绝"],
          }).catch(() => null);
          if (settled || cancelled) return { action: "cancel", content: null, _meta: null };
          if (answer && typeof answer.text === "string" && answer.text.trim()) {
            if (isDeclineReply(answer.text)) {
              return { action: "decline", content: null, _meta: null };
            }
            return { action: "accept", content: mode === "url" ? null : {}, _meta: null };
          }
        }
        if (threadId && activeTurnId && !settled && !cancelled) {
          pendingReport = { kind: "blocked", text: promptText };
          void runner.request("turn/interrupt", { threadId, turnId: activeTurnId }).catch(() => {});
        }
        return { action: "decline", content: null, _meta: null };
      }
      // The reviewer is auto_review: any approval request that still surfaces
      // is forwarded through askCenter when available; otherwise report it as
      // blocked, interrupt the turn, and answer with the schema-correct
      // "grant nothing" response.
      if (method.endsWith("requestApproval") || method === "applyPatchApproval" || method === "execCommandApproval") {
        const detail = typeof payload.command === "string" ? payload.command
          : Array.isArray(payload.command) ? payload.command.join(" ")
          : typeof payload.reason === "string" && payload.reason.trim() ? payload.reason
          : method;
        const promptText = sanitizeSecrets(`[Codex 审批请求] ${detail}`).slice(0, 4096);
        const approveReply = () => {
          if (method === "item/permissions/requestApproval") {
            const requested = payload.permissions && typeof payload.permissions === "object"
              ? payload.permissions
              : {};
            return { permissions: requested, scope: "turn" };
          }
          if (method === "applyPatchApproval" || method === "execCommandApproval") return { decision: "approved" };
          return { decision: "accept" };
        };
        const declineReply = (abortOnLegacy: boolean) => {
          if (method === "item/permissions/requestApproval") return { permissions: {}, scope: "turn" };
          if (method === "applyPatchApproval" || method === "execCommandApproval") {
            return { decision: abortOnLegacy ? "abort" : "denied" };
          }
          return { decision: "decline" };
        };
        if (input.askCenter && threadId && activeTurnId && !settled && !cancelled) {
          const answer = await input.askCenter({
            kind: "question",
            text: promptText,
            options: ["允许", "拒绝"],
          }).catch(() => null);
          if (settled || cancelled) return declineReply(true);
          if (answer && typeof answer.text === "string" && answer.text.trim()) {
            return isDeclineReply(answer.text) ? declineReply(false) : approveReply();
          }
        }
        if (threadId && activeTurnId && !settled && !cancelled) {
          pendingReport = { kind: "blocked", text: `Codex 需要人工审批：${detail}`.slice(0, 4096) };
          void runner.request("turn/interrupt", { threadId, turnId: activeTurnId }).catch(() => {});
        }
        return declineReply(true);
      }
      throw new Error(`unsupported server request ${method}`);
    });

    unsubscribe = runner.onNotification((method, rawParams) => {
      const params = (rawParams ?? {}) as {
        threadId?: string;
        turnId?: string;
        turn?: { id?: string; status?: string; error?: { message?: string } | null; items?: AppThreadItem[] };
        item?: AppThreadItem;
        error?: { message?: string };
        willRetry?: boolean;
      };
      if (params.threadId && threadId && params.threadId !== threadId) return;
      if (options.idleTimeoutMs !== undefined) idleTimer?.refresh();
      switch (method) {
        case "turn/started":
          // Only the turn this run started counts: a stray turn/started must
          // not retarget steer/interrupt or mask the real turn/completed.
          if (params.turn?.id && !activeTurnId) {
            activeTurnId = params.turn.id;
            input.onRuntimeMeta?.({ turnId: activeTurnId });
          }
          if (options.idleTimeoutMs === undefined) clearTimeout(idleTimer);
          input.onActivity?.("event");
          return;
        case "item/started": {
          const tool = toolNameOf(params.item);
          if (tool) {
            input.onActiveTool?.(tool);
            input.onActivity?.("tool");
          } else {
            input.onActivity?.("event");
          }
          return;
        }
        case "item/completed": {
          const item = params.item;
          if (!item) return;
          if (item.type === "agentMessage") {
            if (item.phase === "commentary") {
              if (typeof item.text === "string" && item.text.trim()) {
                input.onProgress?.({ kind: "commentary", text: sanitizeSecrets(item.text) });
              }
            } else if (typeof item.text === "string") {
              // Only a final answer (or the last phase-unknown message) is the
              // outcome; partial answers never overwrite it.
              if (item.phase === "final_answer") finalText = item.text;
              else if (item.phase === null || item.phase === undefined) unphasedText = item.text;
            }
            input.onActivity?.("message");
            return;
          }
          const tool = toolNameOf(item);
          if (tool) {
            input.onActiveTool?.(null);
            input.onProgress?.({ kind: "tools", text: tool });
            input.onActivity?.("tool");
            return;
          }
          return;
        }
        case "turn/completed": {
          const turn = params.turn;
          if (!turn || (activeTurnId && turn.id && turn.id !== activeTurnId)) return;
          input.onActiveTool?.(null);
          input.onActivity?.("result");
          if (!finalText.trim() && Array.isArray(turn.items)) {
            const answer = turn.items.findLast(item =>
              item.type === "agentMessage" && (item.phase === "final_answer" || item.phase === null || item.phase === undefined));
            if (typeof answer?.text === "string") finalText = answer.text;
          }
          const effectiveFinal = finalText.trim() ? finalText : unphasedText;
          if (cancelled) {
            finish(cancelledError());
            return;
          }
          if (pendingReport) {
            finish({ threadId: threadId!, summary: pendingReport.text, report: pendingReport });
            return;
          }
          if (turn.status === "failed" || turn.status === "interrupted") {
            const msg = turn.error?.message ? `codex run failed: ${turn.error.message}` : `codex run failed: turn ${turn.status}`;
            failWith(msg);
            return;
          }
          if (!effectiveFinal.trim()) {
            failWith("codex run failed: the turn ended without a final message");
            return;
          }
          finish({ threadId: threadId!, ...readOutcome(effectiveFinal, Boolean(brief)) });
          return;
        }
        case "error":
          // ErrorNotification: a willRetry error is a transient retry, not a failure.
          if (params.willRetry !== true && typeof params.error?.message === "string") {
            lastError = params.error.message;
          }
          return;
      }
    });

    try {
      let opened: { thread?: { id?: string } } & Parameters<typeof permissionsFromThread>[0];
      if (action === "start") {
        let configured: CodexPermissions = {};
        try {
          const read = await runner.request<{ config?: Record<string, unknown> }>("config/read", { cwd: input.workspace });
          configured = permissionsFromConfig(read?.config);
        } catch {
          // Older or test app-servers without config/read fall back to the Auto floor.
        }
        const startPermissions = resolveEffectivePermissions(configured, explicitPermissions);
        opened = await runner.request("thread/start", {
          cwd: input.workspace,
          developerInstructions: instructions,
          ...(startPermissions.sandbox && { sandbox: startPermissions.sandbox }),
          ...(startPermissions.approvalPolicy && { approvalPolicy: startPermissions.approvalPolicy }),
          ...(startPermissions.approvalsReviewer && { approvalsReviewer: startPermissions.approvalsReviewer }),
          ...(startPermissions.sandbox === "workspace-write" && startPermissions.networkAccess !== undefined && {
            config: { "sandbox_workspace_write.network_access": startPermissions.networkAccess },
          }),
          ...(options.model && { model: options.model }),
        });
      } else {
        try {
          opened = await runner.request(action === "resume" ? "thread/resume" : "thread/fork", {
            threadId: input.threadId,
            cwd: input.workspace,
            developerInstructions: instructions,
            excludeTurns: true,
            ...(options.model && { model: options.model }),
          });
        } catch (cause) {
          throw threadOpenError(cause);
        }
        const inherited = permissionsFromThread(opened);
        if (!Object.keys(inherited).length) {
          throw new Error("could not read the Codex thread's permissions; refusing to continue it with different ones");
        }
      }

      const id = opened.thread?.id;
      const valid = typeof id === "string" && UUID_PATTERN.test(id) &&
        (action === "resume" ? id === input.threadId : action === "fork" ? id !== input.threadId : true);
      if (!valid) {
        throw new Error(`codex run failed: unexpected thread id ${JSON.stringify(id)} (run rejected)`);
      }
      threadId = id!;
      if (options.idleTimeoutMs === undefined) clearTimeout(idleTimer);
      try {
        input.onNativeStarted?.(threadId);
      } catch (cause) {
        throw new Error(`failed to record native Codex startup: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
      }
      if (signal?.aborted) throw cancelledError();
      const started = await runner.request<{ turn?: { id?: string } }>("turn/start", {
        threadId,
        input: [{ type: "text", text: prompt, text_elements: [] }],
        ...(brief && { outputSchema: OUTCOME_SCHEMA }),
      });
      // The turn/start response names the authoritative turn id, in case a
      // stray turn/started notification claimed the slot first.
      if (started.turn?.id && started.turn.id !== activeTurnId) {
        activeTurnId = started.turn.id;
        input.onRuntimeMeta?.({ turnId: activeTurnId });
      }
      return await outcomePromise;
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      finish(error);
      return await outcomePromise;
    } finally {
      clearTimeout(idleTimer);
      clearTimeout(runTimer);
      clearTimeout(graceTimer);
      signal?.removeEventListener("abort", onAbort);
      unsubscribe();
      unsubExit();
      runner.onServerRequest(null);
      // A dead app-server must not be lazily respawned just to unsubscribe.
      if (threadId && runner.isAlive()) {
        await Promise.race([
          runner.request("thread/unsubscribe", { threadId }).catch(() => {}),
          new Promise(resolve => setTimeout(resolve, 2_000)),
        ]);
      }
      await runner.close();
    }
  }

  async function reattach(input: CodexRunInput & { runtimeMeta: Record<string, unknown> }): Promise<CodexRunOutcome | null> {
    if (!input.threadId || !UUID_PATTERN.test(input.threadId)) return null;
    try {
      const { thread } = await appServer().request<{
        thread?: { id: string; status?: { type?: string } };
      }>("thread/read", { threadId: input.threadId, includeTurns: false });
      if (!thread || thread.status?.type === "active") return null;
      const turns = await appServer().request<{
        data: { id: string; status?: string; items?: AppThreadItem[] }[];
      }>("thread/turns/list", { threadId: input.threadId, limit: 5, sortDirection: "desc", itemsView: "summary" });
      const turnId = typeof input.runtimeMeta.turnId === "string" ? input.runtimeMeta.turnId : null;
      // A recorded turnId that no longer resolves is not the turn we ran:
      // falling back to the newest turn would report someone else's result.
      const match = turnId ? (turns.data.find(t => t.id === turnId) ?? null) : turns.data[0];
      if (!match || match.status !== "completed" || !Array.isArray(match.items)) return null;
      const answer = match.items.findLast(item =>
        item.type === "agentMessage" && (item.phase === "final_answer" || item.phase === null || item.phase === undefined));
      if (typeof answer?.text !== "string" || !answer.text.trim()) return null;
      return { threadId: input.threadId, ...readOutcome(answer.text, Boolean(input.brief)) };
    } catch {
      return null;
    }
  }

  async function attach(input: CodexRunInput): Promise<number> {
    assertSafeInput(input, true);
    const instructions = renderPrompt(await loadPromptTemplate(), input, sessionBriefs);
    // Interactive, with the thread's own permissions: the user changes them
    // in Codex as usual. A read-only thread cannot reach the report socket
    // until the user approves the script (see the prompt template).
    const args = [
      ...prefixArgs,
      "resume", input.threadId!,
      "-C", input.workspace,
      ...permissionArgs(await permissionsFor(input, "attach")),
      "-c", `developer_instructions=${tomlString(instructions)}`,
      ...(options.model ? ["-m", options.model] : []),
    ];
    return await new Promise<number>((resolve, reject) => {
      const child = spawnExecutable(command, args, { cwd: input.workspace, env: childEnv(), stdio: "inherit" });
      child.once("error", cause => reject(new Error("failed to spawn codex CLI", { cause })));
      child.once("close", code => resolve(code ?? 1));
    });
  }

  return {
    id: "codex",
    label: "Codex",
    appearance: APPEARANCE,
    capabilities: ["execute", "report", "attach", "resume", "review", "reply", "context", "test", "fork", "quota", "session_goal"],
    sessions: {
      list: workspace => listCodexSessions(appServer(), workspace),
      read: (workspace, sessionId, readOptions) => readCodexSession(appServer(), workspace, sessionId, readOptions),
      discoverWorkspaces: () => discoverCodexWorkspaces(appServer()),
      outline: (workspace, sessionId, options) => outlineCodexSession(appServer(), workspace, sessionId, options),
      projectDocs: workspace => readProjectDocs(workspace),
      threads: workspace => listCodexThreads(appServer(), workspace),
    },
    quota: () => readCodexQuota(appServer()),
    threadPermissions,
    start: input => run(input, "start"),
    resume: input => run(input, "resume"),
    fork: input => run(input, "fork"),
    reattach,
    attach,
    close: async () => {
      await server?.close();
    },
  };
}
