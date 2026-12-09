/**
 * 一次性迁移：版本 → 任务集（2026-12-09 口径，设计见 docs/任务池与任务集统一-设计.md §9）。
 *
 * 三件事，全部幂等，可重复执行：
 * 1. `版本.json` 里每个版本 → 同名任务集（状态与关闭信息照搬，已关闭的一并冻结）；
 * 2. 全部阶段目录的 `manifest.version` → `manifest.collection`，随后清空 `version`；
 * 3. 补建预置「临时任务集」（清单里没有才建）。
 *
 * 为什么单独成文件：迁移只在升级后跑一次，混进归集执行层会让日常链路的单测也得造旧数据。
 */
import {
  closeCollection,
  ensureCollection,
  ensureDefaultCollection,
  readCollections,
} from "./collections.ts";
import { safeWrite } from "./collection-manifest.ts";
import { debugLog } from "./debug.ts";
import { readReleaseTasks } from "./release-tasks.ts";
import { readVersions } from "./versions.ts";

export type MigrateResult = {
  ok: boolean;
  /** 本次新建的任务集 */
  createdCollections: string[];
  /** 本次一并冻结的（历史已关闭版本） */
  closedCollections: string[];
  /** 本次把 version 迁成 collection 的任务 */
  movedTasks: string[];
  /** 迁移时写盘失败的任务（保持原样，下次重跑还能补） */
  failedTasks: Array<{ id: string; error: string }>;
  error?: string;
};

export function migrateCollections(root: string, now: Date = new Date()): MigrateResult {
  const createdCollections: string[] = [];
  const closedCollections: string[] = [];
  const movedTasks: string[] = [];
  const failedTasks: Array<{ id: string; error: string }> = [];

  // 1) 版本 → 任务集。先建集再关：closeCollection 只认清单里已有的集。
  for (const version of readVersions(root)) {
    const ensured = ensureCollection(root, version.name, now);
    if (!ensured.ok) {
      return { ok: false, createdCollections, closedCollections, movedTasks, failedTasks, error: ensured.error };
    }
    if (ensured.created) createdCollections.push(version.name);
    if (version.state === "已关闭") {
      const closedAt = version.closed_at ? new Date(version.closed_at) : now;
      const closed = closeCollection(root, version.name, Number.isNaN(closedAt.getTime()) ? now : closedAt, {
        closedBy: version.closed_by,
        closedByName: version.closed_by_name,
        closedReason: version.closed_reason || `历史版本 ${version.name} 迁移关闭`,
      });
      if (closed.ok && !closed.already) closedCollections.push(version.name);
    }
  }

  // 2) manifest.version → manifest.collection
  for (const task of readReleaseTasks(root)) {
    const version = task.version.trim();
    if (!version) continue;
    // 目标集必须存在：历史版本可能没登记在 版本.json 里（手工推进过）
    const ensured = ensureCollection(root, version, now);
    if (ensured.ok && ensured.created) createdCollections.push(version);
    const error = safeWrite(task.dir, { collection: version, version: "" }, now);
    if (error) failedTasks.push({ id: task.id, error });
    else movedTasks.push(task.id);
  }

  // 3) 预置临时任务集
  const before = new Set(readCollections(root).map((c) => c.name));
  const ensuredTemporary = ensureDefaultCollection(root, now);
  if (!ensuredTemporary.ok) {
    return {
      ok: false,
      createdCollections,
      closedCollections,
      movedTasks,
      failedTasks,
      error: `预置临时任务集失败：${ensuredTemporary.error ?? "未知原因"}`,
    };
  }
  if (!before.has("临时任务集")) createdCollections.push("临时任务集");

  debugLog("feishu.collection.migrated", {
    created: createdCollections.length,
    closed: closedCollections.length,
    moved: movedTasks.length,
    failed: failedTasks.length,
  });
  return { ok: failedTasks.length === 0, createdCollections, closedCollections, movedTasks, failedTasks };
}
