import test from "node:test";
import assert from "node:assert/strict";
import { parsePoolIntent, readPoolIntentForm } from "../src/feishu/nl-pool-intent.ts";
import { buildPoolIntentCard } from "../src/feishu/nl-pool-card.ts";

/**
 * 自然语言建任务的两条硬规矩（2026-12-02 用户要求「识别版本/任务池/任务集，自动填充并弹面板」）：
 * 1. 只在真的在下单时才触发 —— 误判会把「讨论任务池怎么用」这种话吞掉，用户完全看不到回复；
 * 2. 卡片必须能被飞书接受 —— 交互组件缺 name、输入框超 1000 字都会被整卡拒绝（230099 / 11310）。
 */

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

const CARD_CTX = {
  collections: [{ name: "v1.3.5" }],
  sessionKind: "p2p" as const,
  cwd: "/tmp/workspace",
};

test("命中用户原话：建任务到 1.3.6 任务集并拉群", () => {
  const intent = parsePoolIntent("建任务到1.3.6任务集并拉群");
  assert.ok(intent, "这句话必须触发面板");
  assert.equal(intent.collection, "1.3.6");
  assert.equal(intent.version, "1.3.6");
  assert.equal(intent.pool, "版本池");
  assert.equal(intent.wantGroup, true);
});

test("正文与指令写在一句里时，正文要留在 desc 里", () => {
  const text =
    "其他动画礼物，如Holding hands、Roller coaster.播放时都有明显压缩的现象，先定位一下并修复 / 建任务到1.3.6任务集并拉群";
  const intent = parsePoolIntent(text);
  assert.ok(intent);
  assert.ok(intent.desc.includes("压缩"), `desc 应保留问题描述，实际：${intent.desc}`);
  assert.ok(!intent.desc.includes("任务集"), `desc 不应残留指令，实际：${intent.desc}`);
  assert.equal(intent.collection, "1.3.6");
});

test("讨论 / 改造插件的话一律不触发（2026-12-03 误判事故回归）", () => {
  // 用户原话：这句话被旧动作词正则命中，插件弹了「确认建任务」卡片，用户连问三次「你怎么又给我建任务了」
  const accident =
    "修改飞书桥接插件，不是让你建任务，任务池相关逻辑修改:任务池有所有任务，任务集不归属于任务池，" +
    "是一个独立的概念，任务集可以加任务池的任务进去，任务集允许有多个";
  assert.equal(parsePoolIntent(accident), undefined, "描述任务池规则的话不能当成下单");

  for (const text of [
    "任务集的逻辑要改成独立分组",
    "建任务集 1.4.0",
    "说明一下任务池的概念",
    "把任务集的概念调整成不属于池",
    "代码里允许任务集跨池",
  ]) {
    assert.equal(parsePoolIntent(text), undefined, `不该触发：${text}`);
  }
});

test("真的下单仍然要触发（收紧判据后不能漏）", () => {
  for (const text of ["建任务到 1.3.6 任务集", "新建一个任务 临时池", "加个任务到临时池"]) {
    assert.ok(parsePoolIntent(text), `应当触发：${text}`);
  }
});

test("疑问句一律不触发（那是在讨论，不是在下单）", () => {
  for (const text of [
    "任务池怎么用？",
    "能不能建个任务到1.3.6任务集",
    "这个任务集是不是满了",
    "有没有办法把任务推进到 1.3.6",
  ]) {
    assert.equal(parsePoolIntent(text), undefined, `不该触发：${text}`);
  }
});

test("没有动作词或没有结构词都不触发", () => {
  assert.equal(parsePoolIntent("任务池里现在有多少任务"), undefined);
  assert.equal(parsePoolIntent("建个任务"), undefined, "没提池/任务集/版本，交给 LLM 补问");
  assert.equal(parsePoolIntent(""), undefined);
});

test("只说临时池时不推断版本，池按显式值走", () => {
  const intent = parsePoolIntent("新建任务到临时池：修复登录偶现白屏");
  assert.ok(intent);
  assert.equal(intent.pool, "临时池");
  assert.equal(intent.version, undefined);
  assert.equal(intent.wantGroup, false);
});

test("卡片表单解析：空描述拒绝，占位值当未选，包在 form 里也能读", () => {
  assert.equal(readPoolIntentForm(undefined), undefined);
  assert.equal(readPoolIntentForm({ nl_desc: "   " }), undefined);

  const intent = readPoolIntentForm({
    form: { nl_desc: "修复礼物缩放", nl_pool: "版本池", nl_collection: "__none__", nl_version: "__skip__", nl_group: "yes" },
  });
  assert.ok(intent);
  assert.equal(intent.desc, "修复礼物缩放");
  assert.equal(intent.pool, "版本池");
  assert.equal(intent.collection, undefined);
  assert.equal(intent.version, undefined);
  assert.equal(intent.wantGroup, true);
});

