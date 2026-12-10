/**
 * 卡片 schema 一致性与「原地刷新」回归（2026-12-10 两次线上报错）：
 * ① 任务池面板卡是 CardKit schema 2.0，把 1.0 内容 patch 上去会被飞书拒
 *    （400 / code 230099 / ErrCode 200830「schemaV2 card can not change schemaV1」），
 *    用户点「任务集清单与发版审查」整次回调失败；
 * ② 反过来，把 2.0 专有组件（form / multi_select_static）放进 1.0 卡结构，
 *    飞书不报错但客户端只显示「请升级至最新版本客户端」，用户以为点了没反应。
 *
 * 判据（黄智样 2026-12-10 定的交互）：点任何发布相关按钮，都要在**原来那条面板消息**里
 * 原地换内容，不另开一条新消息。而「原地换内容」的唯一可靠做法是**把新卡作为回调响应返回**：
 * 交互期间调 im.message.patch 会返回 code 0 但卡片不落地（2026-12-10 实测，用户看到「点了没反应」）。
 * 因此：三张发布卡必须是 schema 2.0，且 handler 直接 return 新卡、不调 updateCard。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCardActionHandler } from "../src/feishu/card-actions.ts";
import type { FeishuTransport } from "../src/feishu/transport.ts";
import type { ConversationRuntime } from "../src/feishu/runtime.ts";

const roots: string[] = [];

test.after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

/** 造一个带需求池的工作区（卡片 value.cwd 用这个） */
function makeWorkspace(): { cwd: string } {
  const base = mkdtempSync(join(tmpdir(), "pi-panel-refresh-"));
  roots.push(base);
  const root = join(base, "知识库", "需求池");
  // 版本行要扫各阶段目录，缺目录会算成 0 条（与 release-cards 测试同口径）
  for (const stage of ["规划中", "分析中", "开发中", "测试中", "待发布", "已发生产"]) {
    mkdirSync(join(root, stage), { recursive: true });
  }
  // 版本行与「完成版本」下拉都读 任务集.json（2026-12-10 起不再读已退役的 版本.json）
  writeFileSync(
    join(root, "任务集.json"),
    JSON.stringify([{ name: "1.0", created_at: "2026-12-01T00:00:00.000Z", state: "活跃" }]),
    "utf8",
  );
  return { cwd: base };
}

/** 假 transport：只记录动作用了哪条通道（patch 原消息 vs 新发一条） */
function fakeTransport() {
  const calls: string[] = [];
  const patched: object[] = [];
  const created: object[] = [];
  const transport = {
    async createCard(_chatId: string, card: object) {
      calls.push("createCard");
      created.push(card);
      return "om_new";
    },
    async updateCard(_messageId: string, card: object) {
      calls.push("updateCard");
      patched.push(card);
    },
    async sendText() {
      calls.push("sendText");
    },
  } as unknown as FeishuTransport;
  return { transport, calls, patched, created };
}

test("TC-POOL-187 点「任务集清单与发版审查」在原面板消息里原地换内容，且新内容是 schema 2.0", async () => {
  const { cwd } = makeWorkspace();
  const { transport, calls, created } = fakeTransport();
  const handler = createCardActionHandler({} as ConversationRuntime, () => transport, undefined, () => undefined);

  const result = await handler({
    chatId: "oc_me",
    operatorOpenId: "ou_boss",
    messageId: "om_panel",
    value: { op: "versions", cwd },
  } as any);

  assert.ok(result && typeof result === "object", "回调响应要把新卡直接带回去（原地刷新唯一可靠通道）");
  assert.deepEqual(calls, [], "交互期间 patch 会被飞书丢弃，一条都不许发");
  assert.equal(created.length, 0, "不许新发消息");
  const card = result as any;
  assert.equal(card.schema, "2.0", "1.0 内容 patch 到 2.0 面板卡会被飞书 200830 拒掉");
  assert.match(JSON.stringify(card), /1\.0/, "卡里要能看到任务集清单内容");
});

test("TC-POOL-188 面板切页只回卡片（回调响应原地刷新），不打任何 patch", async () => {
  const { cwd } = makeWorkspace();
  const { transport, calls } = fakeTransport();
  const handler = createCardActionHandler({} as ConversationRuntime, () => transport, undefined, () => undefined);

  const result = await handler({
    chatId: "oc_me",
    operatorOpenId: "ou_boss",
    messageId: "om_panel",
    value: { op: "collections", cwd },
  } as any);

  assert.ok(result && typeof result === "object", "面板动作要回卡片内容给飞书");
  assert.deepEqual(calls, [], "回卡片即原地刷新，不许再调 createCard / updateCard");
});

test("TC-POOL-191 点「发版审查」也在原消息里换成 2.0 勾选卡，不新开消息", async () => {
  const { cwd } = makeWorkspace();
  const { transport, calls, created } = fakeTransport();
  const handler = createCardActionHandler({} as ConversationRuntime, () => transport, undefined, () => undefined);

  const result = await handler({
    chatId: "oc_me",
    operatorOpenId: "ou_boss",
    messageId: "om_versions",
    value: { op: "review-start-card", version: "1.0", cwd },
  } as any);

  assert.ok(result && typeof result === "object", "勾选卡要作为回调响应返回，飞书会就地替换原卡");
  assert.deepEqual(calls, [], "回卡片即原地刷新，不许再调 createCard / updateCard");
  assert.equal(created.length, 0);
  const card = result as any;
  assert.equal(card.schema, "2.0", "含 form / multi_select_static 的卡必须是 2.0，否则客户端显示「请升级客户端」");
  assert.ok(
    JSON.stringify(card).includes("multi_select_static"),
    "勾选控件要在卡里",
  );
});
