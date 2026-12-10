/**
 * 卡片 schema 冲突回归（2026-12-10 线上报错）：
 * 任务池面板卡是 CardKit schema 2.0，拿 `im.message.patch` 换整卡会被飞书拒
 * （400 / code 230099 / ErrCode 200830「schemaV2 card can not change schemaV1」），
 * 用户点面板上的「任务集清单与发版审查」就整次回调失败（debug.pi.log 11:32:20 有记录）。
 *
 * 判据：面板里点出来的动作，要么回卡片（回调响应原地刷新 2.0 卡），要么新发一条消息，
 * 绝不能对面板卡调 patch。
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
  // 版本清单卡读的是 版本.json（release-cards.ts buildVersionRows → readVersions）
  writeFileSync(
    join(root, "版本.json"),
    JSON.stringify([{ name: "1.0", state: "进行中", created_at: "2026-12-01T00:00:00.000Z" }]),
    "utf8",
  );
  // 任务归属走 任务集.json
  writeFileSync(
    join(root, "任务集.json"),
    JSON.stringify([{ name: "1.0", created_at: "2026-12-01T00:00:00.000Z", state: "活跃" }]),
    "utf8",
  );
  return { cwd: base };
}

/** 假 transport：只记录动作用了哪条通道，区分「发新卡」「patch 旧卡」「回卡片」 */
function fakeTransport() {
  const calls: string[] = [];
  const cards: object[] = [];
  const transport = {
    async createCard(_chatId: string, card: object) {
      calls.push("createCard");
      cards.push(card);
      return "om_new";
    },
    async updateCard() {
      calls.push("updateCard");
    },
    async sendText() {
      calls.push("sendText");
    },
    async refreshCard(_messageId: string, card: object, chatId?: string) {
      // 与 transport.ts 的真实实现同口径：有 chatId 就新发，没有才 patch
      if (chatId) {
        calls.push("createCard");
        cards.push(card);
        return;
      }
      calls.push("updateCard");
    },
  } as unknown as FeishuTransport;
  return { transport, calls, cards };
}

test("TC-POOL-187 点「任务集清单与发版审查」不在 2.0 面板卡上 patch：改为新发一张版本清单卡", async () => {
  const { cwd } = makeWorkspace();
  const { transport, calls, cards } = fakeTransport();
  const handler = createCardActionHandler({} as ConversationRuntime, () => transport, undefined, () => undefined);

  await handler({
    chatId: "oc_me",
    operatorOpenId: "ou_boss",
    messageId: "om_panel",
    value: { op: "versions", cwd },
  } as any);

  assert.deepEqual(calls, ["createCard"], "只允许发新卡：patch 面板卡会 200830");
  assert.match(JSON.stringify(cards[0]), /1\.0/, "新卡里要能看到任务集清单内容");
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
