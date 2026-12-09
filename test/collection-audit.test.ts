/**
 * 任务集 7 条命令的审计修复用例（2026-12-01），2026-12-03 按「任务集不属于池」口径更新。
 * 覆盖：集名带空格、未登记集可改名/删除、任务换池不动集归属、
 * 集下任务整体换池、未归集合计、旧清单 pool 字段的存量兼容。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  moveCollectionToPool,
  moveTaskToPool,
  parsePoolCommand,
  readPoolTasks,
  renameCollection,
  deleteCollection,
  runPoolCommand,
} from "../src/feishu/requirement-pool.ts";
import {
  collectionsFile,
  ensureCollection,
  formatCollectionList,
  readCollections,
  writeCollectionsSafe,
} from "../src/feishu/collections.ts";

const roots: string[] = [];
function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "pi-collections-"));
  roots.push(root);
  return root;
}
function poolOf(root: string): string {
  return join(root, "知识库", "需求池");
}
function writeTask(
  root: string,
  stage: string,
  id: string,
  extra: Record<string, unknown> = {},
): string {
  const dir = join(root, "知识库", "需求池", stage, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "manifest.json"),
    `${JSON.stringify({ id, name: `任务${id}`, stage, pool: "临时池", collection: "", created_at: "2026-12-01T00:00:00.000Z", ...extra }, null, 2)}\n`,
    "utf8",
  );
  return dir;
}
function readManifestOf(dir: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Record<string, unknown>;
}
test.after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

test("TC-POOL-85 /collection-new 集名可以带空格，且整段都是集名（任务集不属于池）", () => {
  assert.deepEqual(parsePoolCommand("/collection-new 线上 问题"), { kind: "collection-new", name: "线上 问题" });
  // 集名不再解析尾部池名：写「版本池」就是名字的一部分（2026-12-03 去池化）
  assert.deepEqual(parsePoolCommand("/collection-new 线上 问题 版本池"), {
    kind: "collection-new",
    name: "线上 问题 版本池",
  });
  assert.deepEqual(parsePoolCommand("/collection-new 版本池"), { kind: "collection-new", name: "版本池" });
});

test("TC-POOL-86 /collection-rename 用 | 分隔两侧都能带空格，不写 | 仍兼容旧口径", () => {
  assert.deepEqual(parsePoolCommand("/collection-rename 线上问题 | 线上 问题"), {
    kind: "collection-rename",
    from: "线上问题",
    to: "线上 问题",
  });
  assert.deepEqual(parsePoolCommand("/collection-rename A B"), {
    kind: "collection-rename",
    from: "A",
    to: "B",
  });
});

test("TC-POOL-87 未登记的集也能改名，并顺手登记进清单", () => {
  const root = makeRoot();
  const pool = poolOf(root);
  writeTask(root, "规划中", "R-a", { collection: "旧集" });
  const renamed = renameCollection(pool, "旧集", "新集", new Date("2026-12-01T10:00:00.000Z"));
  assert.equal(renamed.ok, true);
  assert.equal(renamed.moved, 1);
  const names = readCollections(pool).map((c) => c.name);
  assert.deepEqual(names, ["新集"]);
  assert.equal(readPoolTasks(pool)[0].collection, "新集");
});

test("TC-POOL-88 未登记的集也能删除（--force 退回未归集），找不到时文案说清", () => {
  const root = makeRoot();
  const pool = poolOf(root);
  const dir = writeTask(root, "规划中", "R-b", { collection: "幽灵集" });
  const blocked = deleteCollection(pool, "幽灵集", false, new Date());
  assert.equal(blocked.ok, false);
  assert.match(blocked.error ?? "", /还有 1 个任务/);
  const forced = deleteCollection(pool, "幽灵集", true, new Date());
  assert.equal(forced.ok, true);
  assert.equal(forced.released, 1);
  assert.equal(readManifestOf(dir).collection, "");
  assert.equal(deleteCollection(pool, "不存在", false, new Date()).ok, false);
});

test("TC-POOL-89 已推进的任务也能换池（原来只认规划中）", () => {
  const root = makeRoot();
  const pool = poolOf(root);
  const dir = writeTask(root, "分析中", "R-c", { pool: "临时池" });
  const moved = moveTaskToPool(pool, "R-c", "版本池");
  assert.equal(moved.ok, true);
  assert.equal(readManifestOf(dir).pool, "版本池");
  assert.equal(moveTaskToPool(pool, "R-不存在", "版本池").ok, false);
});

test("TC-POOL-90 任务换池不动任务集归属（同一个集可同时装两个池的任务）", () => {
  const root = makeRoot();
  const pool = poolOf(root);
  writeCollectionsSafe(pool, [{ name: "混合集", created_at: "2026-12-01T00:00:00.000Z" }]);
  const a = writeTask(root, "规划中", "R-d", { collection: "混合集", pool: "临时池" });
  const b = writeTask(root, "规划中", "R-e", { collection: "混合集", pool: "临时池" });

  const moved = moveTaskToPool(pool, "R-d", "版本池");
  assert.equal(moved.ok, true);
  // 集不属于池，所以换池没有任何「集连带换池 / 退出集」的说明
  assert.equal(moved.note, "");
  assert.equal(readManifestOf(a).collection, "混合集");
  assert.equal(readManifestOf(a).pool, "版本池");
  // 兄弟任务不受影响，仍在原池原集
  assert.equal(readManifestOf(b).collection, "混合集");
  assert.equal(readManifestOf(b).pool, "临时池");
  assert.ok(readCollections(pool).some((c) => c.name === "混合集"));
});

test("TC-POOL-91 同池移动不谎报变更；跨池时已推进任务的池也一起改", () => {
  const root = makeRoot();
  const pool = poolOf(root);
  writeCollectionsSafe(pool, [{ name: "集X", created_at: "2026-12-01T00:00:00.000Z" }]);
  const planned = writeTask(root, "规划中", "R-g", { collection: "集X" });
  const promoted = writeTask(root, "测试中", "R-h", { collection: "集X" });
  const before = readManifestOf(planned).updated_at;

  const same = moveCollectionToPool(pool, "集X", "临时池", new Date("2026-12-01T11:00:00.000Z"));
  assert.equal(same.ok, true);
  assert.equal(same.already, true);
  assert.equal(same.moved, 0);
  assert.equal(readManifestOf(planned).updated_at, before, "同池不该写盘");

  const cross = moveCollectionToPool(pool, "集X", "版本池", new Date("2026-12-01T11:00:00.000Z"));
  assert.equal(cross.ok, true);
  assert.equal(cross.moved, 2, "规划中 + 已推进各一条");
  assert.equal(readManifestOf(planned).pool, "版本池");
  assert.equal(readManifestOf(promoted).pool, "版本池");
});

test("TC-POOL-92 /collection-list 平铺显示：集不按池分组，未归集合计一条", () => {
  const root = makeRoot();
  const pool = poolOf(root);
  writeCollectionsSafe(pool, [{ name: "集Y", created_at: "2026-12-01T00:00:00.000Z" }]);
  writeTask(root, "规划中", "R-i", { collection: "集Y", pool: "临时池" });
  writeTask(root, "规划中", "R-j", { collection: "", pool: "临时池" });
  writeTask(root, "规划中", "R-k", { collection: "", pool: "版本池" });
  const text = formatCollectionList(pool, readPoolTasks(pool));
  // 集不属于池：清单里没有池分组头
  assert.doesNotMatch(text, /【临时池】/);
  assert.doesNotMatch(text, /【版本池】/);
  assert.match(text, /集Y（1 个任务）/);
  // 两个池各 1 条未归集 → 合计 2 条，只出现一行
  assert.match(text, /未归集：2 个任务/);
  assert.equal(text.split("未归集：").length - 1, 1);
});

test("TC-POOL-96 存量兼容：旧任务集清单里的 pool 字段读取时被丢弃，下一次写入不再带池", () => {
  const root = makeRoot();
  const pool = poolOf(root);
  mkdirSync(pool, { recursive: true });
  writeFileSync(
    collectionsFile(pool),
    `${JSON.stringify([{ name: "旧集", pool: "版本池", created_at: "2026-12-01T00:00:00.000Z" }], null, 2)}\n`,
    "utf8",
  );
  const read = readCollections(pool);
  // pool 字段读出来即丢；缺 state 的老记录按「活跃」重建
  assert.deepEqual(read, [{ name: "旧集", created_at: "2026-12-01T00:00:00.000Z", state: "活跃" }]);
  // 再建一个集触发写入：落盘的两个集都不带 pool
  ensureCollection(pool, "新集", new Date("2026-12-03T00:00:00.000Z"));
  const onDisk = JSON.parse(readFileSync(collectionsFile(pool), "utf8")) as Array<Record<string, unknown>>;
  assert.equal(onDisk.length, 2);
  assert.ok(onDisk.every((item) => !("pool" in item)));
});

test("TC-POOL-93 文本命令串起来：/pool-move 回带任务集说明，/collection-move 同池说清", () => {
  const root = makeRoot();
  const pool = poolOf(root);
  writeTask(root, "规划中", "R-l", { collection: "" });
  const cwd = root;
  const moved = runPoolCommand(cwd, { kind: "move", id: "R-l", pool: "版本池" });
  assert.match(moved, /已把 R-l 移到版本池/);
  writeCollectionsSafe(pool, [{ name: "集Z", created_at: "2026-12-01T00:00:00.000Z" }]);
  const same = runPoolCommand(cwd, { kind: "collection-move", collection: "集Z", pool: "版本池" });
  assert.match(same, /下的任务本来就在版本池/);
});
