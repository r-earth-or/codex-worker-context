#!/usr/bin/env node
// A stand-in for the Codex CLI. Behaviour is driven by FAKE_CODEX_* variables:
//   FAKE_CODEX_LOG    file that receives {argv, stdin, env} of each exec/resume
//   FAKE_CODEX_MODE   exec scenario (see below)
//   FAKE_CODEX_THREAD thread id reported by exec (default a fixed UUIDv7)
//   FAKE_CODEX_DATA   JSON file with app-server fixtures {threads, items, turns, goals, rateLimits, settings}
//   FAKE_CODEX_SETTINGS JSON thread/resume settings for any thread (permission inheritance)
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
const emit = event => process.stdout.write(`${JSON.stringify(event)}\n`);

if (argv[0] === "app-server") appServer();
else exec();

function readStdin() {
  return new Promise(resolve => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", chunk => data += chunk);
    process.stdin.on("end", () => resolve(data));
  });
}

async function exec() {
  const stdin = argv[0] === "exec" ? await readStdin() : "";
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith("SUPERAGENT_")));
  if (process.env.FAKE_CODEX_LOG) {
    appendFileSync(process.env.FAKE_CODEX_LOG, `${JSON.stringify({ argv, stdin, env, cwd: process.cwd() })}\n`);
  }
  if (argv[0] !== "exec") process.exit(0); // interactive resume (attach)
  const mode = process.env.FAKE_CODEX_MODE ?? "done";
  const thread = process.env.FAKE_CODEX_THREAD ?? "01a24f97-07b0-74e2-9334-c06c3c0d3d54";
  emit({ type: "thread.started", thread_id: thread });
  emit({ type: "item.completed", item: { id: "item_0", type: "error", message: "config notice" } });
  emit({ type: "turn.started" });
  if (mode === "hang") {
    setInterval(() => {}, 1000);
    return;
  }
  if (mode === "failed") {
    emit({ type: "error", message: "model not supported" });
    emit({ type: "turn.failed", error: { message: "model not supported" } });
    process.exit(1);
  }
  if (mode === "no-turn") process.exit(0);
  emit({ type: "item.completed", item: { id: "item_1", type: "agent_message", text: "checking" } });
  emit({ type: "item.started", item: { id: "item_2", type: "command_execution", command: "npm test", aggregated_output: "", exit_code: null, status: "in_progress" } });
  emit({ type: "item.completed", item: { id: "item_2", type: "command_execution", command: "npm test", aggregated_output: "ok", exit_code: 0, status: "completed" } });
  emit({ type: "item.completed", item: { id: "item_3", type: "file_change", changes: [{ path: "/w/a.js", kind: "update" }], status: "completed" } });
  const final = mode === "question"
    ? JSON.stringify({ kind: "question", text: "Which colour?" })
    : mode === "plain" ? "plain answer" : JSON.stringify({ kind: "done", text: "all good" });
  emit({ type: "item.completed", item: { id: "item_4", type: "agent_message", text: final } });
  emit({ type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 4, output_tokens: 3, reasoning_output_tokens: 1 } });
}

