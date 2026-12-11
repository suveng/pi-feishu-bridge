/**
 * 开发通知群出口（dev-notify）用例：webhook 发送判定、汇总文本拼装、超长切段。
 * 全部用假 fetch：不真发网络请求，不连飞书。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildReviewSummaryText,
  sendDevNotify,
  sendDevNotifyText,
  splitDevNotifyText,
} from "../src/feishu/dev-notify.ts";
import type { ReviewRunResult } from "../src/feishu/release-review-runner.ts";

/** 假 fetch：按给定状态码与响应体返回，并记录请求体 */
function fakeFetch(status: number, body: string) {
  const calls: { url: string; body: string }[] = [];
  const impl = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), body: String(init?.body ?? "") });
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => body,
    } as unknown as Response;
  }) as unknown as typeof fetch;
  return { impl, calls };
}

const ok1: ReviewRunResult = { kind: "experience", kindName: "体验审查", ok: true, answer: "1. 没有问题" };
const bad1: ReviewRunResult = { kind: "google", kindName: "谷歌审核", ok: false, error: "模型挂了" };

test("TC-F-RELEASE-002-39 webhook 返回 code=0 或 StatusCode=0 才算发成功", async () => {
  const a = fakeFetch(200, '{"code":0,"data":{}}');
  assert.equal((await sendDevNotify("https://x/hook", "hi", a.impl)).ok, true);
  assert.match(a.calls[0].body, /"msg_type":"text"/, "必须是 text 消息体");
  assert.match(a.calls[0].body, /"hi"/);

  const b = fakeFetch(200, '{"StatusCode":0,"StatusMessage":"success"}');
  assert.equal((await sendDevNotify("https://x/hook", "hi", b.impl)).ok, true, "老版自定义机器人字段是 StatusCode");

  const c = fakeFetch(200, '{"code":19001,"msg":"param invalid"}');
  const failed = await sendDevNotify("https://x/hook", "hi", c.impl);
  assert.equal(failed.ok, false);
  assert.match(String(failed.error), /19001/);

  const d = fakeFetch(500, "boom");
  const http = await sendDevNotify("https://x/hook", "hi", d.impl);
  assert.equal(http.ok, false);
  assert.match(String(http.error), /HTTP 500/);
});

test("TC-F-RELEASE-002-40 没配 webhook 时不发请求，直接返回可读原因", async () => {
  const fake = fakeFetch(200, '{"code":0}');
  const result = await sendDevNotify("   ", "hi", fake.impl);
  assert.equal(result.ok, false);
  assert.match(String(result.error), /devNotifyWebhook/);
  assert.equal(fake.calls.length, 0, "没地址就不许发请求");
});

test("TC-F-RELEASE-002-41 汇总文本：@所有人、版本、通过失败数、失败原因、去掉 markdown 符号", () => {
  const text = buildReviewSummaryText({
    version: "1.3.6",
    needCount: 13,
    results: [
      { ...ok1, answer: "## 结论\n1. 首次进入白屏\n2. 兼容无问题" },
      bad1,
    ],
    answers: { experience: "## 结论\n1. 首次进入白屏\n2. 兼容无问题" },
  });
  assert.ok(text.startsWith('<at user_id="all">所有人</at>'), "第一行是 @所有人，群里才知道要看");
  assert.match(text, /发版审查结果 · 1\.3\.6/);
  assert.match(text, /待发布需求 13 条 · 共 2 套，通过 1，失败 1/);
  assert.match(text, /1\. 体验审查 ✅/, "序号 + 口径名 + 结果标记");
  assert.match(text, /首次进入白屏/, "摘要来自模型结论");
  assert.doesNotMatch(text, /##/, "不许把 markdown 标题塞进群文本");
  assert.match(text, /2\. 谷歌审核 ❌ 模型挂了/, "失败要带原因");
});

test("TC-F-RELEASE-002-42 汇总超长时按行截断并写明省略，绝不把一整篇塞进群", () => {
  const long = "很长的结论".repeat(400);
  const text = buildReviewSummaryText({
    version: "1.3.6",
    needCount: 1,
    results: [{ ...ok1, answer: long }],
    answers: { experience: long },
  });
  assert.ok(text.length <= 3000, `单条汇总不得超过 3000 字符，实际 ${text.length}`);
  assert.match(text, /省略|…/, "截断必须留可见的省略标记");
});

test("TC-F-RELEASE-002-43 切段：短文本一段，超长按行切且最多 5 段并写省略", () => {
  assert.deepEqual(splitDevNotifyText("短"), ["短"]);
  // 80 行只够切 2 段：这种情况不该出现「省略」（内容都还在）
  const twoSegments = Array.from({ length: 80 }, (_, i) => `第 ${i} 行${"内容".repeat(30)}`).join("\n");
  const two = splitDevNotifyText(twoSegments);
  assert.ok(two.length > 1 && two.length < 5, `80 行应切 2~4 段，实际 ${two.length}`);
  assert.doesNotMatch(two.join("\n"), /省略/, "没超上限就不许凭空写省略");
  // 300 行超过 5 段上限：必须停在 5 段，并写明后续省略
  const many = Array.from({ length: 300 }, (_, i) => `第 ${i} 行${"内容".repeat(30)}`).join("\n");
  const segments = splitDevNotifyText(many);
  assert.equal(segments.length, 5, `超长文本应停在 5 段，实际 ${segments.length}`);
  assert.match(segments[segments.length - 1], /省略/, "被截掉的部分要写明省略");
  for (const segment of segments) {
    assert.ok(segment.length <= 3000, "单段不得超过 3000 字符");
  }
});

test("TC-F-RELEASE-002-44 多条发送：任一段失败就报第几段失败", async () => {
  const many = Array.from({ length: 300 }, (_, i) => `第 ${i} 行${"内容".repeat(30)}`).join("\n");
  const fake = fakeFetch(200, '{"code":0}');
  const good = await sendDevNotifyText("https://x/hook", many, fake.impl);
  assert.equal(good.ok, true);
  assert.ok(fake.calls.length > 1, "超长要拆段发");

  const bad = fakeFetch(500, "boom");
  const failed = await sendDevNotifyText("https://x/hook", many, bad.impl);
  assert.equal(failed.ok, false);
  assert.match(String(failed.error), /第 1\/\d+ 段/, "失败要说清是第几段");
});
