/**
 * 收尾卡底部指标（耗时 · 上下文 · 模型）。
 *
 * 用户拿这三个数判断要不要压缩上下文、刚才用的是哪个模型，所以数值必须
 * 真的来自 message_end 的 usage，而不是猜的。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { ReplyCard } from "../src/feishu/reply-card.ts";

function fakeTransport() {
  const sent: any[] = [];
  let seq = 0;
  return {
    sent,
    replyCard(messageId: string, card: object) {
      sent.push(card);
      return Promise.resolve(`m${++seq}`);
    },
    createCard(chatId: string, card: object) {
      sent.push(card);
      return Promise.resolve(`m${++seq}`);
    },
    updateCard(messageId: string, card: object) {
      sent.push(card);
      return Promise.resolve();
    },
  };
}

function assistantMessageEnd(totalTokens: number, provider: string, model: string) {
  return {
    type: "message_end",
    message: {
      role: "assistant",
      provider,
      model,
      usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: totalTokens, totalTokens },
    },
  };
}

test("收尾卡底部带上耗时、上下文与模型", async () => {
  const transport = fakeTransport();
  const card = new ReplyCard("p2p:user", { chatId: "oc_chat" }, transport, { enabled: false });
  await card.start();
  card.updateFromEvent(assistantMessageEnd(64700, "devpilot", "deepseek-v4-1-flash"));
  await card.completeWithAnswer("回答正文");
  const text = JSON.stringify(transport.sent);
  assert.match(text, /64\.7k/);
  assert.match(text, /devpilot\/deepseek-v4-1-flash/);
  assert.match(text, /\d+\.\ds/);
});

test("没有 usage 时只写耗时，不编造上下文与模型", async () => {
  const transport = fakeTransport();
  const card = new ReplyCard("p2p:user", { chatId: "oc_chat" }, transport, { enabled: false });
  await card.start();
  await card.completeWithAnswer("回答正文");
  const text = JSON.stringify(transport.sent);
  assert.doesNotMatch(text, /grey'>[^<]*k/);
  assert.doesNotMatch(text, /devpilot\//);
});

test("上下文取最后一条 assistant 消息，不被中途的小值覆盖回退", async () => {
  const transport = fakeTransport();
  const card = new ReplyCard("p2p:user", { chatId: "oc_chat" }, transport, { enabled: false });
  await card.start();
  card.updateFromEvent(assistantMessageEnd(64700, "devpilot", "deepseek-v4-1-flash"));
  card.updateFromEvent(assistantMessageEnd(65900, "devpilot", "deepseek-v4-1-flash"));
  await card.completeWithAnswer("回答正文");
  const text = JSON.stringify(transport.sent);
  assert.match(text, /65\.9k/);
});
