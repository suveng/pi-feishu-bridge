/**
 * /compact（飞书侧 Pi 原生会话压缩）行为测试。
 *
 * 安全关键用例（必红自检对象：把对应门拆掉这些用例必须变红）：
 *   - TC-COMPACT-03 私聊门：群聊发 /compact → 拒绝，零 compact 调用；
 *   - TC-COMPACT-04 身份门：senderOpenId 缺失 → 拒绝（fail-closed），零 compact 调用；
 *   - TC-COMPACT-05 owner 门：会话 key 与发送者本人 p2p key 不一致 → 拒绝，零 compact 调用。
 * 其余：命令解析、成功卡带 token 数字与「历史保留」口径、provider 报错原样 surfaced、
 * 无会话 / busy / 无可压缩、runtime 层 compact 入参（customInstructions）与排队串行。
 *
 * 不联网：假 transport / 假会话（注入 sessions map，与 pi-runtime-sync.test.ts 同手法）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// 隔离实例数据目录与 HOME：不得碰真实工作区的 .pi/feishu 与真实 ~/.pi
const dataDir = mkdtempSync(join(tmpdir(), "feishu-compact-data-"));
const homeDir = mkdtempSync(join(tmpdir(), "feishu-compact-home-"));
process.env.FEISHU_DATA_DIR = dataDir;
process.env.HOME = homeDir;

const { parseBotCommand, getCommandList } = await import("../src/feishu/messages.ts");
const { FEISHU_SLASH_COMMANDS } = await import("../src/feishu/slash-commands.ts");
const { handleFeishuCommand } = await import("../src/feishu/message-commands.ts");
const { buildCompactSuccessCard, buildCompactFailureCard, formatCompactTokens } = await import("../src/feishu/compact-cards.ts");
const { PiConversationRuntime } = await import("../src/adapters/pi/PiConversationRuntime.ts");

const OWNER = "ou_owner";
const dirs: string[] = [dataDir, homeDir];

test.after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

let msgSeq = 0;
function msg(text: string, sender: string | undefined = OWNER, chatType: "p2p" | "group" = "p2p") {
  msgSeq += 1;
  return {
    messageId: `om_${msgSeq}`,
    chatId: chatType === "p2p" ? "oc_p2p" : "oc_group",
    chatType,
    senderOpenId: sender,
    msgType: "text",
    content: JSON.stringify({ text }),
  } as any;
}

/** 假 transport：记录回卡/回文本 */
function makeTransport() {
  const cards: Array<{ id: string; card: any }> = [];
  const texts: Array<{ id: string; text: string }> = [];
  return {
    cards,
    texts,
    transport: {
      replyCard: async (id: string, card: any) => { cards.push({ id, card }); },
      replyText: async (id: string, text: string) => { texts.push({ id, text }); },
    } as any,
  };
}

/** 假 runtime（命令层测试用）：记录 compactConversation 调用，返回给定结果 */
function makeConversations(result: any, opts?: { hasActiveRun?: boolean }) {
  const calls: Array<{ key: string; instructions?: string }> = [];
  const conversations = {
    getStatus: () => ({ cwd: "/ws", hasActiveRun: Boolean(opts?.hasActiveRun), activeStopped: false }),
    compactConversation: async (key: string, instructions?: string) => {
      calls.push({ key, instructions });
      return result;
    },
  };
  return { conversations, calls };
}

const cardText = (c: any) => JSON.stringify(c);

/* ---------------- 解析与注册 ---------------- */

