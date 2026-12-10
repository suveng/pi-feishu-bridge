/**
 * 审批闭环的传输层接线测试（不联网）：
 * 1. 卡片回调返回 {toast} 时直接透传（安全拒绝用轻提示，不改卡片）；返回卡片仍走 raw 包装；
 * 2. learn-approval 建单失败要带出飞书业务错误码（引导卡/授权卡分类的依据）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataDir = mkdtempSync(join(tmpdir(), "feishu-approval-transport-"));
process.env.FEISHU_DATA_DIR = dataDir;
const { FeishuTransport } = await import("../src/feishu/transport.ts");
const { LearnApprovalClient } = await import("../src/feishu/learn-approval.ts");

test.after(() => rmSync(dataDir, { recursive: true, force: true }));

function makeTransport(onCardAction: (action: any) => Promise<any>): any {
  const t = Object.create(FeishuTransport.prototype);
  t.config = { appId: "cli_test", appSecret: "secret", domain: "feishu" };
  t.onCardAction = onCardAction;
  return t;
}

const CARD_EVENT = {
  context: { open_message_id: "om_1", open_chat_id: "oc_1" },
  operator: { open_id: "ou_x" },
  action: { value: { action: "pi_feishu_appr_pass", code: "IC" } },
};

test("卡片回调：{toast} 原样透传（不再包成 card.raw）", async () => {
  const toast = { toast: { type: "error", content: "你不是该审批单的当前审批人" } };
  const t = makeTransport(async () => toast);
  const result = await t.handleCardAction(CARD_EVENT);
  assert.deepEqual(result, toast);
});

test("卡片回调：返回卡片 JSON 仍包成 {card:{type:raw,data}}", async () => {
  const card = { config: { wide_screen_mode: true }, elements: [] };
  const t = makeTransport(async () => card);
  const result = await t.handleCardAction(CARD_EVENT);
  assert.deepEqual(result, { card: { type: "raw", data: card } });
});

test("卡片回调：无返回值时透传 undefined", async () => {
  const t = makeTransport(async () => undefined);
  assert.equal(await t.handleCardAction(CARD_EVENT), undefined);
});

test("learn-approval：建单失败带出业务错误码（axios 4xx body 在 response.data）", async () => {
  const client = new LearnApprovalClient({
    api: {
      request: async (args: any) => {
        if (args.method === "GET") return { code: 0, data: { form: JSON.stringify({ widgets: [{ id: "w1", type: "textarea" }] }) } };
        const error: any = new Error("Request failed with status code 400");
        error.response = { data: { code: 99991672, msg: "Access denied. One of the following scopes is required: [approval:approval]" } };
        throw error;
      },
    },
    config: { approvalCode: "AC" },
  });
  const result = await client.create({ body: "候选点", applicantOpenId: "ou_x" });
  assert.equal(result.ok, false);
  assert.equal(result.code, 99991672);
  assert.ok(String(result.detail).includes("Access denied"), "detail 必须用飞书业务 msg 而不是 HTTP 状态码文案");
});

test("learn-approval：HTTP 200 业务失败（code!=0 无实例号）也带出 code", async () => {
  const client = new LearnApprovalClient({
    api: {
      request: async (args: any) => {
        if (args.method === "GET") return { code: 0, data: { form: JSON.stringify({ widgets: [{ id: "w1", type: "textarea" }] }) } };
        return { code: 1390002, msg: "approval code not found" };
      },
    },
    config: { approvalCode: "AC" },
  });
  const result = await client.create({ body: "候选点", applicantOpenId: "ou_x" });
  assert.equal(result.ok, false);
  assert.equal(result.code, 1390002);
});