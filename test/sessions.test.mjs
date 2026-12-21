import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createCodexPlugin, summarizeItem } from "../dist/index.js";
import { resolveExecutable } from "../dist/util.js";

const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-codex.mjs");
const dir = mkdtempSync(path.join(os.tmpdir(), "codex-sessions-"));
const workspace = path.join(dir, "ws");
const elsewhere = path.join(dir, "other");
const A = "01a24f60-f772-7543-9708-22292076619a";
const B = "01a1fed5-fabe-7aa3-91ee-15f8b98a852a";
const C = "01a24f97-07b0-74e2-9334-c06c3c0d3d54";
const SUB = "01a24f99-0000-7000-8000-000000000001";

const thread = (id, extra) => ({
  id, forkedFromId: null, parentThreadId: null, preview: "", ephemeral: false, modelProvider: "openai", model: "gpt-x",
  createdAt: 1796628084, updatedAt: 1796628155, status: { type: "notLoaded" }, path: null, cwd: workspace,
  source: "vscode", gitInfo: { branch: "main" }, name: null, ...extra,
});
const user = (id, text) => ({ type: "userMessage", id, clientId: null, content: [{ type: "text", text, text_elements: [] }] });
const agent = (id, text, phase = "final_answer") => ({ type: "agentMessage", id, text, phase });

// 30 items: user / command / assistant repeated, plus reasoning noise.
const items = [];
for (let index = 0; index < 10; index += 1) {
  const turnId = `turn-${index}`;
  items.push({ turnId, item: user(`u${index}`, `prompt ${index} token=abcdef123456`) });
  items.push({ turnId, item: { type: "reasoning", id: `r${index}`, summary: [], content: [] } });
  items.push({ turnId, item: { type: "commandExecution", id: `c${index}`, command: `npm run step${index}`, exitCode: 0 } });
  items.push({ turnId, item: agent(`a${index}`, `answer ${index}`) });
}
const turns = Array.from({ length: 7 }, (_, index) => ({
  id: `t${index}`, items: [user(`u${index}`, `ask ${index}`), agent(`a${index}`, `done ${index}`)], status: "completed",
}));

const fixtures = path.join(dir, "data.json");
const rollout = path.join(dir, "rollout.jsonl");
const goalEvent = (threadId, goal) => ({ type: "event_msg", payload: { type: "thread_goal_updated", threadId, goal } });
writeFileSync(rollout, [
  goalEvent(B, { objective: "old objective", status: "active" }),
  goalEvent(B, { objective: "find bottlenecks\nand fix them", status: "active" }),
  goalEvent(A, { objective: "belongs to another thread", status: "completed" }),
].map(event => JSON.stringify(event)).join("\n"));
writeFileSync(fixtures, JSON.stringify({
  threads: [
    thread(A, { name: "Fix the build", preview: "fix it", path: fixtures }),
    thread(B, { preview: JSON.stringify({ source: "center", action: "start", goal: "Review \"math\".js" }), source: "exec", path: rollout }),
    thread(C, { cwd: elsewhere, forkedFromId: A }),
    thread(SUB, { parentThreadId: A, source: "subAgent" }),
  ],
  items: { [A]: items },
  turns: { [A]: turns, [B]: [{ id: "t", items: [user("u", JSON.stringify({ source: "center", goal: "g" }))], status: "completed" }] },
  goals: { [A]: { objective: "ship v2", status: "active" } },
  rateLimits: {
    ordinaryUsageAllowed: true,
    rateLimits: {},
    rateLimitsByLimitId: {
      codex: {
        limitId: "codex", primary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 1797066021 }, secondary: null,
        credits: { hasCredits: true, unlimited: false, balance: "12" }, planType: "pro", rateLimitReachedType: null,
      },
    },
    accountId: "acct",
  },
}));
const savedCodexData = process.env.FAKE_CODEX_DATA;
const savedCodexLog = process.env.FAKE_CODEX_LOG;
const log = path.join(dir, "log.jsonl");
process.env.FAKE_CODEX_DATA = fixtures;
process.env.FAKE_CODEX_LOG = log;
const plugin = createCodexPlugin({ command: process.execPath, prefixArgs: [fake] });
after(async () => {
  await plugin.close();
  if (savedCodexData === undefined) delete process.env.FAKE_CODEX_DATA;
  else process.env.FAKE_CODEX_DATA = savedCodexData;
  if (savedCodexLog === undefined) delete process.env.FAKE_CODEX_LOG;
  else process.env.FAKE_CODEX_LOG = savedCodexLog;
  rmSync(dir, { recursive: true, force: true });
});

