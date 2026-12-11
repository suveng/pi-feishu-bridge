/**
 * 会议机器人（/meeting）行为测试（不联网：假 transport / 假 vcApi / 临时目录真文件）。
 *
 * 安全关键用例（必红自检对象：把对应门拆掉这些用例必须变红）：
 *   - TC-MEET-03 私聊门：群聊发 /meeting → 拒绝，零 vc 调用、零落盘；
 *   - TC-MEET-04 身份门：senderOpenId 缺失 → 拒绝（fail-closed），零 vc 调用；
 *   - TC-MEET-05 owner 门：非发起人的 join/leave/say/status/events → 拒绝，零 vc 调用；
 *   - TC-MEET-06 防双入会：已有状态再 join → 拒绝；并发双 join → 只 1 次 vc.join（在途锁）；
 *   - TC-MEET-09/10/11 能力门：缺权限/灰度/会议侧未开 → 指引卡，绝不假装成功、不落盘。
 * 其余：命令解析、入离会/发言/状态/事件正常路径、状态持久化恢复、失败分类、规范化 fail-closed。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// 隔离实例数据目录：不得碰真实工作区的 .pi/feishu
const dataDir = mkdtempSync(join(tmpdir(), "feishu-meeting-data-"));
process.env.FEISHU_DATA_DIR = dataDir;

const { FeishuMeetingService } = await import("../src/feishu/meeting-service.ts");
const { MeetingStore } = await import("../src/feishu/meeting-store.ts");
const { createSdkMeetingVcApi, extractVcError } = await import("../src/feishu/meeting-api.ts");
const {
  parseMeetingCommand,
  classifyMeetingFailure,
  normalizeMeetingState,
  isValidMeetingNo,
  meetingAuthUrl,
  MEETING_SCOPES,
  MEETING_EARLY_BIRD_URL,
  MEETING_USAGE,
} = await import("../src/feishu/meeting.ts");
const { summarizeEvent } = await import("../src/feishu/meeting-cards.ts");
const { FEISHU_SLASH_COMMANDS } = await import("../src/feishu/slash-commands.ts");
const { parseBotCommand, getCommandList } = await import("../src/feishu/messages.ts");
const { handleFeishuCommand } = await import("../src/feishu/message-commands.ts");
const { writeJson } = await import("../src/feishu/config.ts");

const OWNER = "ou_owner";
const OTHER = "ou_other";
const NOW = 1_800_000_000_000;
const dirs: string[] = [];

test.after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
});

type VcResponses = {
  join?: any; leave?: any; message?: any; events?: any; userActiveMeeting?: any;
};

/** 每个用例独立临时目录 + 假 vcApi（记录调用）+ 假 transport（记录回卡/回文本） */
function makeFixture(opts?: { vc?: VcResponses; config?: Record<string, unknown>; joinDeferred?: boolean }) {
  const dir = mkdtempSync(join(tmpdir(), "feishu-meeting-"));
  dirs.push(dir);
  const configPath = join(dir, "config.pi.json");
  const config = opts?.config ?? { appId: "cli_x", appSecret: "s", domain: "feishu", groupPolicy: "mention" };
  writeJson(configPath, config);
  const store = new MeetingStore(join(dir, "meeting.pi.json"));

  const vcCalls: Array<{ method: string; args: any }> = [];
  const ok = (data: any) => ({ code: 0, msg: "ok", data });
  const defaultJoin = ok({ meeting: { id: "7628568141510692381", meeting_no: "123456789", topic: "测试会议" }, join_user: { id: "ou_bot", user_type: 2 } });
  let resolveJoin: ((v: any) => void) | undefined;
  const vcApi = {
    join: async (args: any) => {
      vcCalls.push({ method: "join", args });
      if (opts?.joinDeferred) return new Promise((r) => { resolveJoin = r; });
      return opts?.vc?.join ?? defaultJoin;
    },
    leave: async (args: any) => { vcCalls.push({ method: "leave", args }); return opts?.vc?.leave ?? ok({ leave_user: { id: "ou_bot" } }); },
    message: async (args: any) => { vcCalls.push({ method: "message", args }); return opts?.vc?.message ?? ok({ uuid: "uuid-1" }); },
    events: async (args: any) => { vcCalls.push({ method: "events", args }); return opts?.vc?.events ?? ok({ events: [], has_more: false }); },
    userActiveMeeting: async (args: any) => { vcCalls.push({ method: "userActiveMeeting", args }); return opts?.vc?.userActiveMeeting ?? ok({ meetings: [] }); },
  };

  const cards: Array<{ id: string; card: any }> = [];
  const texts: Array<{ id: string; text: string }> = [];
  const transport = {
    replyCard: async (id: string, card: any) => { cards.push({ id, card }); },
    replyText: async (id: string, text: string) => { texts.push({ id, text }); },
  };
  const service = new FeishuMeetingService({
    getTransport: () => transport as any,
    getConfig: () => config as any,
    getVcApi: () => vcApi as any,
    store,
    now: () => NOW,
  });
  return { service, store, vcApi, vcCalls, cards, texts, configPath, dir, resolveJoin: () => resolveJoin, config };
}

