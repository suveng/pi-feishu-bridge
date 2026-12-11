/**
 * 发版审查执行器（release-review-runner）用例。
 *
 * 2026-12-11 起口径变了：**不再建群**，七套结论汇总成一条发到开发通知群（webhook）。
 * 原先 TC-F-RELEASE-002-27（建群失败不中断）、-28（复用原群改名补人）随行为下线，
 * 改成「不建群 + 汇总一条 + 轮次递增 + 僵尸判定 + 超时」这几条真正保护新行为的用例。
 * 全部用假 transport、假会话运行时与假 notify：不连飞书、不跑模型、不发网络请求。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runVersionReview } from "../src/feishu/release-review-runner.ts";
import type { ReviewNotifyPayload } from "../src/feishu/release-review-runner.ts";
import type { FeishuTransport } from "../src/feishu/transport.ts";
import type { ConversationRuntime } from "../src/feishu/runtime.ts";

const roots: string[] = [];

test.after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

function makePool(): string {
  const base = mkdtempSync(join(tmpdir(), "pi-review-run-"));
  roots.push(base);
  const root = join(base, "需求池");
  for (const stage of ["规划中", "分析中", "开发中", "测试中", "待发布", "已发生产"]) {
    mkdirSync(join(root, stage), { recursive: true });
  }
  writeFileSync(join(root, "版本.json"), JSON.stringify([{ name: "1.0", state: "进行中", created_at: "2026-12-01T00:00:00.000Z" }]), "utf8");
  return root;
}

function addNeed(root: string, stage: string, id: string, version?: string, extra: Record<string, unknown> = {}): void {
  const dir = join(root, stage, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ id, name: `需求${id}`, stage, version, ...extra }), "utf8");
}

type Call = { url: string; method: string; data?: Record<string, unknown> };

/** 假 transport：记录全部调用。新口径下审查不该建群、也不该往群发消息 */
function fakeTransport(options: { failMessages?: boolean } = {}) {
  const calls: Call[] = [];
  const transport = {
    async requestApi(req: { url: string; method?: string; data?: Record<string, unknown> }) {
      calls.push({ url: req.url, method: req.method ?? "GET", data: req.data });
      if (req.url === "/open-apis/im/v1/messages") {
        if (options.failMessages) throw new Error("群内发消息失败");
        return { code: 0, data: { message_id: "om_x" } };
      }
      return { code: 0, data: {} };
    },
  } as unknown as FeishuTransport;
  const chatCalls = () =>
    calls.filter((call) => call.url === "/open-apis/im/v1/chats" || call.url.startsWith("/open-apis/im/v1/chats/"));
  return { transport, calls, chatCalls };
}

/** 假会话运行时：`reply` 决定模型输出，`error` 决定是否抛错，`hang` 决定是否卡住 */
function fakeConversations(options: { reply?: string; error?: string; hang?: boolean } = {}): ConversationRuntime {
  return {
    async newConversation() {},
    async promptWithImages(_key: string, _prompt: string, _images: unknown[], onReply: (text: string) => Promise<void>) {
      if (options.hang) return new Promise<void>(() => {});
      if (options.error) throw new Error(options.error);
      await onReply(options.reply ?? "");
    },
  } as unknown as ConversationRuntime;
}

/** 假通知出口：把收到的汇总摘要与 markdown 留在数组里，避免单测真发网络请求 */
function fakeNotify(ok = true) {
  const texts: string[] = [];
  const markdowns: string[] = [];
  const notify = async (payload: ReviewNotifyPayload) => {
    texts.push(payload.text);
    markdowns.push(payload.markdown);
    return ok ? { ok: true } : { ok: false, error: "webhook 挂了" };
  };
  return { notify, texts, markdowns };
}

