/**
 * 任务集用例（2026-12-03 口径：任务集是独立分组，不属于任何池）。
 * 覆盖：命令解析、建集、任务归集（可跨池）、集下任务整体换池、清单文案。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createPlannedTask,
  moveCollectionToPool,
  moveTaskToCollection,
  parsePoolCommand,
  readPoolTasks,
  formatPoolList,
  runPoolCommand,
} from "../src/feishu/requirement-pool.ts";
import {
  ensureCollection,
  findCollection,
  formatCollectionList,
  readCollections,
} from "../src/feishu/collections.ts";
import { parseBotCommand } from "../src/feishu/messages.ts";

const roots: string[] = [];

/** 建一个临时需求池根目录，并预建各阶段目录 */
function makePool(): string {
  const base = mkdtempSync(join(tmpdir(), "pi-collection-"));
  roots.push(base);
  const root = join(base, "需求池");
  for (const stage of ["规划中", "分析中", "开发中", "测试中", "待发布"]) {
    mkdirSync(join(root, stage), { recursive: true });
  }
  return root;
}

test.after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

const NOW = new Date("2026-12-01T02:00:00.000Z");

test("TC-POOL-19 命令解析：建集/列集/任务归集/集换池（任务集不属于池）", () => {
  // 任务集与池解耦（2026-12-03）：集名不再解析尾部池名，整段都是集名
  assert.deepEqual(parsePoolCommand("/collection-new 1.4.0"), { kind: "collection-new", name: "1.4.0" });
  assert.deepEqual(parsePoolCommand("/collection-new 线上问题"), { kind: "collection-new", name: "线上问题" });
  // 名字真叫「版本池」也照原样建，不再被当成字段剥掉
  assert.deepEqual(parsePoolCommand("/collection-new 1.4.0 版本池"), {
    kind: "collection-new",
    name: "1.4.0 版本池",
  });
  assert.deepEqual(parsePoolCommand("/collection-list"), { kind: "collection-list" });
  // 任务集名字可以带空格
  assert.deepEqual(parsePoolCommand("/task-move R-20261201-某任务 1.4.0 灰度"), {
    kind: "task-move",
    id: "R-20261201-某任务",
    collection: "1.4.0 灰度",
  });
  assert.deepEqual(parsePoolCommand("/collection-move 1.4.0 灰度 版本池"), {
    kind: "collection-move",
    collection: "1.4.0 灰度",
    pool: "版本池",
  });
  // 缺参数、无前导斜杠都不认
  assert.equal(parsePoolCommand("/collection-move X 不存在池"), undefined);
  assert.equal(parsePoolCommand("/task-move R-1"), undefined);
  assert.equal(parsePoolCommand("/collection-move 1.4.0"), undefined);
  assert.equal(parsePoolCommand("collection-new X"), undefined);
  // 经 parseBotCommand 也能分发到任务池
  const routed = parseBotCommand("/collection-new 1.4.0");
  assert.equal(routed?.name, "requirement-pool");
});

test("TC-POOL-20 建任务集：重复建不报错，集记录上不再有池归属", () => {
  const root = makePool();
  const first = ensureCollection(root, "1.4.0", NOW);
  assert.deepEqual(first, { ok: true, created: true });
  const again = ensureCollection(root, "1.4.0", NOW);
  assert.deepEqual(again, { ok: true, created: false });
  assert.equal(readCollections(root).length, 1);
  const record = findCollection(root, "1.4.0");
  assert.ok(record);
  // 集只记名字、创建时间与状态：老数据里的 pool 字段读出来会被丢掉；新建的集一律「活跃」
  assert.deepEqual(Object.keys(record).sort(), ["created_at", "name", "state"]);
  assert.equal(record.state, "活跃");
  // 空名字与超长名字直接拒
  assert.equal(ensureCollection(root, "   ", NOW).ok, false);
  assert.equal(ensureCollection(root, "长".repeat(31), NOW).ok, false);
});

test("TC-POOL-21 任务归集：集不存在自动建，同一个集可装两个池的任务", () => {
  const root = makePool();
  const a = createPlannedTask(root, { desc: "登录页优化", pool: "版本池", now: NOW });
  assert.ok(a.id && a.dir);

  const moved = moveTaskToCollection(root, a.id!, "1.4.0 灰度", NOW);
  assert.equal(moved.ok, true);
  assert.equal(moved.createdCollection, true);
  const manifest = JSON.parse(readFileSync(join(a.dir!, "manifest.json"), "utf8"));
  assert.equal(manifest.collection, "1.4.0 灰度");
  // 归集不改编任务自己的池
  assert.equal(manifest.pool, "版本池");

  // 同一个集再装一个临时池的任务：集可跨池，这是本次改造的核心语义
  const b = createPlannedTask(root, { desc: "支付回调", pool: "临时池", now: NOW });
  const moved2 = moveTaskToCollection(root, b.id!, "1.4.0 灰度", NOW);
  assert.equal(moved2.ok, true);
  assert.equal(moved2.createdCollection, false);
  const grouped = readPoolTasks(root).filter((t) => t.collection === "1.4.0 灰度");
  assert.equal(grouped.length, 2);
  assert.equal(grouped.filter((t) => t.pool === "版本池").length, 1);
  assert.equal(grouped.filter((t) => t.pool === "临时池").length, 1);

  // 任务不在池里（ID 不存在）
  const missing = moveTaskToCollection(root, "R-不存在", "1.4.0 灰度", NOW);
  assert.equal(missing.ok, false);
});