let msgSeq = 0;
function msg(text: string, sender = OWNER, chatType: "p2p" | "group" = "p2p") {
  msgSeq += 1;
  return {
    messageId: `om_${msgSeq}`, chatId: chatType === "p2p" ? "oc_p2p" : "oc_group", chatType,
    senderOpenId: sender, msgType: "text", content: JSON.stringify({ text }),
  } as any;
}

/** 走真实命令解析链路（parseBotCommand → meeting.args），保证命令配置等价 */
async function run(f: ReturnType<typeof makeFixture>, text: string, sender = OWNER, chatType: "p2p" | "group" = "p2p") {
  const parsed = parseBotCommand(text);
  assert.equal(parsed?.name, "meeting", `${text} 必须解析为 meeting 命令`);
  return f.service.handleCommand(msg(text, sender, chatType), (parsed as any).args ?? "");
}

const vcOf = (f: ReturnType<typeof makeFixture>, method: string) => f.vcCalls.filter((c) => c.method === method);
const cardText = (c: any) => JSON.stringify(c);

/** 把 fixture 推进到「已入会」状态（owner=OWNER） */
async function joined(opts?: Parameters<typeof makeFixture>[0]) {
  const f = makeFixture(opts);
  await run(f, "/meeting join 123456789");
  assert.ok(f.store.get(), "入会成功后必须有状态");
  return f;
}

/* ---------------- 命令解析 / 注册表 ---------------- */

test("TC-MEET-01 命令解析：/meeting 子命令全解析；未知回 usage；注册表/命令清单含 meeting", () => {
  assert.deepEqual(parseBotCommand("/meeting"), { name: "meeting", args: "" });
  assert.deepEqual(parseBotCommand("/meeting join 123456789"), { name: "meeting", args: "join 123456789" });
  assert.deepEqual(parseBotCommand("/meeting leave"), { name: "meeting", args: "leave" });
  assert.deepEqual(parseBotCommand("/meeting say 大家好"), { name: "meeting", args: "say 大家好" });
  assert.equal(parseBotCommand("/meetingx"), undefined);

  assert.deepEqual(parseMeetingCommand(""), { kind: "usage" });
  assert.deepEqual(parseMeetingCommand("join 123456789"), { kind: "join", meetingNo: "123456789" });
  assert.deepEqual(parseMeetingCommand("join 123456789 pw123"), { kind: "join", meetingNo: "123456789", password: "pw123" });
  assert.deepEqual(parseMeetingCommand("入会 123456789"), { kind: "join", meetingNo: "123456789" });
  assert.deepEqual(parseMeetingCommand("join"), { kind: "join", meetingNo: "" });
  assert.deepEqual(parseMeetingCommand("leave"), { kind: "leave" });
  assert.deepEqual(parseMeetingCommand("say  hello  world "), { kind: "say", text: "hello  world" });
  assert.deepEqual(parseMeetingCommand("status"), { kind: "status" });
  assert.deepEqual(parseMeetingCommand("events"), { kind: "events" });
  assert.deepEqual(parseMeetingCommand("whatever"), { kind: "usage" });

  assert.ok(isValidMeetingNo("123456789"));
  assert.ok(!isValidMeetingNo("12a456789"));
  assert.ok(!isValidMeetingNo("12345"));

  assert.match(getCommandList(), /\/meeting/);
  const spec = FEISHU_SLASH_COMMANDS.find((s) => s.command === "meeting");
  assert.ok(spec && /join/.test(spec.zh), "斜杠注册表的 /meeting 描述要提到 join");
  assert.match(MEETING_USAGE, /\/meeting join/);
});

/* ---------------- 正常路径 ---------------- */

