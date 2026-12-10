/**
 * 审批闭环卡片单测：结构 + 上限（飞书服务端才校验卡片字段，写错整卡被拒）。
 * - 按钮 value 必须能被 parseApprovalActionValue 还原（否则点了没反应）
 * - 正文预览/错误文案截断上限；列表最多 10 行
 * - PENDING 全套按钮 / 终态只留刷新；授权卡必须有「去授权」链接与重试按钮
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildApprovalCard,
  buildApprovalListCard,
  buildApprovalScopeCard,
  buildApprovalSetupCard,
  isApprovalActionValue,
  parseApprovalActionValue,
} from "../src/feishu/approval-cards.ts";

type Card = Record<string, unknown>;

function walk(node: unknown, visit: (n: Card) => void): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit);
    return;
  }
  const card = node as Card;
  visit(card);
  for (const value of Object.values(card)) walk(value, visit);
}

function buttons(card: unknown): Card[] {
  const out: Card[] = [];
  walk(card, (n) => {
    if (n.tag === "button") out.push(n);
  });
  return out;
}

/* ---------------- action value 解析 ---------------- */

test("value 解析：六个带 code 的动作 + list；缺 code / 未知动作 → undefined", () => {
  for (const action of ["pass", "reject", "cancel", "remind", "refresh", "subscribe"]) {
    const v = { action: `pi_feishu_appr_${action}`, code: "IC" };
    assert.equal(isApprovalActionValue(v), true);
    assert.deepEqual(parseApprovalActionValue(v), v);
    assert.equal(parseApprovalActionValue({ action: `pi_feishu_appr_${action}` }), undefined);
  }
  assert.deepEqual(parseApprovalActionValue({ action: "pi_feishu_appr_list" }), { action: "pi_feishu_appr_list" });
  assert.equal(parseApprovalActionValue({ action: "pi_feishu_appr_unknown", code: "IC" }), undefined);
  assert.equal(parseApprovalActionValue({ action: "pi_feishu_sched_toggle", id: "x" }), undefined);
  assert.equal(isApprovalActionValue(undefined), false);
  assert.equal(isApprovalActionValue("pi_feishu_appr_pass"), false);
});

/* ---------------- 审批卡结构 ---------------- */

test("审批卡：PENDING 给全套按钮，每个 value 都能还原；终态只留刷新", () => {
  const pending = buildApprovalCard({ code: "IC1", status: "PENDING", applicantLabel: "ou_x", bodyPreview: "候选点" });
  const labels = buttons(pending).map((b) => (b.text as any).content);
  assert.deepEqual(labels, ["同意", "拒绝", "催办", "撤回", "刷新状态"]);
  for (const b of buttons(pending)) {
    assert.ok(parseApprovalActionValue(b.value), `按钮 value 必须可解析：${JSON.stringify(b.value)}`);
    assert.equal((b.value as any).code, "IC1");
  }
  for (const status of ["APPROVED", "REJECTED", "CANCELED", "TIMEOUT"] as const) {
    const card = buildApprovalCard({ code: "IC1", status });
    const bs = buttons(card);
    assert.equal(bs.length, 1);
    assert.equal((bs[0].value as any).action, "pi_feishu_appr_refresh");
  }
});

test("审批卡：所有按钮都有 plain_text 文案与 value/url（缺了飞书整卡拒绝）", () => {
  const cards = [
    buildApprovalCard({ code: "IC", status: "PENDING" }),
    buildApprovalSetupCard({ reason: "未配置", configPath: "/tmp/config.pi.json" }),
    buildApprovalScopeCard({ scopes: ["approval:approval"], reason: "Access denied", appId: "cli_x", retry: { action: "pi_feishu_appr_pass", code: "IC" } }),
    buildApprovalListCard({ tasks: [{ instanceCode: "IC", title: "t" }] }),
  ];
  for (const card of cards) {
    for (const b of buttons(card)) {
      assert.equal((b.text as any)?.tag, "plain_text");
      assert.ok(typeof (b.text as any)?.content === "string" && (b.text as any).content.length > 0);
      assert.ok(b.value !== undefined || typeof b.url === "string", "按钮必须带 value 或 url");
      if (b.value !== undefined) assert.ok(parseApprovalActionValue(b.value));
    }
  }
});