test("TC-COMPACT-01 解析：/compact 与 /compact <重点>（含多行），不抢近似命令", () => {
  assert.deepEqual(parseBotCommand("/compact"), { name: "compact" });
  assert.deepEqual(parseBotCommand("/compact 保留结论和待办"), { name: "compact", instructions: "保留结论和待办" });
  assert.deepEqual(parseBotCommand("/compact  保留结论  "), { name: "compact", instructions: "保留结论" });
  assert.deepEqual(parseBotCommand("/compact 第一行\n第二行"), { name: "compact", instructions: "第一行\n第二行" });
  // 近似命令与普通文本不得命中
  assert.equal(parseBotCommand("/compactx"), undefined);
  assert.equal(parseBotCommand("/compact-foo"), undefined);
  assert.equal(parseBotCommand("帮我 compact 一下"), undefined);
  // 既有命令不受影响
  assert.deepEqual(parseBotCommand("/stop"), { name: "stop" });
  assert.deepEqual(parseBotCommand("/status"), { name: "status" });
});

test("TC-COMPACT-02 /commands 列表与飞书斜杠面板都注册了 compact", () => {
  assert.ok(getCommandList().includes("/compact"), "/commands 必须列出 /compact");
  const spec = FEISHU_SLASH_COMMANDS.find((s) => s.command === "compact");
  assert.ok(spec, "斜杠面板注册表必须有 compact");
  assert.ok(spec!.zh.includes("私聊"), "描述必须说明仅私聊");
  assert.ok(/^[a-z][a-z0-9_-]{0,31}$/.test(spec!.command), "命令名必须符合平台约束");
});

/* ---------------- 命令层：门（fail-closed，必红自检对象） ---------------- */

test("TC-COMPACT-03 私聊门：群聊发 /compact → 拒绝，零 compact 调用", async () => {
  const { conversations, calls } = makeConversations({ status: "compacted", tokensBefore: 1, estimatedTokensAfter: 1 });
  const t = makeTransport();
  const handled = await handleFeishuCommand(
    { conversations, getTransport: () => t.transport, hooks: {} } as any,
    msg("/compact", OWNER, "group"),
    `group:oc_group`,
    "/compact",
  );
  assert.equal(handled, true);
  assert.equal(calls.length, 0, "群聊绝不能触达 compact");
  assert.ok(t.texts.some((x) => x.text.includes("私聊")), "必须回私聊限制说明");
});

test("TC-COMPACT-04 身份门：senderOpenId 缺失 → 拒绝（fail-closed），零 compact 调用", async () => {
  const { conversations, calls } = makeConversations({ status: "compacted", tokensBefore: 1, estimatedTokensAfter: 1 });
  const t = makeTransport();
  await handleFeishuCommand(
    { conversations, getTransport: () => t.transport, hooks: {} } as any,
    msg("/compact", ""),
    "p2p:",
    "/compact",
  );
  assert.equal(calls.length, 0, "身份缺失绝不能触达 compact");
  assert.ok(t.texts.some((x) => x.text.includes("fail-closed")), "必须明示 fail-closed 拒绝");
});

test("TC-COMPACT-05 owner 门：会话 key 不是发送者本人的 p2p key → 拒绝，零 compact 调用", async () => {
  const { conversations, calls } = makeConversations({ status: "compacted", tokensBefore: 1, estimatedTokensAfter: 1 });
  const t = makeTransport();
  await handleFeishuCommand(
    { conversations, getTransport: () => t.transport, hooks: {} } as any,
    msg("/compact", OWNER),
    "p2p:ou_other",
    "/compact",
  );
  assert.equal(calls.length, 0, "绝不能压缩别人的会话");
  assert.ok(t.texts.some((x) => x.text.includes("fail-closed")), "必须明示 fail-closed 拒绝");
});

/* ---------------- 命令层：成功 / 失败 / 预期内结局 ---------------- */

