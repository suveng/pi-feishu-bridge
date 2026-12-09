/**
 * 版本 → 任务集的一次性迁移用例（2026-12-09 口径）。
 * 覆盖：版本登记表转集、已关闭版本冻结、manifest.version 迁到 collection、幂等、预置临时集。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TEMPORARY_COLLECTION_NAME,
  findCollection,
  readCollections,
} from "../src/feishu/collections.ts";
import { migrateCollections } from "../src/feishu/collection-migrate.ts";

const roots: string[] = [];

/** 建一个需求池根目录，并预建各阶段目录 */
function makePool(): string {
  const base = mkdtempSync(join(tmpdir(), "pi-migrate-"));
  roots.push(base);
  const root = join(base, "需求池");
  for (const stage of ["规划中", "分析中", "开发中", "测试中", "待发布", "已发生产"]) {
    mkdirSync(join(root, stage), { recursive: true });
  }
  return root;
}

function writeManifest(root: string, stage: string, id: string, extra: Record<string, unknown>): void {
  const dir = join(root, stage, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "manifest.json"),
    `${JSON.stringify({ id, name: id, stage, created_at: "2026-11-01T00:00:00.000Z", ...extra }, null, 2)}\n`,
  );
}

function readManifest(root: string, stage: string, id: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(root, stage, id, "manifest.json"), "utf8")) as Record<string, unknown>;
}

test.after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

const NOW = new Date("2026-12-09T02:00:00.000Z");

test("TC-POOL-120 版本登记表迁移成任务集：进行中→活跃，已关闭→已关闭并带关闭原因", () => {
  const root = makePool();
  writeFileSync(
    join(root, "版本.json"),
    `${JSON.stringify(
      [
        { name: "v1.3.6", state: "进行中", created_at: "2026-11-01T00:00:00.000Z" },
        {
          name: "v1.3.5",
          state: "已关闭",
          created_at: "2026-10-01T00:00:00.000Z",
          closed_at: "2026-10-20T00:00:00.000Z",
          closed_by: "ou_1",
          closed_by_name: "黄智样",
          closed_reason: "v1.3.5 发版完成",
        },
      ],
      null,
      2,
    )}\n`,
  );

  const result = migrateCollections(root, NOW);
  assert.equal(result.ok, true);
  assert.ok(result.createdCollections.includes("v1.3.6"));
  assert.ok(result.closedCollections.includes("v1.3.5"));

  const active = findCollection(root, "v1.3.6");
  assert.equal(active?.state, "活跃");
  const closed = findCollection(root, "v1.3.5");
  assert.equal(closed?.state, "已关闭");
  assert.equal(closed?.closed_reason, "v1.3.5 发版完成");
  assert.equal(closed?.closed_by_name, "黄智样");
});

test("TC-POOL-121 manifest.version 迁到 collection，version 字段清空", () => {
  const root = makePool();
  writeManifest(root, "开发中", "R-1", { version: "v1.3.6", collection: "" });
  writeManifest(root, "规划中", "R-2", { version: "1.3.6" });

  const result = migrateCollections(root, NOW);
  assert.equal(result.ok, true);
  assert.deepEqual(result.movedTasks.sort(), ["R-1", "R-2"]);

  const first = readManifest(root, "开发中", "R-1");
  assert.equal(first.collection, "v1.3.6");
  assert.equal(first.version, "");
  const second = readManifest(root, "规划中", "R-2");
  assert.equal(second.collection, "1.3.6");
  assert.equal(second.version, "");
});

test("TC-POOL-122 迁移幂等：第二次执行不重复建集、不重复搬字段", () => {
  const root = makePool();
  writeManifest(root, "分析中", "R-3", { version: "v1.3.6" });

  const first = migrateCollections(root, NOW);
  assert.ok(first.movedTasks.includes("R-3"));

  const second = migrateCollections(root, NOW);
  assert.equal(second.ok, true);
  assert.deepEqual(second.movedTasks, []);
  assert.deepEqual(second.createdCollections, []);
  assert.deepEqual(second.closedCollections, []);
});

test("TC-POOL-123 预置临时任务集只建一次，旧记录缺 state 按活跃", () => {
  const root = makePool();
  writeFileSync(
    join(root, "任务集.json"),
    `${JSON.stringify([{ name: "线上问题", created_at: "2026-11-01T00:00:00.000Z" }], null, 2)}\n`,
  );

  const legacy = findCollection(root, "线上问题");
  assert.equal(legacy?.state, "活跃");

  migrateCollections(root, NOW);
  assert.ok(readCollections(root).some((c) => c.name === TEMPORARY_COLLECTION_NAME));

  const again = migrateCollections(root, NOW);
  assert.ok(!again.createdCollections.includes(TEMPORARY_COLLECTION_NAME));
});