test("TC-POOL-22 任务集换池：集下任务整体换池，集本身不属于池", () => {
  const root = makePool();
  const a = createPlannedTask(root, { desc: "任务A", pool: "临时池", now: NOW });
  const b = createPlannedTask(root, { desc: "任务B", pool: "临时池", now: NOW });
  moveTaskToCollection(root, a.id!, "线上问题", NOW);
  moveTaskToCollection(root, b.id!, "线上问题", NOW);

  const moved = moveCollectionToPool(root, "线上问题", "版本池", NOW);
  assert.equal(moved.ok, true);
  assert.equal(moved.moved, 2);
  const tasks = readPoolTasks(root);
  assert.equal(tasks.filter((t) => t.pool === "版本池").length, 2);
  // 集记录没被删除，也没长出 pool 字段
  assert.ok(findCollection(root, "线上问题"));
  // 再换一次：本来就在版本池，返回 already 而不是 moved 0
  const again = moveCollectionToPool(root, "线上问题", "版本池", NOW);
  assert.deepEqual(again, { ok: true, moved: 0, already: true });
  // 集不存在
  assert.equal(moveCollectionToPool(root, "不存在的集", "版本池", NOW).ok, false);
});

test("TC-POOL-23 清单文案：集平铺不按池分组，未归集单列", () => {
  const root = makePool();
  const loose = createPlannedTask(root, { desc: "没归集的", pool: "临时池", now: NOW });
  const grouped = createPlannedTask(root, { desc: "归集的", pool: "临时池", now: NOW });
  moveTaskToCollection(root, grouped.id!, "线上问题", NOW);

  const listText = formatPoolList("临时池", readPoolTasks(root, "临时池"));
  assert.ok(listText.includes("线上问题"), "应显示任务集名");
  assert.ok(listText.includes("未归集"), "未归集任务要有标记");
  assert.ok(listText.includes(loose.id!));

  const collectionText = formatCollectionList(root, readPoolTasks(root));
  // 集不属于池，清单里不再有「【临时池】」这类分组头
  assert.ok(!collectionText.includes("【临时池】"), collectionText);
  assert.ok(collectionText.includes("线上问题（1 个任务）"), collectionText);
  assert.ok(collectionText.includes("未归集：1 个任务"), collectionText);
});

test("TC-POOL-24 runPoolCommand 串起来：建集 → 归集 → 集下任务换池 → 列集", () => {
  const base = mkdtempSync(join(tmpdir(), "pi-collection-cwd-"));
  roots.push(base);
  const root = join(base, "知识库", "需求池");
  for (const stage of ["规划中", "分析中", "开发中", "测试中", "待发布"]) {
    mkdirSync(join(root, stage), { recursive: true });
  }
  const created = runPoolCommand(base, { kind: "new", pool: "临时池", desc: "串起来验证" });
  assert.ok(created.includes("已加入临时池"), created);
  const id = /R-\d{8}-[\s\S]*/.exec(created)?.[0].trim();
  assert.ok(id, "要从回复里拿到需求ID");

  assert.ok(
    runPoolCommand(base, { kind: "collection-new", name: "线上问题" }).includes("已新建任务集"),
  );
  assert.ok(
    runPoolCommand(base, { kind: "task-move", id: id!.split("\n")[0], collection: "线上问题" }).includes("已把"),
  );
  const moved = runPoolCommand(base, { kind: "collection-move", collection: "线上问题", pool: "版本池" });
  assert.ok(moved.includes("下的 1 个任务移到版本池"), moved);
  const listed = runPoolCommand(base, { kind: "collection-list" });
  assert.ok(listed.includes("线上问题"), listed);
});

/** 手工造一条已推进的任务目录（不需要跑完整推进流程） */
function addPromotedInline(root: string, id: string, stage: string, extra: Record<string, unknown> = {}): string {
  const dir = join(root, stage, id);
  mkdirSync(dir, { recursive: true });
  const manifest = {
    id,
    name: "已推进任务",
    stage,
    pool: "版本池",
    collection: "",
    version: "1.3.7",
    created_at: "2026-12-01T00:00:00.000Z",
    ...extra,
  };
  writeFileSync(join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return dir;
}

test("TC-POOL-160 已推进任务也能移任务集；测试中/待发布按同一道门禁拒绝", () => {
  const root = makePool();

  // 分析中：已推进但还没归集的任务，此前归集下拉里根本选不到，现在能直接入集
  const analysisDir = addPromotedInline(root, "R-20261206-分析中", "分析中");
  const joined = moveTaskToCollection(root, "R-20261206-分析中", "灰度集", NOW);
  assert.equal(joined.ok, true, joined.error);
  assert.equal(joined.createdCollection, true, "集不存在时要顺带建出来");
  const manifest = JSON.parse(readFileSync(join(analysisDir, "manifest.json"), "utf8"));
  assert.equal(manifest.collection, "灰度集");
  assert.equal(manifest.stage, "分析中", "改集不许动阶段");

  // 开发中：同样放行
  addPromotedInline(root, "R-20261206-开发中", "开发中");
  assert.equal(moveTaskToCollection(root, "R-20261206-开发中", "灰度集", NOW).ok, true);

  // 测试中/待发布：改集会让版本台账漏项，直接拒绝并给出退路
  for (const stage of ["测试中", "待发布"]) {
    addPromotedInline(root, `R-20261206-${stage}`, stage, { collection: "v1.3.7" });
    const rejected = moveTaskToCollection(root, `R-20261206-${stage}`, "灰度集", NOW);
    assert.equal(rejected.ok, false, `${stage} 不该允许改集`);
    assert.match(String(rejected.error), /撤销推进/, `要告诉用户怎么退：${rejected.error}`);
  }
});