test("卡片结构：交互组件都带 name，输入框不超飞书 1000 上限，默认值必须在选项里", () => {
  const card = buildPoolIntentCard(
    { desc: "修复礼物缩放", pool: "版本池", collection: "1.3.6", version: "1.3.6", wantGroup: true, source: "原话" },
    CARD_CTX,
  );
  const missing: string[] = [];
  const badInitial: string[] = [];
  walk(card, (node) => {
    if (node.tag === "input" || node.tag === "button" || node.tag === "select_static") {
      if (typeof node.name !== "string" || !node.name) missing.push(String(node.tag));
    }
    if (node.tag === "input" && typeof node.max_length === "number" && node.max_length > 1000) {
      missing.push(`max_length=${node.max_length}`);
    }
    if (node.tag === "select_static" && typeof node.initial_option === "string") {
      const values = (node.options as Array<{ value: string }> | undefined)?.map((o) => o.value) ?? [];
      if (!values.includes(node.initial_option)) badInitial.push(`${String(node.name)}=${node.initial_option}`);
    }
  });
  assert.deepEqual(missing, [], "缺 name / 超上限会被飞书整卡拒绝");
  assert.deepEqual(badInitial, [], "initial_option 不在 options 里会被飞书拒绝");
});

test("卡片按钮回调值带工作区根与会话类型（群里点卡不该拉全公司）", () => {
  const card = buildPoolIntentCard(
    { desc: "x", pool: "临时池", wantGroup: false, source: "" },
    { ...CARD_CTX, sessionKind: "group" },
  );
  const values: Card[] = [];
  walk(card, (node) => {
    if (node.tag === "button" && node.value && typeof node.value === "object") values.push(node.value as Card);
  });
  assert.equal(values.length, 1);
  assert.equal(values[0].op, "nl-new");
  assert.equal(values[0].session, "group");
  assert.equal(values[0].cwd, "/tmp/workspace");
});

/**
 * 版本字段两件套（2026-12-04 黄智样反馈「推进到版本有两个下拉，正常应一个是 input 填新版本」）：
 * 下拉只放已登记版本，新版本号走输入框；识别出的版本若与已有版本归一相等（1.3.6 vs v1.3.6）要预选登记名，
 * 不能当「新版本」再登记一条。
 */
function findField(card: Card, name: string): Card | undefined {
  let hit: Card | undefined;
  walk(card, (node) => {
    if (!hit && (node.tag === "input" || node.tag === "select_static") && node.name === name) hit = node;
  });
  return hit;
}

function optionValues(field: Card): string[] {
  return ((field.options as Array<{ value: string }> | undefined) ?? []).map((item) => item.value);
}

function optionLabels(field: Card): string[] {
  return ((field.options as Array<{ text?: { content?: string } }> | undefined) ?? []).map(
    (item) => item.text?.content ?? "",
  );
}

test("卡片只填任务集与拉群：池与版本控件已退役", () => {
  const card = buildPoolIntentCard(
    { desc: "x", pool: "版本池", collection: "1.3.6", wantGroup: true, source: "" },
    CARD_CTX,
  );
  assert.ok(findField(card, "nl_collection"), "任务集下拉必须在");
  assert.ok(findField(card, "nl_group"), "拉群选择必须在");
  assert.equal(findField(card, "nl_version"), undefined, "版本下拉已退役");
  assert.equal(findField(card, "nl_version_input"), undefined, "版本号输入框已退役");
  assert.equal(findField(card, "nl_pool"), undefined, "池下拉已退役");
});

test("任务集选项带后缀：版本号形态的集名要写明是任务集", () => {
  const card = buildPoolIntentCard(
    { desc: "x", pool: "版本池", collection: "v1.3.5", wantGroup: false, source: "" },
    CARD_CTX,
  );
  const select = findField(card, "nl_collection")!;
  const labels = optionLabels(select);
  assert.ok(labels.includes("v1.3.5（任务集）"), `实际选项：${labels.join(" | ")}`);
});

test("入口 D：群内「记一个需求」不带任务集也触发登记卡", () => {
  const intent = parsePoolIntent("记一个需求：水果机换天丢局还没修");
  assert.ok(intent, "记录类口令必须弹卡");
  assert.equal(intent.collection, undefined, "没写任务集就是空，交给卡片下拉补");
  assert.equal(intent.wantGroup, false);

  const other = parsePoolIntent("这个需求登记一下：后台任务列表缺少排序");
  assert.ok(other, "「需求 … 登记一下」也要命中");

  // 只是聊到「需求」两个字不算下单
  assert.equal(parsePoolIntent("这个需求是运营提的"), undefined);
  assert.equal(parsePoolIntent("需求文档在哪"), undefined);
});