test("TC-MEET-02 入会成功：vc.join 用 join_type=1+meeting_no，状态落盘（owner/meetingId），回入会卡", async () => {
  const f = makeFixture();
  await run(f, "/meeting join 123456789");
  const joins = vcOf(f, "join");
  assert.equal(joins.length, 1);
  assert.equal(joins[0].args.join_type, 1);
  assert.equal(joins[0].args.join_identify.meeting_no, "123456789");
  const state = f.store.get();
  assert.equal(state?.ownerOpenId, OWNER);
  assert.equal(state?.meetingId, "7628568141510692381");
  assert.equal(state?.meetingNo, "123456789");
  assert.equal(state?.topic, "测试会议");
  assert.equal(f.cards.length, 1);
  assert.match(f.cards[0].card.header.title.content, /已加入会议/);
  assert.match(cardText(f.cards[0].card), /123456789/);
});

test("TC-MEET-07 离会：vc.leave 用长 meeting_id，状态清空，回离会卡；无状态时提示不在会", async () => {
  const f = await joined();
  await run(f, "/meeting leave");
  const leaves = vcOf(f, "leave");
  assert.equal(leaves.length, 1);
  assert.equal(leaves[0].args.meeting_id, "7628568141510692381");
  assert.equal(f.store.get(), undefined, "离会后状态必须清空");
  assert.match(f.cards.at(-1)!.card.header.title.content, /已离开会议/);

  const f2 = makeFixture();
  await run(f2, "/meeting leave");
  assert.equal(vcOf(f2, "leave").length, 0);
  assert.match(f2.texts.at(-1)!.text, /不在会议中/);
});

test("TC-MEET-08 发言：vc.message 用 text+content，回回执卡；无状态/空文本给指引", async () => {
  const f = await joined();
  await run(f, "/meeting say 请大家看这个问题");
  const msgs = vcOf(f, "message");
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].args.msg_type, "text");
  assert.equal(msgs[0].args.content, "请大家看这个问题");
  assert.equal(msgs[0].args.meeting_id, "7628568141510692381");
  assert.match(f.cards.at(-1)!.card.header.title.content, /会中消息已发送/);

  const f2 = makeFixture();
  await run(f2, "/meeting say  hi");
  assert.equal(vcOf(f2, "message").length, 0);
  assert.match(f2.texts.at(-1)!.text, /不在会议中/);

  const f3 = await joined();
  await run(f3, "/meeting say");
  assert.equal(vcOf(f3, "message").length, 0);
  assert.match(f3.texts.at(-1)!.text, /请提供要发送的内容/);
});

test("TC-MEET-13 事件：vc.events 用长 meeting_id+start_time 窗口，回事件卡；无状态给指引", async () => {
  const f = await joined({ vc: { events: { code: 0, data: { events: [
    { event_time: "1799999900", payload: { participant_joined_items: [{ participant: { user_name: "张三" } }] } },
    { event_time: "1799999950", payload: { transcript_received_items: [{ speaker: { user_name: "李四" }, text: "你好" }] } },
  ] } } } });
  await run(f, "/meeting events");
  const ev = vcOf(f, "events");
  assert.equal(ev.length, 1);
  assert.equal(ev[0].args.meeting_id, "7628568141510692381");
  assert.ok(ev[0].args.start_time, "必须带 start_time 时间窗");
  const text = cardText(f.cards.at(-1)!.card);
  assert.match(text, /张三/);
  assert.match(text, /李四/);

  const f2 = makeFixture();
  await run(f2, "/meeting events");
  assert.equal(vcOf(f2, "events").length, 0);
  assert.match(f2.texts.at(-1)!.text, /不在会议中/);
});

test("TC-MEET-12 状态：活跃会议查询失败时降级为 bot 本地状态，不整卡失败", async () => {
  const f = await joined({ vc: { userActiveMeeting: { code: 99991672, msg: "Access denied. One of the following scopes is required: [vc:meeting.bot.join:write]" } } });
  await run(f, "/meeting status");
  assert.equal(f.cards.length, 2, "入会卡 + 状态卡");
  const statusCard = f.cards.at(-1)!.card;
  assert.match(statusCard.header.title.content, /会议状态/);
  const text = cardText(statusCard);
  assert.match(text, /正在会议中/, "必须显示 bot 本地状态");
  assert.match(text, /无法查询你的活跃会议/, "必须诚实降级");
  assert.ok(text.includes(meetingAuthUrl("cli_x", MEETING_SCOPES.join)), "降级时给去授权深链");
});

