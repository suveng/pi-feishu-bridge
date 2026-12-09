import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isAutoCreatedRequirementChat, resetRequirementChatCache } from "../src/feishu/requirement-chat.ts";

/**
 * 入口 D 的群判定（2026-12-09）：
 * 自动创建的需求群里任务已有归属，不能再弹「要不要加入任务集」；
 * 判据只认 manifest 的 group_chat_id（群名可改、可重名，chat_id 稳定）。
 */

const STAGES = ["规划中", "分析中", "开发中", "测试中", "待发布", "已发生产"];

function makePool(): string {
  const root = mkdtempSync(join(tmpdir(), "req-chat-"));
  for (const stage of STAGES) mkdirSync(join(root, stage), { recursive: true });
  return root;
}

function addTask(root: string, stage: string, id: string, extra: Record<string, unknown> = {}): string {
  const dir = join(root, stage, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ id, name: id, stage, ...extra }), "utf8");
  return dir;
}

test("TC-POOL-160 自动创建的需求群按 manifest 的 group_chat_id 命中", () => {
  resetRequirementChatCache();
  const root = makePool();
  addTask(root, "开发中", "R-20261209-甲", { group_chat_id: "oc_auto_1" });
  assert.equal(isAutoCreatedRequirementChat(root, "oc_auto_1"), true);
});

test("TC-POOL-161 其它群、空 chatId、缺少 group_chat_id 都不算自动群", () => {
  resetRequirementChatCache();
  const root = makePool();
  addTask(root, "分析中", "R-20261209-乙", {});
  assert.equal(isAutoCreatedRequirementChat(root, "oc_other"), false);
  assert.equal(isAutoCreatedRequirementChat(root, "oc_auto_1"), false);
  assert.equal(isAutoCreatedRequirementChat(root, ""), false);
  assert.equal(isAutoCreatedRequirementChat("", "oc_auto_1"), false);
});

test("TC-POOL-162 五分钟缓存内不再扫盘，清缓存后能看到新群", () => {
  resetRequirementChatCache();
  const root = makePool();
  assert.equal(isAutoCreatedRequirementChat(root, "oc_auto_2"), false, "第一次：还没有这个群");
  addTask(root, "测试中", "R-20261209-丙", { group_chat_id: "oc_auto_2" });
  assert.equal(isAutoCreatedRequirementChat(root, "oc_auto_2"), false, "缓存期内仍按旧结果，最多多弹一次卡");
  resetRequirementChatCache();
  assert.equal(isAutoCreatedRequirementChat(root, "oc_auto_2"), true, "清缓存后重新读盘能命中");
});
