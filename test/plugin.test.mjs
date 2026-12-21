import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  CANCELLED_MESSAGE, createCodexPlugin, permissionArgs, permissionsFromConfig, permissionsFromThread,
  readOutcome, resolveEffectivePermissions,
} from "../dist/index.js";

const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-codex.mjs");
const THREAD = "01a24f97-07b0-74e2-9334-c06c3c0d3d54";
const OTHER = "01a24f98-10fc-72c1-838c-f3c6f324d1a3";
// What the user last chose in Codex for the existing thread.
const FULL_ACCESS = { sandbox: { type: "dangerFullAccess" }, approvalPolicy: "never", approvalsReviewer: "user" };
const savedEnv = { ...process.env };
const workspace = mkdtempSync(path.join(os.tmpdir(), "codex-plugin-ws-"));
const tempDirs = [workspace];

after(() => {
  process.env = savedEnv;
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function setup(env = {}, options = {}) {
  const logDir = mkdtempSync(path.join(os.tmpdir(), "codex-plugin-log-"));
  tempDirs.push(logDir);
  const log = path.join(logDir, "log.jsonl");
  for (const key of ["FAKE_CODEX_MODE", "FAKE_CODEX_THREAD", "FAKE_CODEX_SETTINGS", "FAKE_CODEX_DATA", "FAKE_CODEX_CONFIG", "FAKE_CODEX_SKIP_INIT_REQ"]) {
    delete process.env[key];
  }
  Object.assign(process.env, {
    FAKE_CODEX_LOG: log,
    FAKE_CODEX_SETTINGS: JSON.stringify(FULL_ACCESS),
    FAKE_CODEX_SKIP_INIT_REQ: "1",
    ...env,
  });
  const plugin = createCodexPlugin({ command: process.execPath, prefixArgs: [fake], ...options });
  const events = () => readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
  const calls = () => events().filter(entry => entry.argv);
  return { plugin, calls, events };
}

const brief = operation => ({ operation, scope: "the workspace", completion: "answered", evidence: "real output" });
const input = extra => ({
  workspace, taskId: "8c1c3c0e-8d7e-4c4b-9f51-1b1c2a2f6d10", bindingId: "5b0f8f4e-3c5d-4d84-a1a5-2a9b8c7d6e5f",
  reportCommand: "/usr/bin/node /opt/worker.js report --state-dir /s 5b0f8f4e-3c5d-4d84-a1a5-2a9b8c7d6e5f",
  goal: "--help me review", ...extra,
});
const flag = (argv, name) => argv[argv.indexOf(name) + 1];
const configs = argv => argv.flatMap((arg, index) => arg === "-c" ? [argv[index + 1]] : []);

test("a delegated start runs via app-server, emits commentary/tools, and unsubscribes", async () => {
  process.env.SUPERAGENT_WORKER_TOKEN = "secret-worker-token-value";
  const { plugin, events } = setup();
  const started = [];
  const activity = [];
  const progress = [];
  const tools = [];
  const outcome = await plugin.start(input({
    brief: brief("review"),
    onNativeStarted: id => started.push(id),
    onActivity: kind => activity.push(kind),
    onProgress: item => progress.push(item),
    onActiveTool: name => tools.push(name),
  }));
  delete process.env.SUPERAGENT_WORKER_TOKEN;
  assert.deepEqual(started, [THREAD]);
  assert.deepEqual(outcome, { threadId: THREAD, summary: "all good" });
  assert.ok(activity.includes("tool"));
  assert.equal(activity.at(-1), "result");
  assert.ok(progress.some(p => p.kind === "commentary" && p.text === "checking workspace"));
  assert.ok(progress.some(p => p.kind === "tools" && p.text.includes("npm")));
  assert.ok(tools.includes("Shell: npm"));
  assert.equal(tools.at(-1), null);

  const log = events();
  const startCall = log.find(e => e.method === "thread/start");
  assert.deepEqual(startCall.env, {}, "worker credentials must not reach Codex");
  assert.equal(startCall.params.cwd, workspace);
  assert.equal(startCall.params.sandbox, "workspace-write");
  assert.equal(startCall.params.approvalPolicy, "on-request");
  assert.equal(startCall.params.approvalsReviewer, "auto_review");
  assert.ok(startCall.params.developerInstructions.length > 10);
  const turnCall = log.find(e => e.method === "turn/start");
  assert.ok(turnCall.params.outputSchema);
  const prompt = JSON.parse(turnCall.params.input[0].text);
  assert.equal(prompt.source, "center");
  assert.equal(prompt.action, "start");
  assert.equal(prompt.goal, "--help me review");
  assert.equal(prompt.afterwards, undefined);
  assert.ok(log.some(e => e.method === "thread/unsubscribe" && e.params.threadId === THREAD));
});

test("turn/steer forwards inline guidance and completes the turn", async () => {
  const { plugin, events } = setup({ FAKE_CODEX_MODE: "wait-steer" });
  let steerFn;
  const run = plugin.start(input({
    brief: brief("execute"),
    registerSteer: fn => { steerFn = fn; },
    onProgress: item => {
      if (item.kind === "commentary") void steerFn("focus on tests");
    },
  }));
  const outcome = await run;
  assert.equal(outcome.summary, "steered: focus on tests");
  const steerCall = events().find(e => e.method === "turn/steer");
  assert.equal(steerCall.params.expectedTurnId, "turn-1");
  assert.equal(steerCall.params.input[0].text, "focus on tests");
});

test("new-thread permissions come from options or the environment", async () => {
  const configured = async (options, env = {}) => {
    const { plugin, events } = setup(env, options);
    await plugin.start(input({ brief: brief("execute") }));
    return events().find(e => e.method === "thread/start").params;
  };
  assert.equal((await configured({}, { SUPERAGENT_CODEX_SANDBOX: "danger-full-access" })).sandbox, "danger-full-access");
  delete process.env.SUPERAGENT_CODEX_SANDBOX;
  const custom = await configured({ permissions: { networkAccess: true, approvalsReviewer: "user" } });
  assert.equal(custom.config["sandbox_workspace_write.network_access"], true);
  assert.equal(custom.approvalsReviewer, "user");
  assert.throws(() => createCodexPlugin({ permissions: { sandbox: "none" } }), /unknown Codex sandbox/);
});

test("continuing a thread keeps the permissions it last ran with", async () => {
  for (const run of ["resume", "fork"]) {
    const { plugin, events } = setup(run === "fork" ? { FAKE_CODEX_THREAD: OTHER } : {});
    await plugin[run](input({ threadId: THREAD, brief: brief("reply") }));
    const req = events().find(e => e.method === `thread/${run}`);
    const params = req.resumed ?? req.params;
    assert.equal(params.sandbox, undefined);
    assert.equal(params.approvalPolicy, undefined);
    assert.equal(params.approvalsReviewer, undefined);
    plugin.close();
  }
  const unreadable = setup({ FAKE_CODEX_SETTINGS: "" });
  await assert.rejects(unreadable.plugin.resume(input({ threadId: THREAD, brief: brief("reply") })),
    /could not open the thread/);
  unreadable.plugin.close();
});

test("thread open failures surface the real cause, including writer locks", async () => {
  const missing = setup({ FAKE_CODEX_SETTINGS: "" });
  await assert.rejects(missing.plugin.resume(input({ threadId: THREAD, brief: brief("reply") })),
    /could not open the thread.*no rollout found/);
  missing.plugin.close();

  const locked = setup({ FAKE_CODEX_MODE: "writer-lock" });
  await assert.rejects(locked.plugin.resume(input({ threadId: THREAD, brief: brief("reply") })),
    /thread is open in another Codex client \(active writer\)/);
  await assert.rejects(locked.plugin.fork(input({ threadId: THREAD, brief: brief("execute") })),
    /active writer/);
  locked.plugin.close();
});

test("thread settings map back to Codex config overrides", () => {
  assert.deepEqual(permissionsFromThread({ sandbox: { type: "readOnly" }, approvalPolicy: "on-request", approvalsReviewer: "auto_review" }),
    { sandbox: "read-only", approvalPolicy: "on-request", approvalsReviewer: "auto_review" });
  assert.deepEqual(permissionsFromThread({ sandbox: { type: "workspaceWrite", networkAccess: true } }),
    { sandbox: "workspace-write", networkAccess: true });
  assert.deepEqual(permissionsFromThread({ sandbox: { type: "externalSandbox" }, approvalPolicy: "bogus" }), {});
  const granular = { granular: { mcp_elicitations: true, rules: false, sandbox_approval: true } };
  assert.deepEqual(permissionArgs(permissionsFromThread({ approvalPolicy: granular })),
    ["-c", "approval_policy={granular={mcp_elicitations=true,rules=false,sandbox_approval=true}}"]);
  assert.deepEqual(permissionsFromThread({ approvalPolicy: { granular: { "x=1}": true } } }), {});
});

test("a question outcome or user-input request becomes a report", async () => {
  const { plugin } = setup({ FAKE_CODEX_MODE: "question" });
  const outcome = await plugin.start(input({ brief: brief("execute") }));
  assert.deepEqual(outcome.report, { kind: "question", text: "Which colour?" });

  const reqInput = setup({ FAKE_CODEX_MODE: "user-input" });
  const asked = await reqInput.plugin.start(input({ brief: brief("execute") }));
  assert.equal(asked.report.kind, "question");
  assert.match(asked.report.text, /Staging or prod/);
  const replies = reqInput.events().filter(e => e.clientReply);
  assert.ok(replies.some(e => e.clientReply.id === "req-1" && e.clientReply.result?.answers &&
    Object.keys(e.clientReply.result.answers).length === 0), "unanswered input is declined with {answers:{}}");
});

test("in-turn questions are answered through askCenter", async () => {
  const { plugin, events } = setup({ FAKE_CODEX_MODE: "user-input" });
  const asked = [];
  const outcome = await plugin.start(input({
    brief: brief("execute"),
    askCenter: async question => {
      asked.push(question);
      return { text: "staging" };
    },
  }));
  assert.equal(asked.length, 1);
  assert.equal(asked[0].kind, "question");
  assert.match(asked[0].text, /Staging or prod/);
  assert.deepEqual(asked[0].options, ["staging", "prod"]);
  assert.equal(outcome.summary, "answered: staging");
  const reply = events().map(e => e.clientReply).find(r => r?.id === "req-1");
  assert.deepEqual(reply.result, { answers: { q1: { answers: ["staging"] } } }, "answer maps to the question id");

  // No usable center answer falls back to reporting the question.
  const silent = setup({ FAKE_CODEX_MODE: "user-input" });
  const fallback = await silent.plugin.start(input({
    brief: brief("execute"),
    askCenter: async () => null,
  }));
  assert.equal(fallback.report.kind, "question");
  assert.match(fallback.report.text, /Staging or prod/);
  assert.ok(silent.events().some(e => e.method === "turn/interrupt"));
});

test("approval requests decline schema-correctly and report blocked", async () => {
  const { plugin, events } = setup({ FAKE_CODEX_MODE: "approvals" });
  const outcome = await plugin.start(input({ brief: brief("execute") }));
  assert.equal(outcome.report.kind, "blocked");
  const replies = Object.fromEntries(
    events().map(e => e.clientReply).filter(Boolean).map(r => [r.id, r.result]));
  assert.deepEqual(replies["srv-p1"], { permissions: {}, scope: "turn" });
  assert.deepEqual(replies["srv-p2"], { decision: "abort" });
  assert.ok(events().some(e => e.method === "turn/interrupt"));

  // item/commandExecution/requestApproval (sent by the fake during initialize)
  // answers with the commandExecution decision shape.
  const exec = setup({ FAKE_CODEX_SKIP_INIT_REQ: "" });
  await exec.plugin.start(input({ brief: brief("execute") }));
  const initReply = exec.events().map(e => e.clientReply).find(r => r?.id === "srv-1");
  assert.deepEqual(initReply.result, { decision: "decline" });
});

test("approval requests route through askCenter when available (accept, decline, and null fallback)", async () => {
  const accepted = setup({ FAKE_CODEX_MODE: "approval-live" });
  const asked = [];
  const acceptOutcome = await accepted.plugin.start(input({
    brief: brief("execute"),
    askCenter: async q => { asked.push(q); return { text: "允许" }; },
  }));
  assert.equal(acceptOutcome.summary, "approval:accept");
  assert.equal(acceptOutcome.report, undefined);
  assert.match(asked[0].text, /npm publish/);
  assert.deepEqual(asked[0].options, ["允许", "拒绝"]);
  accepted.plugin.close();

  const declined = setup({ FAKE_CODEX_MODE: "approval-live" });
  const declineOutcome = await declined.plugin.start(input({
    brief: brief("execute"),
    askCenter: async () => ({ text: "拒绝" }),
  }));
  assert.equal(declineOutcome.summary, "approval:decline");
  assert.equal(declineOutcome.report, undefined);
  declined.plugin.close();

  const fallback = setup({ FAKE_CODEX_MODE: "approval-live" });
  const fallbackOutcome = await fallback.plugin.start(input({
    brief: brief("execute"),
    askCenter: async () => null,
  }));
  assert.equal(fallbackOutcome.report?.kind, "blocked");
  assert.match(fallbackOutcome.report?.text ?? "", /npm publish/);
  assert.ok(fallback.events().some(e => e.method === "turn/interrupt"));
  fallback.plugin.close();
});

test("a stray turn/started does not retarget the run", async () => {
  const { plugin } = setup({ FAKE_CODEX_MODE: "stray-turn" }, { idleTimeoutMs: 3000 });
  const metas = [];
  const outcome = await plugin.start(input({
    brief: brief("execute"),
    onRuntimeMeta: meta => metas.push(meta),
  }));
  assert.equal(outcome.summary, "all good");
  assert.deepEqual(metas, [{ turnId: "turn-1" }]);
});

test("willRetry errors are transient; real error notifications surface", async () => {
  const { plugin } = setup({ FAKE_CODEX_MODE: "retry-error" });
  const outcome = await plugin.start(input({ brief: brief("execute") }));
  assert.equal(outcome.summary, "all good");

  const fatal = setup({ FAKE_CODEX_MODE: "fatal-error" });
  await assert.rejects(fatal.plugin.start(input({ brief: brief("execute") })),
    err => /turn interrupted/.test(err.message) && /stream died/.test(String(err.cause)));
});

test("partial answers never become the turn's final message", async () => {
  const late = setup({ FAKE_CODEX_MODE: "partial-after-final" });
  assert.equal((await late.plugin.start(input({ brief: brief("execute") }))).summary, "all good");
  const only = setup({ FAKE_CODEX_MODE: "partial-only" });
  await assert.rejects(only.plugin.start(input({ brief: brief("execute") })), /without a final message/);
});

test("a dead app-server is not respawned to unsubscribe", async () => {
  const { plugin, events } = setup({ FAKE_CODEX_MODE: "no-turn" });
  await assert.rejects(plugin.start(input({ brief: brief("execute") })), /codex app-server exited/);
  assert.equal(events().some(e => e.method === "thread/unsubscribe"), false);
});

test("resume continues the same thread and rejects another one", async () => {
  const { plugin, events } = setup();
  const outcome = await plugin.resume(input({ threadId: THREAD, brief: brief("reply") }));
  assert.equal(outcome.threadId, THREAD);
  const req = events().find(e => e.method === "thread/resume").resumed;
  assert.equal(req.threadId, THREAD);
  assert.equal(path.resolve(req.cwd), path.resolve(workspace));

  const mismatch = setup({ FAKE_CODEX_THREAD: OTHER });
  await assert.rejects(mismatch.plugin.resume(input({ threadId: THREAD, brief: brief("reply") })), /unexpected thread id/);
  await assert.rejects(plugin.resume(input({ threadId: THREAD })), /requires an authorized brief/);
});

test("fork branches a new thread off the source", async () => {
  const { plugin, events } = setup({ FAKE_CODEX_THREAD: OTHER });
  const outcome = await plugin.fork(input({ threadId: THREAD, brief: brief("execute") }));
  assert.equal(outcome.threadId, OTHER);
  assert.equal(events().find(e => e.method === "thread/fork").params.threadId, THREAD);

  const same = setup({ FAKE_CODEX_THREAD: THREAD });
  await assert.rejects(same.plugin.fork(input({ threadId: THREAD, brief: brief("execute") })), /unexpected thread id/);
});

test("inputs are validated before anything is spawned", async () => {
  const { plugin } = setup();
  await assert.rejects(plugin.start(input({ threadId: THREAD, brief: brief("execute") })), /Codex assigns it/);
  await assert.rejects(plugin.resume(input({ threadId: "not-a-uuid", brief: brief("execute") })), /thread UUID/);
  await assert.rejects(plugin.start(input({ workspace: "relative/dir", brief: brief("execute") })), /workspace/);
  await assert.rejects(plugin.start(input({ reportCommand: "a\nb", brief: brief("execute") })), /reportCommand/);
  await assert.rejects(plugin.start(input({ brief: { ...brief("execute"), operation: "deploy" } })), /Invalid delegated/);
});

test("failed and incomplete turns reject", async () => {
  await assert.rejects(setup({ FAKE_CODEX_MODE: "failed" }).plugin.start(input({ brief: brief("execute") })),
    error => error.message === "codex run failed: model not supported");
  await assert.rejects(setup({ FAKE_CODEX_MODE: "no-turn" }).plugin.start(input({ brief: brief("execute") })),
    /codex app-server exited/);
});

test("cancellation interrupts the turn and rejects cleanly", async () => {
  const { plugin, events } = setup({ FAKE_CODEX_MODE: "hang" });
  const controller = new AbortController();
  const run = plugin.start(input({
    brief: brief("execute"),
    signal: controller.signal,
    onRuntimeMeta: () => controller.abort(),
  }));
  await assert.rejects(run, { message: CANCELLED_MESSAGE });
  assert.ok(events().some(e => e.method === "turn/interrupt"));
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(plugin.start(input({ brief: brief("execute"), signal: aborted.signal })), { message: CANCELLED_MESSAGE });
});

test("a run without native progress is stopped", async () => {
  const { plugin } = setup({ FAKE_CODEX_MODE: "hang" }, { idleTimeoutMs: 300 });
  await assert.rejects(plugin.start(input({ brief: brief("execute") })), /no native progress/);
});

test("reattach recovers a completed turn via thread/read and thread/turns/list", async () => {
  const dataFile = path.join(workspace, "reattach-data.json");
  const { writeFileSync } = await import("node:fs");
  writeFileSync(dataFile, JSON.stringify({
    threads: [{ id: THREAD, cwd: workspace, status: { type: "idle" } }],
    turns: {
      [THREAD]: [{
        id: "turn-9", status: "completed",
        items: [{ type: "agentMessage", phase: "final_answer", text: '{"kind":"done","text":"recovered ok"}' }],
      }],
    },
  }));
  const { plugin } = setup({ FAKE_CODEX_DATA: dataFile });
  const recovered = await plugin.reattach(input({
    threadId: THREAD, brief: brief("execute"), runtimeMeta: { turnId: "turn-9" },
  }));
  assert.deepEqual(recovered, { threadId: THREAD, summary: "recovered ok" });
  // A recorded turnId that no longer resolves is not this run's turn.
  const wrongTurn = await plugin.reattach(input({
    threadId: THREAD, brief: brief("execute"), runtimeMeta: { turnId: "turn-gone" },
  }));
  assert.equal(wrongTurn, null);
  await plugin.close();
});

test("an unbriefed start carries the report contract and session briefs", async () => {
  const { plugin, events } = setup({ FAKE_CODEX_MODE: "plain" }, { sessionBriefs: true });
  const outcome = await plugin.start(input());
  assert.equal(outcome.summary, "plain answer");
  const startCall = events().find(e => e.method === "thread/start");
  const turnCall = events().find(e => e.method === "turn/start");
  assert.equal(turnCall.params.outputSchema, undefined);
  const instructions = startCall.params.developerInstructions;
  assert.match(instructions, /5b0f8f4e-3c5d-4d84-a1a5-2a9b8c7d6e5f/);
  assert.match(instructions, /\/usr\/bin\/node \/opt\/worker\.js report/);
  assert.ok(!instructions.includes("{{"));
  const promptText = turnCall.params.input[0].text;
  assert.ok(promptText.includes(input().goal), "task prompt embeds the goal verbatim");
  assert.ok(promptText.includes(input().taskId), "task prompt identifies taskId");
  assert.match(promptText, /session_brief/, "brief instructions persist in the transcript");
});

test("delegated threads learn session briefs through the persisted prompt", async () => {
  const { plugin, events } = setup({}, { sessionBriefs: true });
  await plugin.start(input({ brief: brief("execute") }));
  const startCall = events().find(e => e.method === "thread/start");
  const turnCall = events().find(e => e.method === "turn/start");
  assert.match(JSON.parse(turnCall.params.input[0].text).afterwards, /session_brief/);
  assert.match(startCall.params.developerInstructions, /afterwards/);
});

test("attach resumes the thread interactively with the report contract", async () => {
  const { plugin, calls } = setup({}, { model: "gpt-test" });
  assert.equal(await plugin.attach(input({ threadId: THREAD })), 0);
  const { argv } = calls()[0];
  assert.deepEqual(argv.slice(0, 2), ["resume", THREAD]);
  assert.equal(flag(argv, "-C"), workspace);
  assert.equal(flag(argv, "-m"), "gpt-test");
  assert.ok(configs(argv).includes('sandbox_mode="danger-full-access"'), "attach keeps the thread's permissions");
  assert.match(configs(argv).find(entry => entry.startsWith("developer_instructions=")) ?? "", /report --state-dir/);
  await assert.rejects(plugin.attach(input()), /thread UUID/);
  plugin.close();
});

test("readOutcome keeps malformed structured answers as text", () => {
  assert.deepEqual(readOutcome('{"kind":"blocked","text":"no access"}', true),
    { summary: "no access", report: { kind: "blocked", text: "no access" } });
  assert.deepEqual(readOutcome('{"kind":"done","text":"ok"}', true), { summary: "ok" });
  assert.deepEqual(readOutcome("not json", true), { summary: "not json" });
  assert.deepEqual(readOutcome('{"kind":"question","text":"x"}', false), { summary: '{"kind":"question","text":"x"}' });
});

test("resolveEffectivePermissions raises weak settings to Auto floor and keeps stronger local config", () => {
  // Missing / weaker settings are raised to workspace-write + on-request + auto_review.
  assert.deepEqual(resolveEffectivePermissions({}), {
    sandbox: "workspace-write",
    approvalPolicy: "on-request",
    approvalsReviewer: "auto_review",
  });
  assert.deepEqual(resolveEffectivePermissions({
    sandbox: "read-only",
    approvalPolicy: "untrusted",
    approvalsReviewer: "user",
  }), {
    sandbox: "workspace-write",
    approvalPolicy: "on-request",
    approvalsReviewer: "auto_review",
  });
  // Higher local settings are preserved without downgrading.
  assert.deepEqual(resolveEffectivePermissions({
    sandbox: "danger-full-access",
    approvalPolicy: "never",
    approvalsReviewer: "guardian_subagent",
  }), {
    sandbox: "danger-full-access",
    approvalPolicy: "never",
    approvalsReviewer: "guardian_subagent",
  });
  assert.deepEqual(resolveEffectivePermissions({
    sandbox: "workspace-write",
    networkAccess: true,
    approvalPolicy: "on-request",
    approvalsReviewer: "user",
  }), {
    sandbox: "workspace-write",
    networkAccess: true,
    approvalPolicy: "on-request",
    approvalsReviewer: "auto_review",
  });
  // Explicit overrides take precedence.
  assert.deepEqual(resolveEffectivePermissions(
    { sandbox: "danger-full-access", approvalPolicy: "never" },
    { sandbox: "read-only" },
  ), {
    sandbox: "read-only",
    approvalPolicy: "never",
  });
  assert.deepEqual(permissionsFromConfig({
    sandbox_mode: "workspace-write",
    sandbox_workspace_write: { network_access: true },
    approval_policy: "on-request",
    approvals_reviewer: "auto_review",
  }), {
    sandbox: "workspace-write",
    networkAccess: true,
    approvalPolicy: "on-request",
    approvalsReviewer: "auto_review",
  });
});

test("start inherits higher local config/read permissions instead of downgrading", async () => {
  const { plugin, events } = setup({
    FAKE_CODEX_CONFIG: JSON.stringify({
      sandbox_mode: "danger-full-access",
      approval_policy: "never",
    }),
  });
  await plugin.start(input({ brief: brief("execute") }));
  const startCall = events().find(e => e.method === "thread/start");
  assert.equal(startCall.params.sandbox, "danger-full-access");
  assert.equal(startCall.params.approvalPolicy, "never");
  plugin.close();
});

test("mcpServer/elicitation/request routes through askCenter and handles accept, decline, and missing asker", async () => {
  // Accept via askCenter.
  const accepted = setup({ FAKE_CODEX_MODE: "elicitation" });
  const asked = [];
  const acceptOutcome = await accepted.plugin.start(input({
    brief: brief("execute"),
    askCenter: async q => { asked.push(q); return { text: "允许" }; },
  }));
  assert.equal(acceptOutcome.summary, "elicit:accept");
  assert.equal(acceptOutcome.report, undefined);
  assert.match(asked[0].text, /computer_use/);
  assert.match(asked[0].text, /Chrome/);
  accepted.plugin.close();

  // Decline via askCenter.
  const declined = setup({ FAKE_CODEX_MODE: "elicitation" });
  const declineOutcome = await declined.plugin.start(input({
    brief: brief("execute"),
    askCenter: async () => ({ text: "拒绝" }),
  }));
  assert.equal(declineOutcome.summary, "elicit:decline");
  declined.plugin.close();

  // No askCenter: interrupts turn and reports blocked.
  const blocked = setup({ FAKE_CODEX_MODE: "elicitation" });
  const blockedOutcome = await blocked.plugin.start(input({ brief: brief("execute") }));
  assert.equal(blockedOutcome.report?.kind, "blocked");
  assert.match(blockedOutcome.report?.text ?? "", /computer_use/);
  blocked.plugin.close();
});