test("TC-MEET-14 持久化：入会后新 store 实例（模拟重启）仍读到状态；离会后清空", async () => {
  const f = await joined();
  const path = f.store.pathUsed;
  const reopened = new MeetingStore(path);
  assert.equal(reopened.get()?.meetingId, "7628568141510692381", "重启后状态必须恢复");
  assert.equal(reopened.get()?.ownerOpenId, OWNER);
  await run(f, "/meeting leave");
  assert.equal(new MeetingStore(path).get(), undefined);
});

/* ---------------- 安全门（必红自检对象） ---------------- */

test("TC-MEET-03 私聊门（fail-closed）：群聊发 /meeting → 拒绝文本，零 vc 调用、零落盘", async () => {
  const f = makeFixture();
  await run(f, "/meeting join 123456789", OWNER, "group");
  assert.equal(f.vcCalls.length, 0, "群聊绝不触发 vc 调用（拆掉私聊门这里变红）");
  assert.equal(f.store.get(), undefined);
  assert.equal(f.cards.length, 0);
  assert.match(f.texts.at(-1)!.text, /仅支持.*私聊/);
});

test("TC-MEET-04 身份门（fail-closed）：senderOpenId 缺失 → 拒绝，零 vc 调用", async () => {
  const f = makeFixture();
  await f.service.handleCommand(msg("/meeting join 123456789", ""), "join 123456789");
  assert.equal(f.vcCalls.length, 0, "身份缺失绝不触发 vc（拆掉身份门这里变红）");
  assert.match(f.texts.at(-1)!.text, /无法确认发送者身份/);
});

test("TC-MEET-05 owner 门（fail-closed）：非发起人的 join/leave/say/status/events → 拒绝，零 vc 调用", async () => {
  for (const text of ["/meeting join 987654321", "/meeting leave", "/meeting say hi", "/meeting status", "/meeting events"]) {
    const f = await joined();
    const before = f.vcCalls.length;
    await run(f, text, OTHER);
    assert.equal(f.vcCalls.length, before, `${text} 非 owner 绝不新增 vc 调用（拆掉 owner 门这里变红）`);
    assert.match(f.texts.at(-1)!.text, /仅发起人.*owner/);
    assert.equal(f.store.get()?.ownerOpenId, OWNER, "状态不被非 owner 改动");
  }
});

test("TC-MEET-06 防双入会（fail-closed）：已有状态再 join 拒绝；并发双 join 只 1 次 vc.join", async () => {
  // ① 已有状态：再 join 直接拒绝，零新增 vc.join
  const f = await joined();
  await run(f, "/meeting join 987654321");
  assert.equal(vcOf(f, "join").length, 1, "已入会再 join 绝不二次入会（拆掉 state 门这里变红）");
  assert.match(f.texts.at(-1)!.text, /已在会议中/);

  // ② 并发双 join（在途锁）：vc.join 挂起，两条同时进，只放行一个
  const f2 = makeFixture({ joinDeferred: true });
  const p1 = f2.service.handleCommand(msg("/meeting join 123456789"), "join 123456789");
  const p2 = f2.service.handleCommand(msg("/meeting join 123456789"), "join 123456789");
  await p2; // 第二条应被在途锁拒绝并立即返回
  assert.match(f2.texts.at(-1)!.text, /正在入会中/);
  f2.resolveJoin()({ code: 0, data: { meeting: { id: "mid-1", meeting_no: "123456789" } } });
  await p1;
  assert.equal(vcOf(f2, "join").length, 1, "并发双 join 只允许 1 次 vc.join（拆掉在途锁这里变红）");
  assert.equal(f2.store.get()?.meetingId, "mid-1");
});

test("TC-MEET-17 私聊门（service 层纵深防御）：绕过 handler 直接给 service 发群聊命令 → 拒绝，零 vc", async () => {
  const f = makeFixture();
  // 不经过 message-commands，直接打到 service：handleCommand 必须自己拦住群聊
  await f.service.handleCommand(msg("/meeting join 123456789", OWNER, "group"), "join 123456789");
  assert.equal(f.vcCalls.length, 0);
  assert.match(f.texts.at(-1)!.text, /仅支持.*私聊/);
});

test("TC-MEET-18 会议号格式：非法会议号 → 格式指引，零 vc.join", async () => {
  const f = makeFixture();
  await run(f, "/meeting join abc123");
  assert.equal(vcOf(f, "join").length, 0);
  assert.match(f.texts.at(-1)!.text, /会议号格式不正确/);
});