test("list returns the workspace's own threads in the common entry shape", async () => {
  const list = await plugin.sessions.list(workspace);
  assert.deepEqual(list.map(entry => entry.sessionId), [A, B], "other workspaces and subagent threads are excluded");
  assert.deepEqual(Object.keys(list[0]).sort(), ["resumable", "sessionId", "sizeBytes", "title", "updatedAt"]);
  assert.equal(list[0].title, "Fix the build", "Codex's own thread name is the title");
  assert.equal(list[0].sizeBytes, readFileSync(fixtures).length);
  assert.equal(list[1].title, '[center] Review "math".js');
  assert.equal(list[0].updatedAt, new Date(1796628155 * 1000).toISOString());
});

test("threads carries Codex thread facts", async () => {
  const [first] = await plugin.sessions.threads(workspace);
  assert.equal(first.name, "Fix the build");
  assert.equal(first.model, "gpt-x");
  assert.equal(first.source, "vscode");
  assert.equal(first.gitBranch, "main");
});

test("server requests are declined rather than left hanging", async () => {
  await plugin.sessions.list(workspace);
  const replies = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(entry => entry.clientReply);
  assert.equal(replies[0].clientReply.id, "srv-1");
  assert.equal(replies[0].clientReply.error.code, -32601);
});

test("forward reads page through the thread without gaps or repeats", async () => {
  const seen = [];
  let offset = 0;
  let page;
  let pages = 0;
  do {
    page = await plugin.sessions.read(workspace, A, { limitBytes: 120, offsetBytes: offset });
    assert.ok(page.servedBytes <= 120);
    assert.equal(page.sourceFormat, "codex-thread-items");
    assert.equal(page.offsetBytes, offset, "positions count thread items");
    assert.ok(page.nextOffsetBytes > offset);
    seen.push(...page.excerpt.split("\n"));
    offset = page.nextOffsetBytes;
    pages += 1;
  } while (page.truncated && pages < 50);
  assert.equal(page.nextOffsetBytes, 40, "a finished read ends after the last item");
  assert.equal(page.totalBytes, 40);
  assert.equal(seen.length, 30, "reasoning items are skipped, everything else served once");
  assert.equal(seen[0], "[user] prompt 0 token=[redacted]");
  assert.equal(seen[1], "[command] npm run step0 exit=0");
  assert.equal(seen[2], "[assistant] answer 0");
  assert.equal(seen.at(-1), "[assistant] answer 9");
});

test("a tail read returns the latest lines in order", async () => {
  const page = await plugin.sessions.read(workspace, A, { limitBytes: 60, tail: true });
  assert.deepEqual(page.excerpt.split("\n"), ["[command] npm run step9 exit=0", "[assistant] answer 9"]);
  assert.equal(page.truncated, true);
  assert.equal(page.nextOffsetBytes, 40);
});

test("an oversized line is served cut instead of wedging paging", async () => {
  const page = await plugin.sessions.read(workspace, A, { limitBytes: 20 });
  assert.match(page.excerpt, /…\[truncated\]$/);
  const next = await plugin.sessions.read(workspace, A, { limitBytes: 20, offsetBytes: page.nextOffsetBytes });
  assert.notEqual(next.excerpt, page.excerpt);
});

test("reads are limited to the authorized workspace", async () => {
  await assert.rejects(plugin.sessions.read(workspace, C), /does not belong to this workspace/);
  await assert.rejects(plugin.sessions.read(elsewhere, A), /does not belong to this workspace/);
  await assert.rejects(plugin.sessions.read(workspace, "../x"), /must be a UUID/);
  await assert.rejects(plugin.sessions.read(workspace, A, { offsetBytes: -1 }), /non-negative item position/);
  await assert.rejects(plugin.sessions.read(workspace, A, { limitBytes: 0 }), /limitBytes/);
});

test("outline uses turn summaries, the thread name and the Codex goal", async () => {
  const answers = [];
  const outline = await plugin.sessions.outline(workspace, A, { onAnswer: text => answers.push(text) });
  assert.deepEqual(answers, turns.map((_, i) => `done ${i}`));
  assert.ok(!JSON.stringify(outline).includes("done 6"));
  assert.equal(outline.aiTitle, "Fix the build");
  assert.equal(outline.firstPrompt, "ask 0");
  assert.deepEqual(outline.recentPrompts, ["ask 2", "ask 3", "ask 4", "ask 5", "ask 6"]);
  assert.equal(outline.userTurns, 7);
  assert.equal(outline.fromCenter, false);
  assert.deepEqual(outline.goal, { objective: "ship v2", status: "active" });
  assert.equal(outline.forkedFromId, null);
  const center = await plugin.sessions.outline(workspace, B);
  assert.equal(center.fromCenter, true);
  assert.deepEqual(center.recentPrompts, []);
  assert.deepEqual(center.goal, { objective: "find bottlenecks\nand fix them", status: "active" });
  const originalRollout = readFileSync(rollout, "utf8");
  const clear = { type: "event_msg", payload: { type: "thread_goal_cleared", threadId: B } };
  try {
    writeFileSync(rollout, originalRollout + "\n" + JSON.stringify(clear));
    assert.equal((await plugin.sessions.outline(workspace, B)).goal, null);
  } finally {
    writeFileSync(rollout, originalRollout);
  }
});

