/**
 * 「发版并关闭任务集」确认卡结构与点击处理用例（不连飞书）。
 *
 * 卡片是发生产的最后一道人工闸门：结构用例要钉住「阻塞时不出现确认按钮」与「回调 value 必须带集名+cwd」，
 * 否则一次手滑就把半个仓库发上生产。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildProdReleaseCard,
  handleProdReleaseCardAction,
  isProdReleaseActionValue,
  PROD_RELEASE_CANCEL_OP,
  PROD_RELEASE_GO_OP,
} from "../src/feishu/prod-release-card.ts";
import type { ProdReleasePlan } from "../src/feishu/prod-release-plan.ts";
import type { FeishuTransport } from "../src/feishu/transport.ts";

function plan(patch: Partial<ProdReleasePlan> = {}): ProdReleasePlan {
  return {
    ok: true,
    collection: "v1.3.7",
    poolRoot: "/w/知识库/需求池",
    repoRoot: "/w",
    tasks: [
      { id: "R-1", name: "水果机体验优化", stage: "待发布", ends: ["Rust", "Quasar"] },
      { id: "R-2", name: "礼物比例", stage: "测试中", ends: ["Flutter"] },
    ],
    blockers: [],
    reasons: [],
    targets: [
      { key: "rust_server", label: "服务端 rust_server", ends: ["Rust"], cwdRel: "rust_server", commands: [], kind: "deploy" },
      { key: "flutter", label: "客户端 Flutter（打 release 包）", ends: ["Flutter"], cwdRel: "", commands: [], kind: "flutter" },
    ],
    head: "abcdef1234567890",
    branch: "main",
    dirty: [],
    migrations: ["rust_server/migrations/600_add_x.sql"],
    migrationsBase: "prod/rust_server-20261208",
    inWindow: false,
    estimateMinutes: 35,
    ...patch,
  };
}

type Button = { text?: { content?: string }; behaviors?: Array<{ value?: Record<string, unknown> }> };

function collectButtons(card: unknown): Button[] {
  const out: Button[] = [];
  const walk = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    const obj = node as Record<string, unknown>;
    if (obj.tag === "button") out.push(obj as Button);
    for (const value of Object.values(obj)) walk(value);
  };
  walk(card);
  return out;
}

function cardText(card: unknown): string {
  const parts: string[] = [];
  const walk = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    const obj = node as Record<string, unknown>;
    if (obj.tag === "markdown" && typeof obj.content === "string") parts.push(obj.content);
    for (const value of Object.values(obj)) walk(value);
  };
  walk(card);
  return parts.join("\n");
}

test("可发时：确认卡摊开成员/顺序/迁移/预估，且确认与取消各一个按钮", () => {
  const card = buildProdReleaseCard({ plan: plan(), cwd: "/w" });
  const text = cardText(card);
  assert.ok(text.includes("v1.3.7"), text);
  assert.ok(text.includes("水果机体验优化"), text);
  assert.ok(text.includes("main@abcdef12"), text);
  assert.ok(text.includes("服务端 rust_server → 客户端 Flutter（打 release 包）"), text);
  assert.ok(text.includes("约 35 分钟"), text);
  assert.ok(text.includes("600_add_x.sql"), text);
  assert.ok(text.includes("发版窗口之外"), "窗口外必须提醒");

  const buttons = collectButtons(card);
  const labels = buttons.map((b) => b.text?.content);
  // 2026-12-11 黄智样反馈：二级卡把面板整张换掉，必须留「← 返回任务池」，否则点进去回不去
  assert.deepEqual(labels, ["确认发生产并关集", "取消", "← 返回任务池"]);
  const back = buttons[2].behaviors?.[0]?.value;
  assert.deepEqual(back, { op: "back-to-pool", cwd: "/w" }, "返回按钮必须带 cwd，回调里的 process.cwd() 不可信");
  assert.equal(buttons[0].behaviors?.[0]?.value?.op, PROD_RELEASE_GO_OP);
  assert.equal(buttons[1].behaviors?.[0]?.value?.op, PROD_RELEASE_CANCEL_OP);
  // value 必须带集名与 cwd：回调发生在 daemon 里，process.cwd() 不可信
  assert.deepEqual(buttons[0].behaviors?.[0]?.value, { op: PROD_RELEASE_GO_OP, collection: "v1.3.7", cwd: "/w" });
});

test("不可发时：只列原因 + 重新检查，绝不出现「确认发生产」", () => {
  const card = buildProdReleaseCard({
    plan: plan({ ok: false, reasons: ["工作区有未提交改动（2 处）"], targets: [], estimateMinutes: 0 }),
    cwd: "/w",
  });
  const text = cardText(card);
  assert.ok(text.includes("工作区有未提交改动"), text);
  const labels = collectButtons(card).map((b) => b.text?.content);
  assert.deepEqual(labels, ["重新检查", "← 返回任务池"]);
  assert.ok(!labels.includes("确认发生产并关集"));
});

test("回调 value 解析：缺集名/缺 cwd/陌生 op 一律不认", () => {
  assert.equal(isProdReleaseActionValue({ op: PROD_RELEASE_GO_OP, collection: "x", cwd: "/w" }), true);
  assert.equal(isProdReleaseActionValue({ op: PROD_RELEASE_GO_OP, cwd: "/w" }), false);
  assert.equal(isProdReleaseActionValue({ op: PROD_RELEASE_GO_OP, collection: "x" }), false);
  assert.equal(isProdReleaseActionValue({ op: "other", collection: "x", cwd: "/w" }), false);
  assert.equal(isProdReleaseActionValue(undefined), false);
});

test("点取消：只回执一句，不发版不关集", async () => {
  const texts: string[] = [];
  const transport = {
    async sendText(_chatId: string, text: string) {
      texts.push(text);
    },
  } as unknown as FeishuTransport;
  const card = await handleProdReleaseCardAction({
    action: { value: { op: PROD_RELEASE_CANCEL_OP, collection: "v1.3.7", cwd: "/w" }, chatId: "oc_x" },
    transport,
  });
  assert.ok(card, "取消也要换掉确认卡，避免重复点击");
  assert.ok(texts[0].includes("没有发版"), texts.join("\n"));
  // 结果卡同样是把面板换掉的整卡，必须留回面板的入口
  const back = collectButtons(card).find((b) => b.text?.content === "← 返回任务池");
  assert.ok(back, "取消后的结果卡必须有「← 返回任务池」");
  assert.deepEqual(back!.behaviors?.[0]?.value, { op: "back-to-pool", cwd: "/w" });
});