test("审批卡：正文预览截断到 300 字（卡片超长会被飞书拒绝）", () => {
  const long = "字".repeat(2000);
  const card = buildApprovalCard({ code: "IC", status: "PENDING", bodyPreview: long });
  const texts: string[] = [];
  walk(card, (n) => {
    if (n.tag === "markdown" && typeof n.content === "string") texts.push(n.content);
  });
  assert.ok(texts.some((t) => t === `${"字".repeat(300)}…`), "预览必须是 300 字 + 省略号");
  assert.ok(!texts.some((t) => t.includes("字".repeat(301))));
});

/* ---------------- 引导卡 / 授权卡 ---------------- */

test("配置引导卡：给出 config 路径、approvalCode 键名与审批后台链接", () => {
  const card = buildApprovalSetupCard({ reason: "未配置 learnApproval.approvalCode", configPath: "/data/config.pi.json" });
  const texts: string[] = [];
  walk(card, (n) => {
    if (n.tag === "markdown" && typeof n.content === "string") texts.push(n.content);
  });
  const all = texts.join("\n");
  assert.ok(all.includes("/data/config.pi.json"));
  assert.ok(all.includes("learnApproval.approvalCode"));
  assert.ok(all.includes("多行文本"));
  const links = buttons(card).filter((b) => typeof b.url === "string");
  assert.ok(links.some((b) => String(b.url).includes("feishu.cn/approval/admin")));
});

test("授权卡：点名 scope + 去授权链接（带 appId 的权限页）+ 重试按钮还原原动作", () => {
  const retry = { action: "pi_feishu_appr_pass" as const, code: "IC9" };
  const card = buildApprovalScopeCard({ scopes: ["approval:approval", "approval:task"], reason: "Access denied", appId: "cli_abc", retry });
  const texts: string[] = [];
  walk(card, (n) => {
    if (n.tag === "markdown" && typeof n.content === "string") texts.push(n.content);
  });
  const all = texts.join("\n");
  assert.ok(all.includes("approval:approval"));
  assert.ok(all.includes("approval:task"));
  assert.ok(all.includes("发布应用版本"));
  const bs = buttons(card);
  const link = bs.find((b) => typeof b.url === "string");
  assert.equal(link?.url, "https://open.feishu.cn/app/cli_abc/permission");
  const retryBtn = bs.find((b) => b.value !== undefined);
  assert.deepEqual(retryBtn?.value, retry);
  // 无 appId 时退回开发者后台首页，仍然可点
  const fallback = buildApprovalScopeCard({ scopes: [], reason: "x" });
  assert.ok(buttons(fallback).some((b) => b.url === "https://open.feishu.cn/app"));
});

test("授权卡：原始错误截断到 300 字", () => {
  const card = buildApprovalScopeCard({ scopes: [], reason: "e".repeat(1000), appId: "cli_x" });
  const texts: string[] = [];
  walk(card, (n) => {
    if (n.tag === "markdown" && typeof n.content === "string") texts.push(n.content);
  });
  assert.ok(texts.some((t) => t.includes(`${"e".repeat(300)}…`)));
  assert.ok(!texts.some((t) => t.includes("e".repeat(301))));
});

/* ---------------- 待办列表卡 ---------------- */

test("待办列表卡：最多 10 行，每行同意/拒绝按钮 value 指向对应实例", () => {
  const tasks = Array.from({ length: 15 }, (_, i) => ({ instanceCode: `IC${i}`, title: `任务${i}` }));
  const card = buildApprovalListCard({ tasks });
  const bs = buttons(card).filter((b) => b.value !== undefined && (b.value as any).action !== "pi_feishu_appr_list");
  assert.equal(bs.length, 20, "10 行 × 同意/拒绝");
  assert.deepEqual(bs[0].value, { action: "pi_feishu_appr_pass", code: "IC0" });
  assert.deepEqual(bs[19].value, { action: "pi_feishu_appr_reject", code: "IC9" });
  const empty = buildApprovalListCard({ tasks: [] });
  const texts: string[] = [];
  walk(empty, (n) => {
    if (n.tag === "markdown" && typeof n.content === "string") texts.push(n.content);
  });
  assert.ok(texts.join("\n").includes("没有待你审批"));
});