test("TC-F-RELEASE-002-35 七套跑完只发一条汇总：失败的也写清原因，不建群不发群消息", async () => {
  const root = makePool();
  addNeed(root, "待发布", "R-A", "1.0");
  const { transport, chatCalls, calls } = fakeTransport();
  const { notify, texts, markdowns } = fakeNotify();
  const suite = await runVersionReview({
    transport,
    poolRoot: root,
    version: "1.0",
    kinds: ["experience", "google"],
    reportChatId: "oc_p2p",
    conversations: fakeConversations({ error: "模型挂了" }),
    notify,
    useCard: false,
  });
  assert.equal(suite.results.length, 2);
  assert.equal(suite.results[0].ok, false);
  assert.match(String(suite.results[0].error), /模型挂了/);
  assert.equal(suite.notify?.ok, true);

  assert.equal(chatCalls().length, 0, "不建群、不改名、不补人");
  assert.equal(
    calls.filter((call) => call.url === "/open-apis/im/v1/messages").length,
    0,
    "不再逐套往群里 @所有人 发结论",
  );
  assert.equal(texts.length, 1, "七套只有一条汇总，不许刷屏");
  const summary = texts[0];
  assert.match(summary, /<at user_id="all">所有人<\/at>/, "汇总要 @所有人");
  assert.match(summary, /发版审查结果 · 1\.0/, "汇总要说清是哪一版");
  assert.match(summary, /通过 0，失败 2/, "通过/失败数要写清");
  assert.match(summary, /模型挂了/, "失败原因必须进汇总");
  // .md 文档里失败原因要单独成块，方便下载后直接定位（2026-12-11 改为发 md 文件）
  assert.match(markdowns[0], /^# 发版审查结果 · 1\.0/m, "md 顶部要有标题");
  assert.match(markdowns[0], /\| 1 \| .+ \| ❌ 失败 \|/, "汇总表要标出失败的套");
  assert.match(markdowns[0], /失败原因：/, "每套失败原因要单列");

  const store = JSON.parse(readFileSync(join(root, "版本审查.json"), "utf8")) as Record<
    string,
    Record<string, { status?: string; last_error?: string; chat_id?: string; rounds?: number }>
  >;
  assert.equal(store["1.0"].experience.status, "failed");
  assert.match(String(store["1.0"].experience.last_error), /模型挂了/);
  assert.equal(store["1.0"].experience.rounds, 1);
  assert.equal(store["1.0"].experience.chat_id, "oc_p2p", "落发起会话，下一轮据此定位");
});

test("TC-F-RELEASE-002-37 汇总发不出去：不算审查失败，但要在回执里说清没发到群", async () => {
  const root = makePool();
  addNeed(root, "待发布", "R-A", "1.0");
  const { transport } = fakeTransport();
  const { notify } = fakeNotify(false);
  const suite = await runVersionReview({
    transport,
    poolRoot: root,
    version: "1.0",
    kinds: ["experience"],
    reportChatId: "oc_p2p",
    conversations: fakeConversations({ reply: "1. 没有问题" }),
    notify,
    useCard: false,
  });
  assert.equal(suite.results[0].ok, true, "审查本身跑完了就是通过，webhook 挂了不能反过来说审查失败");
  assert.equal(suite.notify?.ok, false);
  assert.match(String(suite.notify?.error), /webhook 挂了/);
});

test("TC-F-RELEASE-002-36 版本内没有待发布需求：直接拒绝，不建群也不起会话", async () => {
  const root = makePool();
  addNeed(root, "已发生产", "R-DONE", "1.0");
  const { transport, calls, chatCalls } = fakeTransport();
  const { notify, texts } = fakeNotify();
  const suite = await runVersionReview({
    transport,
    poolRoot: root,
    version: "1.0",
    kinds: ["experience", "google"],
    reportChatId: "oc_p2p",
    conversations: fakeConversations({ reply: "不该跑到这里" }),
    notify,
    useCard: false,
  });
  assert.equal(suite.results.length, 0);
  assert.match(String(suite.error), /没有「待发布」的需求/);
  assert.equal(chatCalls().length, 0, "不建群");
  assert.equal(calls.filter((call) => call.url === "/open-apis/im/v1/messages").length, 0, "不发群消息");
  assert.equal(texts.length, 0, "一套都没跑就不发汇总");
});

test("TC-F-RELEASE-002-28 同一套第二次跑：不建群、轮次递增，会话 key 带轮次", async () => {
  const root = makePool();
  addNeed(root, "待发布", "R-A", "1.0", { requester: "ou_req" });
  writeFileSync(
    join(root, "版本审查.json"),
    JSON.stringify({ "1.0": { experience: { chat_id: "oc_old_group", rounds: 1, status: "done", last_run_at: "2026-12-01T00:00:00.000Z" } } }),
    "utf8",
  );
  const { transport, chatCalls } = fakeTransport();
  const suite = await runVersionReview({
    transport,
    poolRoot: root,
    version: "1.0",
    kinds: ["experience"],
    reportChatId: "oc_p2p",
    conversations: fakeConversations({ reply: "1. 没有问题" }),
    useCard: false,
  });
  assert.equal(suite.results[0].ok, true);
  assert.equal(suite.results[0].round, 2, "轮次递增：每轮独立会话，避免上一轮结论污染");
  assert.equal(chatCalls().length, 0, "存量里的旧群 chat_id 也不许再去改名补人（不再建群）");
});

test("TC-F-RELEASE-002-29 上一轮还 running：5 分钟前拒绝、3 小时前按僵尸重跑", async () => {
  const root = makePool();
  addNeed(root, "待发布", "R-A", "1.0");
  const recent = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  writeFileSync(
    join(root, "版本审查.json"),
    JSON.stringify({ "1.0": { experience: { chat_id: "oc_p2p", rounds: 1, status: "running", started_at: recent } } }),
    "utf8",
  );
  const first = await runVersionReview({
    transport: fakeTransport().transport,
    poolRoot: root,
    version: "1.0",
    kinds: ["experience"],
    reportChatId: "oc_p2p",
    conversations: fakeConversations({ reply: "不该跑" }),
    useCard: false,
  });
  assert.equal(first.results[0].ok, false);
  assert.match(String(first.results[0].error), /上一轮还在跑|15 分钟/);

  const stale = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
  writeFileSync(
    join(root, "版本审查.json"),
    JSON.stringify({ "1.0": { experience: { chat_id: "oc_p2p", rounds: 1, status: "running", started_at: stale } } }),
    "utf8",
  );
  const second = await runVersionReview({
    transport: fakeTransport().transport,
    poolRoot: root,
    version: "1.0",
    kinds: ["experience"],
    reportChatId: "oc_p2p",
    conversations: fakeConversations({ reply: "1. 没有问题" }),
    useCard: false,
  });
  assert.equal(second.results[0].ok, true, "进程被杀留下的 running 不能永远卡住这一套");
  assert.equal(second.results[0].round, 2);
});

test("TC-F-RELEASE-002-48 单套超时按失败处理并继续下一套", async () => {
  const root = makePool();
  addNeed(root, "待发布", "R-A", "1.0");
  const { transport } = fakeTransport();
  const { notify, texts } = fakeNotify();
  const suite = await runVersionReview({
    transport,
    poolRoot: root,
    version: "1.0",
    kinds: ["experience"],
    reportChatId: "oc_p2p",
    conversations: fakeConversations({ hang: true }),
    notify,
    timeoutMs: 20,
    useCard: false,
  });
  assert.equal(suite.results[0].ok, false);
  assert.match(String(suite.results[0].error), /分钟没跑完|没跑完/);
  assert.match(texts[0], /没跑完/, "超时也要进汇总，群里必须看到这套没跑成");
});

test("TC-F-RELEASE-002-38 成功的套把模型结论摘要进汇总，未跑成的不进摘要只写原因", async () => {
  const root = makePool();
  addNeed(root, "待发布", "R-A", "1.0");
  const { transport } = fakeTransport();
  const { notify, texts, markdowns } = fakeNotify();
  const suite = await runVersionReview({
    transport,
    poolRoot: root,
    version: "1.0",
    kinds: ["experience", "compat", "google"],
    reportChatId: "oc_p2p",
    conversations: fakeConversations({ reply: "## 结论\n1. 首次进入白屏\n2. 兼容无问题" }),
    notify,
    useCard: false,
  });
  assert.deepEqual(suite.results.map((item) => item.ok), [true, true, true]);
  const summary = texts[0];
  assert.match(summary, /通过 3，失败 0/);
  assert.match(summary, /首次进入白屏/, "成功套的结论摘要要进汇总");
  assert.doesNotMatch(summary, /##/, "汇总里不许带 markdown 标题符号（群内纯文本渲染不出）");
  // 同一个出口还给了完整 md：模型原文的标题必须保留，不被压平成一行（用户 2026-12-11：现在的不完整）
  assert.match(markdowns[0], /## 结论/, "md 文档保留模型原文的标题结构");
  assert.match(markdowns[0], /## 1\. /, "每套结论在 md 里单独成节");
  assert.match(markdowns[0], /\| 1 \| .+ \| ✅ 通过 \|/, "汇总表要列每套结果");
});