test("TC-COMPACT-06 成功：compact 按 key+重点调用，结果卡带 token 数字与历史保留口径", async () => {
  const { conversations, calls } = makeConversations({
    status: "compacted",
    tokensBefore: 97105,
    estimatedTokensAfter: 49535,
    instructions: "保留结论和待办",
  });
  const t = makeTransport();
  const handled = await handleFeishuCommand(
    { conversations, getTransport: () => t.transport, hooks: {} } as any,
    msg("/compact 保留结论和待办"),
    `p2p:${OWNER}`,
    "/compact 保留结论和待办",
  );
  assert.equal(handled, true);
  assert.deepEqual(calls, [{ key: `p2p:${OWNER}`, instructions: "保留结论和待办" }], "必须压缩本人会话且带上压缩重点");
  assert.equal(t.cards.length, 1, "成功必须回一张卡");
  const text = cardText(t.cards[0].card);
  assert.ok(text.includes("97k"), "卡片必须带压缩前 token 数（97105→97k）");
  assert.ok(text.includes("50k"), "卡片必须带压缩后 token 数（49535→50k）");
  assert.ok(text.includes("历史"), "必须说明历史保留");
  assert.ok(text.includes("保留结论和待办"), "压缩重点要回显");
  assert.ok(t.texts.some((x) => x.text.includes("正在压缩")), "空闲时先给进度预告");
  // 静态卡：无回调 value 按钮（不需要 card-actions 分派）
  assert.ok(!text.includes('"value"'), "结果卡必须是静态卡");
});

test("TC-COMPACT-07 失败：provider 报错文本原样进失败卡，绝不裸一句出错", async () => {
  const { conversations } = makeConversations({ status: "failed", message: "Connection error.: read ECONNRESET" });
  const t = makeTransport();
  await handleFeishuCommand(
    { conversations, getTransport: () => t.transport, hooks: {} } as any,
    msg("/compact"),
    `p2p:${OWNER}`,
    "/compact",
  );
  assert.equal(t.cards.length, 1, "失败必须回卡（带具体原因）");
  const text = cardText(t.cards[0].card);
  assert.ok(text.includes("ECONNRESET"), "provider 报错必须原样 surfaced");
  assert.ok(text.includes("失败"), "必须明示失败");
});

test("TC-COMPACT-08 busy / 无会话 / 无可压缩：回可读原因，busy 指引 /stop", async () => {
  for (const [result, needle] of [
    [{ status: "busy", message: "当前正在生成回复，/compact 会中止这一轮且不会自动续跑。请等回复完成，或先发送 /stop 再执行 /compact。" }, "/stop"],
    [{ status: "no_session", message: "当前还没有会话内容：先发一条消息建立会话，再使用 /compact。" }, "还没有会话内容"],
    [{ status: "nothing", message: "会话内容还很少，Pi 认为没有可压缩的历史（Nothing to compact）。" }, "Nothing to compact"],
  ] as Array<[any, string]>) {
    const { conversations } = makeConversations(result);
    const t = makeTransport();
    await handleFeishuCommand(
      { conversations, getTransport: () => t.transport, hooks: {} } as any,
      msg("/compact"),
      `p2p:${OWNER}`,
      "/compact",
    );
    assert.ok(t.texts.some((x) => x.text.includes(needle)), `必须回可读原因：${needle}`);
    assert.equal(t.cards.length, 0, "预期内结局不回结果卡");
  }
});

test("TC-COMPACT-09 busy 时不发「正在压缩」预告（避免先喊一嗓子再拒绝）", async () => {
  const { conversations } = makeConversations(
    { status: "busy", message: "当前正在生成回复，请先 /stop。" },
    { hasActiveRun: true },
  );
  const t = makeTransport();
  await handleFeishuCommand(
    { conversations, getTransport: () => t.transport, hooks: {} } as any,
    msg("/compact"),
    `p2p:${OWNER}`,
    "/compact",
  );
  assert.ok(!t.texts.some((x) => x.text.includes("正在压缩")), "busy 不该有进度预告");
});

/* ---------------- 卡片结构 ---------------- */

