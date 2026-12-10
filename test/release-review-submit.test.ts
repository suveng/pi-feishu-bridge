/**
 * 勾选卡提交链路的两条兜底回归（2026-12-10 黄智样「点开始审查没反应」）：
 * ① 读消息正文必须带 `card_msg_content_type=user_card_content`。不带它时飞书把 2.0 卡降级成
 *    `{title, elements}` 的 1.0 视图（元素只剩「请升级至最新版本客户端」），
 *    于是「回读卡片标题拿版本」的兜底永远失败，用户点了没有任何反馈。
 * ② 勾选值只存在于表单提交值 formValue.kinds 里，卡片 value 里写死的是 version/cwd。
 *    早先直接信 value.kinds 会出现「明明勾了却提示至少勾选一套审查」。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { kindsFromFormValue, messageContentUrl } from "../src/feishu/card-actions.ts";
import { parseReviewPickCardVersion } from "../src/feishu/release-cards.ts";

test("TC-POOL-192 读消息正文的 URL 必须带 user_card_content，否则 2.0 卡只能读到「请升级客户端」", () => {
  const url = messageContentUrl("om_test");
  assert.equal(url, "/open-apis/im/v1/messages/om_test?card_msg_content_type=user_card_content");
  assert.ok(url.includes("card_msg_content_type=user_card_content"), "缺这个参数兜底就失效");
});

test("TC-POOL-193 飞书降级出的 1.0 视图（顶层 title）也能解出版本名", () => {
  // 实测样本：不带 user_card_content 拉 2.0 卡时飞书返回的就是这个形状
  const degraded = JSON.stringify({
    title: "发版审查 · 1.3.6",
    elements: [
      [{ tag: "img", image_key: "img_v3_xxx" }, { tag: "text", text: "请升级至最新版本客户端，以查看内容" }],
    ],
  });
  assert.equal(parseReviewPickCardVersion(degraded), "1.3.6", "降级视图只能从顶层 title 解版本");
  // 不是勾选卡的标题（版本面板 / 完成卡）一律拒，绝不猜
  assert.equal(parseReviewPickCardVersion(JSON.stringify({ title: "版本发布面板", elements: [] })), undefined);
});

test("TC-POOL-194 勾选值只从 formValue.kinds 取，未知 key 丢弃、顺序按面板口径", () => {
  assert.deepEqual(kindsFromFormValue({ kinds: ["google", "experience"] }), ["experience", "google"]);
  assert.deepEqual(kindsFromFormValue({ kinds: ["不存在的口径"] }), [], "陌生 key 不能带偏审查");
  assert.deepEqual(kindsFromFormValue(undefined), [], "没提交表单就是空，交给上层提示");
  assert.deepEqual(kindsFromFormValue({ kinds: "experience" }), [], "非数组一律当没选");
});