/* ---------------- 能力门：失败 → 指引卡（必红自检对象） ---------------- */

test("TC-MEET-09 缺权限（99991672）：入会失败 → 去授权深链卡，绝不落盘、绝不假装成功", async () => {
  const f = makeFixture({ vc: { join: { code: 99991672, msg: "Access denied. One of the following scopes is required: [vc:meeting.bot.join:write]" } } });
  await run(f, "/meeting join 123456789");
  assert.equal(f.store.get(), undefined, "入会失败绝不落盘（拆掉 fail-closed 这里变红）");
  assert.equal(f.cards.length, 1);
  const text = cardText(f.cards[0].card);
  assert.match(f.cards[0].card.header.title.content, /缺少会议权限/);
  assert.ok(text.includes(meetingAuthUrl("cli_x", "vc:meeting.bot.join:write")), "必须给去授权深链");
  assert.match(text, /vc:meeting\.bot\.join:write/);
  assert.match(text, /发布应用版本/);
});

test("TC-MEET-10 灰度（20017/ErrNotInGray）：入会失败 → 申请开通卡（早鸟群+技术支持）", async () => {
  const f = makeFixture({ vc: { join: { code: 20017, msg: "ErrNotInGray: app not in gray" } } });
  await run(f, "/meeting join 123456789");
  assert.equal(f.store.get(), undefined);
  const text = cardText(f.cards[0].card);
  assert.match(f.cards[0].card.header.title.content, /灰度|内测/);
  assert.ok(text.includes(MEETING_EARLY_BIRD_URL), "必须给早鸟群申请链接");
  assert.match(text, /技术支持|20017/);
});

test("TC-MEET-11 会议侧未开（121016/temporarily unable）：入会失败 → 主持人开关指引卡", async () => {
  const f = makeFixture({ vc: { join: { code: 121016, msg: "This agent is temporarily unable to join the meeting. Ask the meeting host to enable AI Summary." } } });
  await run(f, "/meeting join 123456789");
  assert.equal(f.store.get(), undefined);
  const text = cardText(f.cards[0].card);
  assert.match(f.cards[0].card.header.title.content, /会议未允许智能体加入/);
  assert.match(text, /AI 总结/);
  assert.match(text, /允许智能体加入会议/);
});

test("TC-MEET-19 离会时 bot 已不在会（121110）：清理本地状态，按已离会回执", async () => {
  const f = await joined({ vc: { leave: { code: 121110, msg: "bot is not in the meeting" } } });
  await run(f, "/meeting leave");
  assert.equal(f.store.get(), undefined, "bot 已不在会必须清理僵尸状态");
  assert.match(f.cards.at(-1)!.card.header.title.content, /已离开会议/);
});

test("TC-MEET-20 发言缺权限（vc:meeting.message:write）：失败 → 去授权卡，点名 message scope", async () => {
  const f = await joined({ vc: { message: { code: 99991672, msg: "Access denied. One of the following scopes is required: [vc:meeting.message:write]" } } });
  await run(f, "/meeting say hi");
  const text = cardText(f.cards.at(-1)!.card);
  assert.match(f.cards.at(-1)!.card.header.title.content, /缺少会议权限/);
  assert.match(text, /vc:meeting\.message:write/);
  assert.ok(f.store.get(), "发言失败不影响已入会状态");
});

/* ---------------- 纯函数：分类 / 规范化 / 摘要 / SDK 错误 ---------------- */

