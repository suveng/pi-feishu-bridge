/**
 * 任务池（临时池 / 版本池）纯逻辑用例。
 * 覆盖：命令解析、建任务、列池、换池、推进版本、版本清单。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createPlannedTask,
  formatPoolList,
  formatVersionList,
  listVersions,
  moveTaskToPool,
  parsePoolCommand,
  readPoolTasks,
  promoteToVersion,
  findNeedBrief,
  runPoolCommand,
  shortenName,
} from "../src/feishu/requirement-pool.ts";
import { parseBotCommand } from "../src/feishu/messages.ts";
import { readVersions } from "../src/feishu/versions.ts";

const roots: string[] = [];

/** 建一个临时需求池根目录（只含 知识库/需求池 两层） */
function makePool(): string {
  const base = mkdtempSync(join(tmpdir(), "pi-pool-"));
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

test("TC-POOL-01 命令解析：保留的命令 + 退役命令只回指引", () => {
  assert.deepEqual(parsePoolCommand("/pool-new 房间麦位掉线"), { kind: "new", pool: "临时池", desc: "房间麦位掉线" });
  assert.equal(parsePoolCommand("/pool-new"), undefined, "缺描述要判非法，交给上层提示用法");
  // 2026-12-09：池与版本并入任务集，这些命令一律退役，只回「现在该怎么做」的指引
  for (const name of ["pool-temp", "pool-version", "pool-push", "pool-move", "version-list", "version-new", "version-close"]) {
    assert.deepEqual(parsePoolCommand(`/${name}`), { kind: "retired", name }, `${name} 应该退役`);
    assert.deepEqual(parsePoolCommand(`/${name} 多余参数`), { kind: "retired", name }, `${name} 带参数也不执行`);
  }
  // 必须带前导斜杠：普通文本里的 pool-new 不能被当命令
  assert.equal(parsePoolCommand("pool-new 描述"), undefined);
  assert.equal(parsePoolCommand("《/pool-temp》"), undefined);
});

test("TC-POOL-02 经 parseBotCommand 分发，且不抢既有命令", () => {
  const cmd = parseBotCommand("/pool-temp");
  assert.equal((cmd as any)?.name, "requirement-pool");
  assert.deepEqual((cmd as any)?.command, { kind: "retired", name: "pool-temp" });
  assert.equal((parseBotCommand("/req-dev") as any)?.name, "requirement-list");
  assert.equal((parseBotCommand("/new") as any)?.name, "new");
});

test("TC-POOL-03 建任务：目录、manifest 字段与 01-需求.md", () => {
  const root = makePool();
  const now = new Date("2026-11-30T06:00:00.000Z");
  const created = createPlannedTask(root, { desc: "麦位静音后仍能听见声音！", pool: "临时池", requester: "黄智样", now });
  assert.equal(created.ok, true);
  if (!created.ok) return;
  assert.match(created.id, /^R-20261130-麦位静音后仍能听见声音$/);
  const manifest = JSON.parse(readFileSync(join(created.dir, "manifest.json"), "utf8"));
  assert.equal(manifest.stage, "规划中");
  assert.equal(manifest.pool, "临时池");
  assert.equal(manifest.requester_name, "黄智样");
  assert.deepEqual(manifest.ends, ["proto"]);
  assert.ok(existsSync(join(created.dir, "01-需求.md")));
  assert.match(readFileSync(join(created.dir, "01-需求.md"), "utf8"), /麦位静音后仍能听见声音/);
});

test("TC-POOL-04 建任务：同日同名自动加序号，且不留临时文件", () => {
  const root = makePool();
  const now = new Date("2026-11-30T06:00:00.000Z");
  const a = createPlannedTask(root, { desc: "重复任务", pool: "临时池", now });
  const b = createPlannedTask(root, { desc: "重复任务", pool: "临时池", now });
  assert.equal(a.ok && b.ok, true);
  if (!a.ok || !b.ok) return;
  assert.equal(a.id, "R-20261130-重复任务");
  assert.equal(b.id, "R-20261130-重复任务-2");
  const files = readdirSync(a.dir);
  assert.deepEqual(files.sort(), ["01-需求.md", "manifest.json"], "原子写不应留下 .tmp");
});

test("TC-POOL-05 列池：按池过滤、创建时间倒序", () => {
  const root = makePool();
  const early = new Date("2026-11-29T01:00:00.000Z");
  const late = new Date("2026-11-30T01:00:00.000Z");
  createPlannedTask(root, { desc: "旧任务", pool: "临时池", now: early });
  createPlannedTask(root, { desc: "新任务", pool: "临时池", now: late });
  createPlannedTask(root, { desc: "版本任务", pool: "版本池", now: late });
  const temp = readPoolTasks(root, "临时池");
  assert.deepEqual(temp.map((t) => t.name), ["新任务", "旧任务"]);
  const version = readPoolTasks(root, "版本池");
  assert.deepEqual(version.map((t) => t.name), ["版本任务"]);
  assert.match(formatPoolList("临时池", temp), /^临时池 · 共 2 条\n1\. R-20261130-新任务/);
  assert.equal(formatPoolList("版本池", []), "版本池 · 暂无任务。");
});

test("TC-POOL-06 换池：只改 pool 字段，任务不存在时报错", () => {
  const root = makePool();
  const created = createPlannedTask(root, {
    desc: "换池任务",
    pool: "临时池",
    now: new Date("2026-11-30T01:00:00.000Z"),
  });
  if (!created.ok) return assert.fail(created.error);
  const moved = moveTaskToPool(root, created.id, "版本池");
  assert.equal(moved.ok, true);
  const manifest = JSON.parse(readFileSync(join(created.dir, "manifest.json"), "utf8"));
  assert.equal(manifest.pool, "版本池");
  const missing = moveTaskToPool(root, "R-不存在", "版本池");
  assert.equal(missing.ok, false);
});

test("TC-POOL-07 推进版本：目录迁到分析中并写 version/plan_at", () => {
  const root = makePool();
  const created = createPlannedTask(root, {
    desc: "推进任务",
    pool: "版本池",
    now: new Date("2026-11-30T01:00:00.000Z"),
  });
  if (!created.ok) return assert.fail(created.error);
  const result = promoteToVersion(root, [created.id], "1.2.0", new Date("2026-11-30T02:00:00.000Z"));
  assert.deepEqual(result.promoted, [created.id]);
  assert.deepEqual(result.failed, []);
  assert.equal(existsSync(join(root, "规划中", created.id)), false, "规划中不应残留");
  const moved = join(root, "分析中", created.id);
  const manifest = JSON.parse(readFileSync(join(moved, "manifest.json"), "utf8"));
  assert.equal(manifest.stage, "分析中");
  assert.equal(manifest.version, "1.2.0");
  assert.equal(manifest.plan_at, "2026-11-30T02:00:00.000Z");
});

test("TC-POOL-08 推进版本：不存在的任务与重名分别报错，不影响其它条", () => {
  const root = makePool();
  const ok = createPlannedTask(root, { desc: "能推进", pool: "版本池", now: new Date("2026-11-30T01:00:00.000Z") });
  if (!ok.ok) return assert.fail(ok.error);
  // 目标阶段同名目录已存在 → 该条失败（先建任务再占位，避免被分配成 -2）
  const clash = createPlannedTask(root, { desc: "撞名任务", pool: "版本池", now: new Date("2026-11-30T01:00:00.000Z") });
  if (!clash.ok) return assert.fail(clash.error);
  mkdirSync(join(root, "分析中", clash.id), { recursive: true });
  const result = promoteToVersion(root, [ok.id, clash.id, "R-不存在"], "1.3.0", new Date());
  assert.deepEqual(result.promoted, [ok.id]);
  assert.equal(result.failed.length, 2);
  assert.match(result.failed.map((f) => f.error).join("|"), /已存在同名需求/);
  assert.match(result.failed.map((f) => f.error).join("|"), /规划中找不到该任务/);
});

test("TC-POOL-09 版本清单：聚合版本号并统计状态分布", () => {
  const root = makePool();
  const a = createPlannedTask(root, { desc: "甲", pool: "版本池", now: new Date("2026-11-30T01:00:00.000Z") });
  const b = createPlannedTask(root, { desc: "乙", pool: "版本池", now: new Date("2026-11-30T01:00:00.000Z") });
  if (!a.ok || !b.ok) return assert.fail("建任务失败");
  promoteToVersion(root, [a.id, b.id], "1.2.0", new Date());
  // 手工把乙挪进测试中，验证状态分布
  const src = join(root, "分析中", b.id);
  const dest = join(root, "测试中", b.id);
  mkdirSync(dest, { recursive: true });
  writeFileSync(join(dest, "manifest.json"), readFileSync(join(src, "manifest.json")));
  rmSync(src, { recursive: true, force: true });
  const list = listVersions(root);
  assert.equal(list.length, 1);
  assert.equal(list[0].version, "1.2.0");
  assert.equal(list[0].count, 2);
  assert.deepEqual(list[0].stages, { 分析中: 1, 测试中: 1 });
  assert.match(
    formatVersionList(list, readVersions(root)),
    /1\.2\.0 · 进行中 · 2 条（分析中1\/测试中1）/,
    "推进即自动登记版本，清单里带状态",
  );
  assert.equal(
    formatVersionList([]),
    "还没有任务集：在面板「任务集」页点「＋新建任务集」，再把任务移进去即可。",
  );
});

test("TC-POOL-10 入口：无需求池时给明确提示；建任务走 runPoolCommand", () => {
  const base = mkdtempSync(join(tmpdir(), "pi-pool-none-"));
  roots.push(base);
  const reply = runPoolCommand(base, { kind: "list", pool: "临时池" });
  assert.match(reply, /没有 知识库\/需求池/);

  const cwd = mkdtempSync(join(tmpdir(), "pi-pool-ok-"));
  roots.push(cwd);
  for (const stage of ["规划中", "分析中"]) mkdirSync(join(cwd, "知识库", "需求池", stage), { recursive: true });
  const created = runPoolCommand(cwd, { kind: "new", pool: "临时池", desc: "线上问题排查" }, "黄智样");
  assert.match(created, /已登记 R-\d{8}-线上问题排查/);
  assert.match(runPoolCommand(cwd, { kind: "list", pool: "临时池" }), /共 1 条/);
});

test("TC-POOL-11 短名压缩：去标点、截断 20 字、空描述兜底", () => {
  assert.equal(shortenName("  麦位静音后，对方仍能听见！ "), "麦位静音后对方仍能听见");
  assert.equal(shortenName("一二三四五六七八九十一二三四五六七八九十KEEP"), "一二三四五六七八九十一二三四五六七八九十");
  assert.equal(shortenName("！！！"), "未命名任务");
});

test("TC-POOL-17 重复推进不算失败：已在其它阶段回「已在<阶段>」，同阶段不同版本才算冲突", () => {
  const root = makePool();
  const created = createPlannedTask(root, {
    desc: "重复点击场景",
    pool: "临时池",
    now: new Date("2026-11-30T01:00:00.000Z"),
  });
  const first = promoteToVersion(root, [created.id], "1.2.0", new Date("2026-11-30T02:00:00.000Z"));
  assert.deepEqual(first.promoted, [created.id]);
  assert.deepEqual(first.already, []);

  // 卡片被重复点击：任务已在 分析中，不应报错
  const again = promoteToVersion(root, [created.id], "1.2.0", new Date());
  assert.deepEqual(again.promoted, []);
  assert.deepEqual(again.failed, []);
  assert.equal(again.already.length, 1);
  assert.ok(again.already[0].includes("已在分析中"));

  // 规划中 与分析中 同时存在同 ID 且版本不同 → 必须报冲突，不能静默覆盖
  const clashId = "R-20261130-冲突";
  mkdirSync(join(root, "规划中", clashId), { recursive: true });
  writeFileSync(
    join(root, "规划中", clashId, "manifest.json"),
    JSON.stringify({ id: clashId, name: "冲突", stage: "规划中", pool: "临时池" }),
  );
  mkdirSync(join(root, "分析中", clashId), { recursive: true });
  writeFileSync(
    join(root, "分析中", clashId, "manifest.json"),
    JSON.stringify({ id: clashId, name: "冲突", stage: "分析中", version: "0.9.0" }),
  );
  const clash = promoteToVersion(root, [clashId], "9.9.9", new Date());
  assert.deepEqual(clash.already, []);
  assert.equal(clash.failed.length, 1);
  assert.ok(clash.failed[0].error.includes("0.9.0"));
});

test("TC-POOL-18 findNeedBrief 带出提出人 open_id，供建群拉人", () => {
  const root = makePool();
  const created = createPlannedTask(root, {
    desc: "带提出人",
    pool: "版本池",
    requester: "ou_test_requester",
    now: new Date("2026-11-30T01:00:00.000Z"),
  });
  const brief = findNeedBrief(root, created.id);
  assert.ok(brief);
  assert.equal(brief?.requester, "ou_test_requester");
  // 分析中也能找到（推进后 /pool-push 重复提交时用它判断阶段）
  promoteToVersion(root, [created.id], "1.0.0", new Date());
  assert.equal(findNeedBrief(root, created.id)?.requester, "ou_test_requester");
});