test("TC-COMPACT-10 卡片结构：成功/失败卡都有 header/config/markdown，token 缩写与 /status 同口径", () => {
  const ok = buildCompactSuccessCard({ status: "compacted", tokensBefore: 97105, estimatedTokensAfter: 49535 });
  assert.equal(ok.header.template, "green");
  assert.ok(ok.config, "必须带 sharedCardConfig");
  assert.ok(ok.elements.every((e: any) => e.tag === "markdown"), "静态卡只含 markdown");
  const afterUnknown = buildCompactSuccessCard({ status: "compacted", tokensBefore: 1200000, estimatedTokensAfter: null });
  assert.ok(cardText(afterUnknown).includes("1.2M"), "百万级缩写 1.2M");
  assert.ok(cardText(afterUnknown).includes("未知"), "估算缺失时诚实写未知");
  const bad = buildCompactFailureCard("413 Payload is too large, the max ContentLength is 10485760.");
  assert.equal(bad.header.template, "red");
  assert.ok(cardText(bad).includes("10485760"), "具体报错数字要保留");
  assert.equal(formatCompactTokens(999), "999");
  assert.equal(formatCompactTokens(97105), "97k");
});

/* ---------------- runtime 层：真实 PiConversationRuntime + 假会话 ---------------- */

function makeRuntime() {
  const wsDir = mkdtempSync(join(tmpdir(), "feishu-compact-ws-"));
  dirs.push(wsDir);
  const runtime = new PiConversationRuntime(wsDir);
  return runtime;
}

function fakeSession(opts?: { compactImpl?: (instructions?: string) => Promise<any>; sessionFile?: string }) {
  const calls: Array<string | undefined> = [];
  const session = {
    sessionId: "s-compact",
    sessionFile: opts?.sessionFile,
    messages: [],
    compact: async (instructions?: string) => {
      calls.push(instructions);
      if (opts?.compactImpl) return opts.compactImpl(instructions);
      return { summary: "sum", firstKeptEntryId: "e1", tokensBefore: 97105, estimatedTokensAfter: 49535 };
    },
  };
  return { session, calls };
}

function inject(runtime: PiConversationRuntime, key: string, session: any) {
  (runtime as any).sessions.set(key, Promise.resolve(session));
}

test("TC-COMPACT-11 runtime 成功：compact 收到 customInstructions，结果带 token 数字", async () => {
  const runtime = makeRuntime();
  const key = `p2p:${OWNER}`;
  const { session, calls } = fakeSession();
  inject(runtime, key, session);
  const result = await runtime.compactConversation(key, "保留结论和待办");
  assert.deepEqual(calls, ["保留结论和待办"], "压缩重点必须原样传给 session.compact");
  assert.equal(result.status, "compacted");
  if (result.status === "compacted") {
    assert.equal(result.tokensBefore, 97105);
    assert.equal(result.estimatedTokensAfter, 49535);
    assert.equal(result.instructions, "保留结论和待办");
  }
});

test("TC-COMPACT-12 runtime 无重点：compact 收到 undefined（不是空串）", async () => {
  const runtime = makeRuntime();
  const key = `p2p:${OWNER}`;
  const { session, calls } = fakeSession();
  inject(runtime, key, session);
  const result = await runtime.compactConversation(key);
  assert.deepEqual(calls, [undefined]);
  assert.equal(result.status, "compacted");
  if (result.status === "compacted") assert.equal(result.instructions, undefined);
});

test("TC-COMPACT-13 runtime 失败：provider 报错原样带回（failed），不裸抛", async () => {
  const runtime = makeRuntime();
  const key = `p2p:${OWNER}`;
  const { session } = fakeSession({ compactImpl: async () => { throw new Error("Connection error.: read ECONNRESET"); } });
  inject(runtime, key, session);
  const result = await runtime.compactConversation(key);
  assert.equal(result.status, "failed");
  if (result.status === "failed") assert.ok(result.message.includes("ECONNRESET"));
});