function appServer() {
  const data = process.env.FAKE_CODEX_DATA ? JSON.parse(readFileSync(process.env.FAKE_CODEX_DATA, "utf8")) : {};
  const mode = process.env.FAKE_CODEX_MODE ?? "done";
  const defaultThread = process.env.FAKE_CODEX_THREAD ?? "01a24f97-07b0-74e2-9334-c06c3c0d3d54";
  const defaultSettings = process.env.FAKE_CODEX_SETTINGS ? JSON.parse(process.env.FAKE_CODEX_SETTINGS) : null;
  const log = entry => {
    if (process.env.FAKE_CODEX_LOG) appendFileSync(process.env.FAKE_CODEX_LOG, `${JSON.stringify(entry)}\n`);
  };
  const send = message => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const notify = (method, params) => send({ method, params });
  const page = (list, cursor, limit, direction) => {
    const ordered = direction === "desc" ? [...list].reverse() : list;
    const start = cursor ? Number(cursor) : 0;
    const end = start + (limit ?? 100);
    return { data: ordered.slice(start, end), nextCursor: end < ordered.length ? String(end) : null, backwardsCursor: null };
  };
  let initialized = false;
  let activeThreadId = null;
  let activeTurnId = "turn-1";
  let turnTimer = null;
  let pendingQuestion = null;
  let pendingElicit = null;
  let pendingApproval = null;
  createInterface({ input: process.stdin }).on("line", line => {
    const message = JSON.parse(line);
    if (message.id === undefined) {
      if (message.method === "initialized") initialized = true;
      return;
    }
    if (message.method === undefined) {
      log({ clientReply: message });
      // A non-empty requestUserInput answer resumes the turn: one final message
      // carrying what the center answered, then completion.
      if (pendingQuestion && message.id === "req-1" && message.result &&
          Object.keys(message.result.answers ?? {}).length > 0) {
        const { threadId } = pendingQuestion;
        pendingQuestion = null;
        const answer = Object.values(message.result.answers)[0]?.answers?.[0] ?? "";
        const final = JSON.stringify({ kind: "done", text: `answered: ${answer}` });
        notify("item/completed", { threadId, turnId: activeTurnId, item: { id: "a1", type: "agentMessage", phase: "final_answer", text: final } });
        notify("turn/completed", { threadId, turnId: activeTurnId, turn: { id: activeTurnId, status: "completed" } });
      }
      if (pendingElicit && message.id === "req-elicit" && message.result) {
        const { threadId } = pendingElicit;
        pendingElicit = null;
        const final = JSON.stringify({ kind: "done", text: `elicit:${message.result.action}` });
        notify("item/completed", { threadId, turnId: activeTurnId, item: { id: "a1", type: "agentMessage", phase: "final_answer", text: final } });
        notify("turn/completed", { threadId, turnId: activeTurnId, turn: { id: activeTurnId, status: "completed" } });
      }
      if (pendingApproval && message.id === "req-approve" && message.result) {
        const { threadId } = pendingApproval;
        pendingApproval = null;
        const final = JSON.stringify({ kind: "done", text: `approval:${message.result.decision}` });
        notify("item/completed", { threadId, turnId: activeTurnId, item: { id: "a1", type: "agentMessage", phase: "final_answer", text: final } });
        notify("turn/completed", { threadId, turnId: activeTurnId, turn: { id: activeTurnId, status: "completed" } });
      }
      return;
    }
    const params = message.params ?? {};
    const reply = result => send({ id: message.id, result });
    const fail = text => send({ id: message.id, error: { code: -32600, message: text } });
    if (message.method === "initialize") {
      // Ask the client something before answering in read-only mode, as a real server may.
      if (!process.env.FAKE_CODEX_SKIP_INIT_REQ) {
        send({ id: "srv-1", method: "item/commandExecution/requestApproval", params: {} });
      }
      return reply({ userAgent: "fake", codexHome: "/fake", platformFamily: "unix", platformOs: "linux" });
    }
    if (!initialized) return fail("not initialized");
    const threads = data.threads ?? [];
    const thread = threads.find(entry => entry.id === params.threadId);
    switch (message.method) {
      case "config/read": {
        log({ method: "config/read", params });
        const config = data.config ?? (process.env.FAKE_CODEX_CONFIG ? JSON.parse(process.env.FAKE_CODEX_CONFIG) : {});
        return reply({ config, origins: {}, layers: null });
      }
      case "thread/list": {
        const matchesCwd = entry => !params.cwd || (Array.isArray(params.cwd) ? params.cwd.includes(entry.cwd) : entry.cwd === params.cwd);
        let list = threads.filter(matchesCwd);
        if (params.sourceKinds) list = list.filter(entry => params.sourceKinds.includes(entry.source));
        if (Array.isArray(params.modelProviders)) {
          if (params.modelProviders.length > 0) {
            list = list.filter(entry => params.modelProviders.includes(entry.modelProvider));
          }
        } else {
          const defaultProvider = data.defaultProvider ?? "openai";
          list = list.filter(entry => (entry.modelProvider ?? defaultProvider) === defaultProvider);
        }
        return reply(page(list, params.cursor, params.limit, "asc"));
      }
      case "thread/read":
        return thread ? reply({ thread }) : fail(`thread not loaded: ${params.threadId}`);
      case "thread/items/list":
        return reply(page(data.items?.[params.threadId] ?? [], params.cursor, params.limit, params.sortDirection));
      case "thread/turns/list":
        return reply(page(data.turns?.[params.threadId] ?? [], params.cursor, params.limit, params.sortDirection));
      case "thread/start": {
        log({ method: "thread/start", params, env: Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("SUPERAGENT_"))) });
        activeThreadId = defaultThread;
        return reply({
          thread: { id: activeThreadId },
          sandbox: { type: "workspaceWrite" },
          approvalPolicy: params.approvalPolicy ?? "on-request",
          approvalsReviewer: params.approvalsReviewer ?? "auto_review",
        });
      }
      case "thread/resume": {
        log({ method: "thread/resume", resumed: params });
        activeThreadId = defaultThread;
        if (mode === "writer-lock") return fail(`failed to acquire thread writer lock: ${params.threadId} already has an active writer`);
        const settings = data.settings?.[params.threadId] ?? defaultSettings;
        return settings
          ? reply({ thread: thread ?? { id: activeThreadId }, ...settings })
          : fail(`no rollout found for thread id ${params.threadId}`);
      }
      case "thread/fork": {
        log({ method: "thread/fork", params });
        activeThreadId = defaultThread;
        if (mode === "writer-lock") return fail(`failed to acquire thread writer lock: ${params.threadId} already has an active writer`);
        const settings = data.settings?.[params.threadId] ?? defaultSettings;
        return settings
          ? reply({ thread: { id: activeThreadId }, ...settings })
          : fail(`no rollout found for thread id ${params.threadId}`);
      }
      case "turn/start": {
        log({ method: "turn/start", params });
        reply({ turn: { id: activeTurnId } });
        if (mode === "hang") {
          notify("turn/started", { threadId: params.threadId, turn: { id: activeTurnId } });
          return;
        }
        if (mode === "no-turn") {
          notify("turn/started", { threadId: params.threadId, turn: { id: activeTurnId } });
          setTimeout(() => process.exit(0), 20);
          return;
        }
        notify("turn/started", { threadId: params.threadId, turn: { id: activeTurnId } });
        if (mode === "stray-turn") {
          // A turn the client did not start must not retarget the active run.
          notify("turn/started", { threadId: params.threadId, turn: { id: "turn-stray" } });
        }
        if (mode === "failed") {
          notify("turn/completed", { threadId: params.threadId, turn: { id: activeTurnId, status: "failed", error: { message: "model not supported" } } });
          return;
        }
        if (mode === "user-input") {
          pendingQuestion = { threadId: params.threadId };
          send({ id: "req-1", method: "item/tool/requestUserInput", params: {
            threadId: params.threadId, turnId: activeTurnId, itemId: "ui-1", isBlocking: true, autoResolutionMs: null,
            questions: [{
              id: "q1", header: "Env", question: "Staging or prod?", isOther: true, isSecret: false,
              options: [{ label: "staging", description: "Deploy to staging" }, { label: "prod", description: "Deploy to production" }],
            }],
          } });
          return;
        }
        if (mode === "elicitation") {
          pendingElicit = { threadId: params.threadId };
          send({ id: "req-elicit", method: "mcpServer/elicitation/request", params: {
            threadId: params.threadId, turnId: activeTurnId, serverName: "computer_use", mode: "form",
            message: "Allow access to Chrome?", requestedSchema: { type: "object", properties: {} },
            _meta: null, environmentId: null,
          } });
          return;
        }
        if (mode === "approval-live") {
          pendingApproval = { threadId: params.threadId };
          send({ id: "req-approve", method: "item/commandExecution/requestApproval", params: {
            threadId: params.threadId, turnId: activeTurnId, command: "npm publish",
          } });
          return;
        }
        if (mode === "approvals") {
          send({ id: "srv-p1", method: "item/permissions/requestApproval", params: { threadId: params.threadId, turnId: activeTurnId, reason: "needs network" } });
          send({ id: "srv-p2", method: "execCommandApproval", params: { conversationId: params.threadId, callId: "c1", command: ["rm", "-rf", "/tmp/x"], reason: null } });
          return;
        }
        if (mode === "retry-error") {
          // A transient error the server will retry is not a failure.
          notify("error", { threadId: params.threadId, turnId: activeTurnId, willRetry: true, error: { message: "stream hiccup" } });
        }
        if (mode === "fatal-error") {
          // A non-retryable error notification, then the turn dies without its own error field.
          notify("error", { threadId: params.threadId, turnId: activeTurnId, willRetry: false, error: { message: "stream died" } });
          notify("turn/completed", { threadId: params.threadId, turnId: activeTurnId, turn: { id: activeTurnId, status: "interrupted", error: null } });
          return;
        }
        if (mode === "wait-steer") {
          notify("item/completed", { threadId: params.threadId, turnId: activeTurnId, item: { id: "c1", type: "agentMessage", phase: "commentary", text: "working on step 1" } });
          return;
        }
        turnTimer = setTimeout(() => {
          notify("item/completed", { threadId: params.threadId, turnId: activeTurnId, item: { id: "c1", type: "agentMessage", phase: "commentary", text: "checking workspace" } });
          notify("item/started", { threadId: params.threadId, turnId: activeTurnId, item: { id: "t1", type: "commandExecution", command: "npm test" } });
          notify("item/completed", { threadId: params.threadId, turnId: activeTurnId, item: { id: "t1", type: "commandExecution", command: "npm test" } });
          notify("item/completed", { threadId: params.threadId, turnId: activeTurnId, item: { id: "f1", type: "fileChange", changes: [{ path: "/w/a.js", kind: "update" }] } });
          const final = mode === "question"
            ? JSON.stringify({ kind: "question", text: "Which colour?" })
            : mode === "plain" ? "plain answer" : JSON.stringify({ kind: "done", text: "all good" });
          if (mode !== "partial-only") {
            notify("item/completed", { threadId: params.threadId, turnId: activeTurnId, item: { id: "a1", type: "agentMessage", phase: "final_answer", text: final } });
          }
          if (mode === "partial-after-final" || mode === "partial-only") {
            // A partial answer never counts as the turn's final message.
            notify("item/completed", { threadId: params.threadId, turnId: activeTurnId, item: { id: "a2", type: "agentMessage", phase: "partial_answer", text: JSON.stringify({ kind: "done", text: "partial junk" }) } });
          }
          notify("turn/completed", { threadId: params.threadId, turnId: activeTurnId, turn: { id: activeTurnId, status: "completed" } });
        }, 15);
        return;
      }
      case "turn/steer": {
        log({ method: "turn/steer", params });
        reply({ turnId: params.expectedTurnId });
        const final = JSON.stringify({ kind: "done", text: `steered: ${params.input?.[0]?.text ?? ""}` });
        notify("item/completed", { threadId: params.threadId, turnId: activeTurnId, item: { id: "a2", type: "agentMessage", phase: "final_answer", text: final } });
        notify("turn/completed", { threadId: params.threadId, turnId: activeTurnId, turn: { id: activeTurnId, status: "completed" } });
        return;
      }
      case "turn/interrupt": {
        log({ method: "turn/interrupt", params });
        clearTimeout(turnTimer);
        reply({});
        notify("turn/completed", { threadId: params.threadId, turnId: activeTurnId, turn: { id: activeTurnId, status: "interrupted" } });
        return;
      }
      case "thread/unsubscribe":
        log({ method: "thread/unsubscribe", params });
        return reply({ status: "unsubscribed" });
      case "thread/goal/get":
        return reply({ goal: data.goals?.[params.threadId] ?? null });
      case "account/rateLimits/read":
        return reply(data.rateLimits);
      default:
        return fail(`unknown method ${message.method}`);
    }
  });
}