test("TC-MEET-15 classifyMeetingFailure：常见码/文案 → 正确 kind", () => {
  assert.equal(classifyMeetingFailure({ code: 99991672, msg: "Access denied" }).kind, "scope");
  assert.equal(classifyMeetingFailure({ code: 20017, msg: "ErrNotInGray" }).kind, "gray");
  assert.equal(classifyMeetingFailure({ code: 121016, msg: "This agent is temporarily unable to join" }).kind, "meeting-side");
  assert.equal(classifyMeetingFailure({ code: 121009, msg: "need password" }).kind, "password");
  assert.equal(classifyMeetingFailure({ code: 121110, msg: "bot is not in the meeting" }).kind, "not-in-meeting");
  assert.equal(classifyMeetingFailure({ code: 121005, msg: "meeting not exist" }).kind, "not-found");
  assert.equal(classifyMeetingFailure({ code: 121008, msg: "meeting locked" }).kind, "locked");
  assert.equal(classifyMeetingFailure({ code: 121014, msg: "meeting not started" }).kind, "not-started");
  assert.equal(classifyMeetingFailure({ code: 121007, msg: "callee is busy" }).kind, "busy");
  assert.equal(classifyMeetingFailure({ code: 121013, msg: "no permission to join" }).kind, "other");
  assert.equal(classifyMeetingFailure({ code: 121003, msg: "no permission" }).kind, "scope");
  assert.equal(classifyMeetingFailure({ code: 12345, msg: "something weird" }).kind, "other");
  const s = classifyMeetingFailure({ code: 99991672, msg: "required: [vc:meeting.bot.join:write, vc:meeting.message:write]" });
  assert.ok(s.scopes.includes("vc:meeting.bot.join:write") && s.scopes.includes("vc:meeting.message:write"));
});

test("TC-MEET-16 normalizeMeetingState fail-closed：坏形状整份丢弃", () => {
  assert.equal(normalizeMeetingState(undefined), undefined);
  assert.equal(normalizeMeetingState(null), undefined);
  assert.equal(normalizeMeetingState({}), undefined);
  assert.equal(normalizeMeetingState({ ownerOpenId: "ou_x", meetingId: "m", meetingNo: "", chatId: "c" }), undefined, "meetingNo 空串无效");
  const good = normalizeMeetingState({ ownerOpenId: " ou_x ", meetingId: " m ", meetingNo: " 123456789 ", chatId: " c ", joinedAt: NOW });
  assert.equal(good?.ownerOpenId, "ou_x");
  assert.equal(good?.meetingId, "m");
  assert.equal(good?.version, 1);
  const bad = normalizeMeetingState({ ownerOpenId: "ou_x", meetingId: "m", meetingNo: "123456789", chatId: "c", joinedAt: "bad" });
  assert.ok(bad && Number.isFinite(bad.joinedAt), "joinedAt 非法时回落有限时间戳");
});

test("TC-MEET-21 summarizeEvent / extractVcError / meetingAuthUrl 形状", async () => {
  assert.match(summarizeEvent({ event_time: "1799999900", payload: { participant_joined_items: [{ participant: { user_name: "张三" } }] } }), /张三.*加入/);
  assert.match(summarizeEvent({ payload: { chat_received_items: [{ operator: { user_name: "李四" }, content: "hi" }] } }), /李四.*hi/);
  assert.equal(extractVcError({ response: { data: { code: 99991672, msg: "denied" } } }).code, 99991672);
  assert.equal(extractVcError(new Error("boom")).msg, "boom");
  assert.equal(meetingAuthUrl("cli_x", "vc:meeting.bot.join:write"), "https://open.feishu.cn/app/cli_x/auth?q=vc%3Ameeting.bot.join%3Awrite&type=scope&token_type=tenant");
  assert.equal(meetingAuthUrl(), "https://open.feishu.cn/app");
  // SDK 适配层：无配置时方法回 code:-1（不抛），service 据此回未配置指引
  const api = createSdkMeetingVcApi(() => undefined);
  const res = await api.join({ join_type: 1, join_identify: { meeting_no: "123456789" } });
  assert.equal(res.code, -1);
});

/* ---------------- 派发集成：message-commands 把 /meeting 交给 hook ---------------- */

test("TC-MEET-22 派发集成：handleFeishuCommand 命中 /meeting → 调 hooks.meeting，群聊由 service 拒绝", async () => {
  const f = makeFixture();
  const deps = { conversations: {} as any, getTransport: () => ({ replyText: async () => {}, replyCard: async () => {} } as any), hooks: { meeting: f.service } };
  const handled = await handleFeishuCommand(deps as any, msg("/meeting join 123456789"), "key", "/meeting join 123456789");
  assert.equal(handled, true);
  assert.equal(vcOf(f, "join").length, 1, "派发必须真实触达 service");

  const f2 = makeFixture();
  const deps2 = { conversations: {} as any, getTransport: () => ({ replyText: async () => {}, replyCard: async () => {} } as any), hooks: { meeting: f2.service } };
  await handleFeishuCommand(deps2 as any, msg("/meeting join 123456789", OWNER, "group"), "key", "/meeting join 123456789");
  assert.equal(f2.vcCalls.length, 0, "群聊经派发后仍被 service 私聊门拦住");
});