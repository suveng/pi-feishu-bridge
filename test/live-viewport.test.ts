/**
 * 定高滚动视窗（progressMode = "live"）纯逻辑 + CardKit 卡片结构与上限单测。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  LiveViewport,
  clampViewportLines,
  clipTailLines,
} from "../src/feishu/live-viewport.ts";
import { buildCardKitCardJson } from "../src/feishu/card-builder.ts";
import { byteLength, type ProgressStepDetail } from "../src/feishu/progress-note.ts";
import { CardKitStream } from "../src/feishu/cardkit-stream.ts";
import { ReplyCard } from "../src/feishu/reply-card.ts";

type FetchCall = { url: string; init?: RequestInit };

function makeStep(over: Partial<ProgressStepDetail> = {}): ProgressStepDetail {
  return {
    toolName: "bash",
    ok: true,
    aborted: false,
    awaiting: false,
    running: false,
    ms: 350,
    summary: "git status",
    args: "git status",
    ...over,
  };
}

function stubFetch(calls: FetchCall[]) {
  return async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    if (url.endsWith("/tenant_access_token/internal")) {
      return new Response(JSON.stringify({ code: 0, tenant_access_token: "t", expire: 7200 }));
    }
    if (url.endsWith("/cardkit/v1/cards")) {
      return new Response(JSON.stringify({ code: 0, data: { card_id: "card-live" } }));
    }
    if (url.includes("/messages")) {
      return new Response(JSON.stringify({ code: 0, data: { message_id: "out-live" } }));
    }
    if (url.includes("/cardkit/v1/cards/card-live")) {
      return new Response(JSON.stringify({ code: 0 }));
    }
    throw new Error(`unexpected fetch: ${url}`);
  };
}

test("clipTailLines 截断更早的行与字符，只保留最新尾部", () => {
  const lines = Array.from({ length: 20 }, (_, i) => `line-${i + 1}`).join("\n");
  const res = clipTailLines(lines, 4, 200);
  assert.equal(res.truncated, true);
  assert.equal(res.droppedLines, 16);
  assert.equal(res.text, "line-17\nline-18\nline-19\nline-20");

  const longLine = "a".repeat(500);
  const charClipped = clipTailLines(longLine, 4, 60);
  assert.equal(charClipped.truncated, true);
  assert.equal(charClipped.text.length, 60);
});

test("clampViewportLines 严格守住最大行数与字节上限，并修补被切开的代码块围栏", () => {
  const lines = [
    "step 1",
    "step 2",
    "```",
    "log 1",
    "log 2",
    "log 3",
    "log 4",
    "log 5",
    "log 6",
    "```",
  ];
  const clamped = clampViewportLines(lines, 6, 2000);
  const outLines = clamped.split("\n");
  assert.ok(outLines.length <= 6, `行数超出硬上限: ${outLines.length}`);
  assert.match(outLines[0], /更早过程已滚动省略/);
  const fenceCount = outLines.filter((l) => l.trim() === "```").length;
  assert.equal(fenceCount % 2, 0, "代码块围栏必须成对闭合");

  const byteClamped = clampViewportLines(
    Array.from({ length: 10 }, (_, i) => `中文日志行-${i}-${"很长".repeat(40)}`),
    10,
    300,
  );
  assert.ok(byteLength(byteClamped) <= 300, `字节数超出上限: ${byteLength(byteClamped)}`);
});

test("LiveViewport 多步骤 + 长日志 + 思考流始终控制在定高窗口内", () => {
  const vp = new LiveViewport({ maxVisibleSteps: 4, maxTotalLines: 14, maxBytes: 2200 });
  const steps: ProgressStepDetail[] = Array.from({ length: 12 }, (_, i) =>
    makeStep({
      summary: `cmd-${i + 1}`,
      running: i === 11,
      ms: i === 11 ? 6500 : 120 * (i + 1),
      liveOutput:
        i === 11
          ? Array.from({ length: 30 }, (__, j) => `stdout-line-${j + 1}`).join("\n")
          : undefined,
    }),
  );

  const title = vp.renderTitle(steps, 10000);
  assert.match(title, /⏳ 执行中：bash/);
  assert.match(title, /第 12 步/);
  assert.match(title, /6\.0s/);

  const body = vp.renderBody(steps, 10000);
  const lines = body.split("\n");
  assert.ok(lines.length <= 14, `视窗总行数不得超过 14，实际 ${lines.length}`);
  assert.ok(byteLength(body) <= 2200, "视窗字节数不得超限");
  assert.match(body, /stdout-line-30/, "必须保留工具实时输出的最新尾部");
  assert.doesNotMatch(body, /cmd-1\b/, "更早步骤必须被滑动窗口截断");
});

test("LiveViewport 思考流实时滚动，并在收尾输出思考摘要", () => {
  const vp = new LiveViewport({ maxThinkingLines: 3, maxThinkingChars: 120 });
  vp.onThinkingStart(1000);
  vp.onThinkingDelta("第一行思考\n第二行思考\n第三行思考\n第四行思考\n第五行最新思考", 1500);

  const title = vp.renderTitle([], 5500);
  assert.match(title, /💭 思考中/);
  assert.match(title, /4\.0s/);

  const body = vp.renderBody([], 5500);
  assert.match(body, /第五行最新思考/);
  assert.doesNotMatch(body, /第一行思考/);

  vp.finish(6000);
  const summary = vp.finalThinkingSummary(6000);
  assert.ok(summary);
  assert.equal(summary!.ms, 5000);
  assert.match(summary!.text, /第五行最新思考/);
});

test("buildCardKitCardJson live 运行态默认展开带边框，终态合并思考与步骤为单行折叠面板", () => {
  const running = buildCardKitCardJson({
    status: "running",
    body: "",
    key: "p2p:u",
    runId: "r1",
    progress: "⏳ **bash** `npm test`",
    progressTitle: "⏳ 执行中：bash · 第 1 步",
    progressCollapsed: true,
    progressExpanded: true,
    progressBordered: true,
    streaming: true,
  }) as any;
  const panel = running.body.elements.find((e: any) => e.element_id === "progress_panel");
  assert.ok(panel);
  assert.equal(panel.expanded, true, "live 运行态应默认展开定高视窗");
  assert.deepEqual(panel.border, { color: "grey", corner_radius: "5px" });

  const doneWithBoth = buildCardKitCardJson({
    status: "done",
    body: "最终结论",
    progress: "ignored",
    progressBordered: true,
    steps: [makeStep({ summary: "git log", output: "abc123" })],
    thinking: { text: "先检查提交历史再总结", ms: 4200 },
  }) as any;
  const donePanels = doneWithBoth.body.elements.filter((e: any) => e.tag === "collapsible_panel");
  assert.equal(donePanels.length, 1, "终态只保留 1 个外层折叠面板");
  assert.equal(donePanels[0].expanded, false, "终态外层默认收起");
  assert.match(donePanels[0].header.title.content, /共 1 步 · 思考 4\.2s/);
  assert.equal(donePanels[0].elements.length, 2, "内含思考子面板 + 1 个步骤面板");

  // 无工具且无思考的简单问答：终态不残留空视窗面板
  const doneClean = buildCardKitCardJson({
    status: "done",
    body: "你好",
    progress: "⏳ 等待模型思考或调用工具…",
    progressBordered: true,
    steps: [],
  }) as any;
  assert.equal(
    doneClean.body.elements.some((e: any) => e.tag === "collapsible_panel"),
    false,
    "无步骤且无思考时，终态卡不展示空过程面板",
  );
});

test("live 模式 ReplyCard：调用工具前的旁白归入过程视窗，正文只保留最终答复", async () => {
  const sent: any[] = [];
  const transport = {
    replyCard: async (_m: string, c: object) => { sent.push(c); return "m1"; },
    createCard: async (_c: string, c: object) => { sent.push(c); return "m1"; },
    updateCard: async (_m: string, c: object) => { sent.push(c); },
  };
  const card = new ReplyCard("p2p:u1", { chatId: "oc_1" }, transport, {
    enabled: false,
    progressMode: "live",
  });
  await card.start();

  card.updateFromEvent({
    type: "message_update",
    assistantMessageEvent: { type: "thinking_delta", delta: "先查一下 git log" },
  });
  card.append("Let me verify the commits first.");
  assert.equal(card.bodyText, "Let me verify the commits first.");

  // 触发非提问类工具：旁白被折叠进过程视窗，正文清空准备承接最终答复
  card.updateFromEvent({
    type: "tool_execution_start",
    toolCallId: "t1",
    toolName: "bash",
    args: { command: "git log -n 5" },
  });
  assert.equal(card.bodyText, "");
  assert.match(card.progressText, /Let me verify the commits first\./);

  // 工具实时输出流进入视窗
  card.updateFromEvent({
    type: "tool_execution_update",
    toolCallId: "t1",
    toolName: "bash",
    partialResult: { content: [{ type: "text", text: "commit a1\ncommit a2" }] },
  });
  assert.match(card.progressText, /commit a2/);

  card.updateFromEvent({
    type: "tool_execution_end",
    toolCallId: "t1",
    toolName: "bash",
    isError: false,
    result: { content: [{ type: "text", text: "commit a1\ncommit a2" }] },
  });

  card.append("这是最终的简洁汇总。");
  await card.completeWithAnswer("这是最终的简洁汇总。");
  assert.equal(card.bodyText, "这是最终的简洁汇总。");
});

test("live 模式遇到 feishu_ask 时不折叠提问前的正文", async () => {
  const transport = {
    replyCard: async () => "m1",
    updateCard: async () => {},
  };
  const card = new ReplyCard("p2p:u2", "m0", transport, {
    enabled: false,
    progressMode: "live",
  });
  await card.start();
  card.append("开始前需要你确认两个选项：");
  card.updateFromEvent({
    type: "tool_execution_start",
    toolCallId: "ask1",
    toolName: "feishu_ask",
    args: { questions: [{ header: "方案", question: "选哪个？", options: [{ label: "A" }, { label: "B" }] }] },
  });
  assert.equal(card.bodyText, "开始前需要你确认两个选项：", "feishu_ask 前的正文必须留在卡片上");
});

test("live 模式若工具后模型未再吐新字，兜底保留已折叠的旁白不丢内容", async () => {
  const transport = {
    replyCard: async () => "m1",
    updateCard: async () => {},
  };
  const card = new ReplyCard("p2p:u3", "m0", transport, {
    enabled: false,
    progressMode: "live",
  });
  await card.start();
  card.append("已经检查完毕，没有异常。");
  card.updateFromEvent({
    type: "tool_execution_start",
    toolCallId: "t1",
    toolName: "bash",
    args: { command: "true" },
  });
  card.updateFromEvent({ type: "tool_execution_end", toolCallId: "t1", toolName: "bash", isError: false });
  await card.completeWithAnswer("No response.");
  assert.equal(card.bodyText, "已经检查完毕，没有异常。");
});

test("CardKitStream.resetContent 清空已推送正文时用空格占位，绝不传空串给飞书", async () => {
  const originalFetch = globalThis.fetch;
  const calls: FetchCall[] = [];
  globalThis.fetch = stubFetch(calls) as typeof fetch;
  try {
    const stream = new CardKitStream("a", "s", "feishu", "incoming-1", async () => {}, {
      conversationKey: "p2p:u",
      runId: "r1",
      progressEnabled: true,
      progressCollapsed: true,
      progressExpanded: true,
      progressBordered: true,
    });
    await stream.startImmediately();
    stream.append("Let me check...");
    await (stream as any).tick();
    stream.resetContent();
    await (stream as any).tick();
    stream.append("最终答复");
    await (stream as any).tick();

    const contentPuts = calls
      .filter((c) => c.url.includes("/elements/content/content"))
      .map((c) => JSON.parse(String(c.init?.body)).content);
    assert.deepEqual(contentPuts, ["Let me check...", " ", "最终答复"]);
    await stream.close("最终答复", "done", undefined, [], { text: "思考", ms: 1200 });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("非 live 模式（steps）多轮助手文本之间自动补空行分段，不再粘连", async () => {
  const transport = {
    replyCard: async () => "m1",
    updateCard: async () => {},
  };
  const card = new ReplyCard("p2p:u4", "m0", transport, {
    enabled: false,
    progressMode: "steps",
  });
  await card.start();
  card.append("先查一下配置。");
  card.updateFromEvent({
    type: "tool_execution_start",
    toolCallId: "t1",
    toolName: "read",
    args: { path: "package.json" },
  });
  card.updateFromEvent({ type: "tool_execution_end", toolCallId: "t1", toolName: "read", isError: false });
  card.append("已经查完。");
  assert.equal(card.bodyText, "先查一下配置。\n\n已经查完。");
});