test("discovered workspaces exist on disk and skip temporary folders", async t => {
  const realDir = path.join(process.cwd(), `.tmp-codex-discover-${randomUUID()}`);
  const missingDir = path.join(process.cwd(), `.tmp-codex-missing-${randomUUID()}`);
  const discoverDir = mkdtempSync(path.join(os.tmpdir(), "codex-discover-"));
  mkdirSync(realDir, { recursive: true });
  t.after(() => {
    rmSync(realDir, { recursive: true, force: true });
    rmSync(discoverDir, { recursive: true, force: true });
  });
  const discoverData = path.join(discoverDir, "data.json");
  writeFileSync(discoverData, JSON.stringify({
    threads: [
      thread(A, { cwd: workspace, updatedAt: 1796628300 }),
      thread(B, { cwd: missingDir, updatedAt: 1796628250 }),
      thread(C, { cwd: realDir, updatedAt: 1796628200 }),
    ],
  }));
  const prevData = process.env.FAKE_CODEX_DATA;
  process.env.FAKE_CODEX_DATA = discoverData;
  const discoverPlugin = createCodexPlugin({ command: process.execPath, prefixArgs: [fake] });
  try {
    assert.deepEqual(await discoverPlugin.sessions.discoverWorkspaces(), [path.resolve(realDir)]);
  } finally {
    await discoverPlugin.close();
    if (prevData === undefined) delete process.env.FAKE_CODEX_DATA;
    else process.env.FAKE_CODEX_DATA = prevData;
  }
});

test("quota reports each metered bucket", async () => {
  const [quota] = await plugin.quota();
  assert.equal(quota.limitId, "codex");
  assert.equal(quota.planType, "pro");
  assert.equal(quota.accountId, "acct");
  assert.deepEqual(quota.primary, { usedPercent: 40, windowMinutes: 10080, resetsAt: new Date(1797066021 * 1000).toISOString() });
  assert.equal(quota.usageAllowed, true);
});

test("summarizeItem renders Codex item kinds", () => {
  assert.equal(summarizeItem(agent("x", "thinking", "commentary")), "[assistant:commentary] thinking");
  assert.equal(summarizeItem({ type: "fileChange", id: "f", changes: [{ path: "a.js", kind: { type: "add" } }] }), "[file_change] add a.js");
  assert.equal(summarizeItem({ type: "mcpToolCall", id: "m", server: "gh", tool: "search" }), "[tool: gh.search]");
  assert.equal(summarizeItem({ type: "contextCompaction", id: "k" }), "[context compacted]");
  assert.equal(summarizeItem({ type: "reasoning", id: "r" }), null);
});

test("project docs include Codex's AGENTS.override.md", async t => {
  const project = mkdtempSync(path.join(os.tmpdir(), "codex-docs-"));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  writeFileSync(path.join(project, "AGENTS.override.md"), "local rules");
  writeFileSync(path.join(project, "AGENTS.md"), "rules");
  const docs = await plugin.sessions.projectDocs(project);
  assert.deepEqual(docs.files.map(file => file.path), ["AGENTS.override.md", "AGENTS.md"]);
});

test("list and discoverWorkspaces pass modelProviders: [] to include all providers", async t => {
  const base = mkdtempSync(path.join(os.tmpdir(), "codex-providers-"));
  const wsA = path.join(process.cwd(), `.tmp-codex-prov-a-${randomUUID()}`);
  const wsB = path.join(process.cwd(), `.tmp-codex-prov-b-${randomUUID()}`);
  mkdirSync(wsA, { recursive: true });
  mkdirSync(wsB, { recursive: true });
  const D = "01a24f99-0000-7000-8000-000000000002";
  const E = "01a24f99-0000-7000-8000-000000000003";
  const provData = path.join(base, "data.json");
  writeFileSync(provData, JSON.stringify({
    defaultProvider: "openai",
    threads: [
      thread(A, { cwd: wsA, modelProvider: "openai", name: "Default provider" }),
      thread(D, { cwd: wsA, modelProvider: "openaiofficial", name: "Official provider" }),
      thread(E, { cwd: wsB, modelProvider: "krill", name: "Custom provider" }),
    ],
  }));
  const prevData = process.env.FAKE_CODEX_DATA;
  process.env.FAKE_CODEX_DATA = provData;
  const provPlugin = createCodexPlugin({ command: process.execPath, prefixArgs: [fake] });
  t.after(async () => {
    await provPlugin.close();
    if (prevData === undefined) delete process.env.FAKE_CODEX_DATA;
    else process.env.FAKE_CODEX_DATA = prevData;
    rmSync(base, { recursive: true, force: true });
    rmSync(wsA, { recursive: true, force: true });
    rmSync(wsB, { recursive: true, force: true });
  });
  const listed = await provPlugin.sessions.threads(wsA);
  assert.deepEqual(listed.map(entry => entry.modelProvider).sort(), ["openai", "openaiofficial"]);
  const discovered = await provPlugin.sessions.discoverWorkspaces();
  assert.deepEqual(discovered.sort(), [path.resolve(wsA), path.resolve(wsB)].sort());
});