test("TC-COMPACT-14 runtime busy：正在生成时拒绝，零 compact 调用", async () => {
  const runtime = makeRuntime();
  const key = `p2p:${OWNER}`;
  const { session, calls } = fakeSession();
  inject(runtime, key, session);
  (runtime as any).activeRuns.set(key, { session, stopped: false, askHistory: [] });
  const result = await runtime.compactConversation(key);
  assert.equal(result.status, "busy");
  assert.equal(calls.length, 0, "busy 绝不能触达 compact（它会 abort 在跑轮）");
  if (result.status === "busy") assert.ok(result.message.includes("/stop"));
});

test("TC-COMPACT-15 runtime 无会话：无缓存且无会话文件 → no_session，不创建空会话", async () => {
  const runtime = makeRuntime();
  const key = "p2p:ou_nobody";
  const result = await runtime.compactConversation(key);
  assert.equal(result.status, "no_session");
  assert.equal((runtime as any).sessions.has(key), false, "不得为压缩创建空会话");
});

test("TC-COMPACT-16 runtime 无可压缩：Nothing to compact / Already compacted 归为 nothing", async () => {
  for (const text of ["Nothing to compact (session too small)", "Already compacted"]) {
    const runtime = makeRuntime();
    const key = `p2p:${OWNER}`;
    const { session } = fakeSession({ compactImpl: async () => { throw new Error(text); } });
    inject(runtime, key, session);
    const result = await runtime.compactConversation(key);
    assert.equal(result.status, "nothing", `${text} 应归为 nothing`);
  }
});

test("TC-COMPACT-17 runtime 旧版 Pi：缺少 session.compact → failed 并提示升级", async () => {
  const runtime = makeRuntime();
  const key = `p2p:${OWNER}`;
  inject(runtime, key, { sessionId: "s-old", messages: [] });
  const result = await runtime.compactConversation(key);
  assert.equal(result.status, "failed");
  if (result.status === "failed") assert.ok(result.message.includes("升级 Pi"));
});

test("TC-COMPACT-18 runtime 排队串行：上一轮没跑完不开压；入队后开跑则拒绝", async () => {
  const runtime = makeRuntime();
  const key = `p2p:${OWNER}`;
  const { session, calls } = fakeSession();
  inject(runtime, key, session);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  (runtime as any).queues.set(key, gate);
  const pending = runtime.compactConversation(key);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(calls.length, 0, "上一轮未结束不得开压");
  release();
  const result = await pending;
  assert.equal(result.status, "compacted");
  assert.equal(calls.length, 1);

  // 入队后复查 busy：排队期间另一轮开跑 → 拒绝，零 compact
  const second = fakeSession();
  inject(runtime, key, second.session);
  let release2!: () => void;
  const gate2 = new Promise<void>((resolve) => { release2 = resolve; });
  (runtime as any).queues.set(key, gate2);
  const pending2 = runtime.compactConversation(key);
  (runtime as any).activeRuns.set(key, { session: second.session, stopped: false, askHistory: [] });
  release2();
  const result2 = await pending2;
  assert.equal(result2.status, "busy");
  assert.equal(second.calls.length, 0, "入队后开跑的轮绝不能被 compact 掰掉");
});

test("TC-COMPACT-19 runtime 压缩后更新会话文件 stat（避免下一条消息误热重载）", async () => {
  const runtime = makeRuntime();
  const key = `p2p:${OWNER}`;
  const sessionFile = join(homeDir, `compact-session-${Date.now()}.jsonl`);
  writeFileSync(sessionFile, JSON.stringify({ role: "user", content: "hi" }) + "\n", "utf8");
  const { session } = fakeSession({ sessionFile });
  inject(runtime, key, session);
  (runtime as any).state.sessions[key] = sessionFile;
  const result = await runtime.compactConversation(key);
  assert.equal(result.status, "compacted");
  const recorded = (runtime as any).sessionFileStats.get(key);
  assert.ok(recorded, "压缩后必须记录会话文件 stat");
  assert.ok(recorded.size > 0);
});