test("resolveExecutable resolves bare command names using case-insensitive Path env", t => {
  const dirWithSubdir = mkdtempSync(path.join(os.tmpdir(), "codex-bin-dir-"));
  const binDir = mkdtempSync(path.join(os.tmpdir(), "codex-bin-"));
  const winDir = mkdtempSync(path.join(os.tmpdir(), "codex-win-"));
  t.after(() => {
    rmSync(dirWithSubdir, { recursive: true, force: true });
    rmSync(binDir, { recursive: true, force: true });
    rmSync(winDir, { recursive: true, force: true });
  });
  mkdirSync(path.join(dirWithSubdir, "my-codex"), { recursive: true });
  const bin = path.join(binDir, "my-codex");
  writeFileSync(bin, "#!/bin/sh\n");
  chmodSync(bin, 0o755);
  assert.equal(resolveExecutable("my-codex", { Path: `${dirWithSubdir}${path.delimiter}${binDir}` }), bin);
  assert.equal(resolveExecutable("/abs/codex", { Path: binDir }), "/abs/codex");

  const cliJs = path.join(winDir, "cli.js");
  writeFileSync(cliJs, "console.log('ok');\n");
  writeFileSync(path.join(winDir, "codex.cmd"), '@echo off\r\n"%~dp0\\node.exe" "%dp0%\\cli.js" %*\r\n');
  assert.equal(resolveExecutable("codex", { Path: winDir }, "win32"), cliJs);
});

test("non-project Documents/Codex scratch chats collapse into one workspace for discover/list/read", async t => {
  const base = mkdtempSync(path.join(os.tmpdir(), "codex-scratch-"));
  const rootParent = path.join(process.cwd(), `.tmp-codex-scratch-${randomUUID()}`);
  const scratchRoot = path.join(rootParent, "Documents", "Codex");
  const chatA = path.join(scratchRoot, "2026-11-14", "fen");
  const chatB = path.join(scratchRoot, "2026-10-12", "b");
  const projectDir = path.join(rootParent, "repo");
  mkdirSync(chatA, { recursive: true });
  mkdirSync(chatB, { recursive: true });
  mkdirSync(projectDir, { recursive: true });
  const id1 = "01a24f99-0000-7000-8000-000000000011";
  const id2 = "01a24f99-0000-7000-8000-000000000012";
  const id3 = "01a24f99-0000-7000-8000-000000000013";
  const scratchData = path.join(base, "data.json");
  writeFileSync(scratchData, JSON.stringify({
    threads: [
      thread(id1, { cwd: chatA, name: "Scratch A", updatedAt: 1796628300 }),
      thread(id2, { cwd: chatB, name: "Scratch B", updatedAt: 1796628250 }),
      thread(id3, { cwd: projectDir, name: "Real Project", updatedAt: 1796628200 }),
    ],
    items: {
      [id1]: [{ turnId: "t1", item: user("u1", "hello scratch A") }],
    },
    turns: {
      [id1]: [{ id: "t1", items: [user("u1", "hello scratch A")], status: "completed" }],
    },
  }));
  const prevData = process.env.FAKE_CODEX_DATA;
  process.env.FAKE_CODEX_DATA = scratchData;
  const scratchPlugin = createCodexPlugin({ command: process.execPath, prefixArgs: [fake] });
  t.after(async () => {
    await scratchPlugin.close();
    if (prevData === undefined) delete process.env.FAKE_CODEX_DATA;
    else process.env.FAKE_CODEX_DATA = prevData;
    rmSync(base, { recursive: true, force: true });
    rmSync(rootParent, { recursive: true, force: true });
  });
  const discovered = await scratchPlugin.sessions.discoverWorkspaces();
  assert.deepEqual(discovered, [scratchRoot, projectDir]);
  const list = await scratchPlugin.sessions.list(scratchRoot);
  assert.deepEqual(list.map(entry => entry.sessionId), [id1, id2]);
  const read = await scratchPlugin.sessions.read(scratchRoot, id1);
  assert.match(read.excerpt, /hello scratch A/);
  const outline = await scratchPlugin.sessions.outline(scratchRoot, id1);
  assert.equal(outline.firstPrompt, "hello scratch A");
});
