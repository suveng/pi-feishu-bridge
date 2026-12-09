/**
 * 任务池「管理类」用例：版本登记（建/关）、任务集改名/删除、状态播报、跨池清单、面板新按钮。
 * 对应 2026-12-01「交互优化全部做完」的第二批。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createPlannedTask,
  deleteCollection,
  formatAllPoolList,
  formatVersionList,
  listVersions,
  parsePoolCommand,
  readPoolTasks,
  renameCollection,
  runPoolCommand,
} from "../src/feishu/requirement-pool.ts";
import { buildStageAnnouncementText, planAnnouncements } from "../src/feishu/stage-announcement.ts";
import { buildPoolPanelCard, parsePoolPanelActionValue, poolHelpText } from "../src/feishu/pool-cards.ts";
import { closeVersion, ensureVersion, isVersionClosed, openVersionNames, readVersions } from "../src/feishu/versions.ts";
import { parseBotCommand } from "../src/feishu/messages.ts";

const roots: string[] = [];

/** 建一个临时工作区 + 需求池；`base` 给 runPoolCommand 用（它自己会拼 知识库/需求池）*/
function makePool(): { base: string; root: string } {
  const base = mkdtempSync(join(tmpdir(), "pi-pool-admin-"));
  roots.push(base);
  const root = join(base, "知识库", "需求池");
  for (const stage of ["规划中", "分析中", "开发中", "测试中", "待发布"]) {
    mkdirSync(join(root, stage), { recursive: true });
  }
  return { base, root };
}

function readManifest(dir: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Record<string, unknown>;
}

test.after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

test("TC-POOL-36 版本命令已退役：无论带不带参数都只回指引", () => {
  assert.deepEqual(parsePoolCommand("/version-new 1.4.0"), { kind: "retired", name: "version-new" });
  assert.deepEqual(parsePoolCommand("/version-close 1.4.0"), { kind: "retired", name: "version-close" });
  assert.deepEqual(parsePoolCommand("/version-new"), { kind: "retired", name: "version-new" });
  assert.equal(parsePoolCommand("version-new 1.4.0"), undefined, "必须带前导斜杠");
});

test("TC-POOL-37 任务集管理命令解析：改名取最后一段，删除认 --force", () => {
  assert.deepEqual(parsePoolCommand("/collection-rename 线上问题 线上bug"), {
    kind: "collection-rename",
    from: "线上问题",
    to: "线上bug",
  });
  assert.deepEqual(parsePoolCommand("/collection-rename 支付 相关 问题"), {
    kind: "collection-rename",
    from: "支付 相关",
    to: "问题",
  });
  assert.equal(parsePoolCommand("/collection-rename 只有一个"), undefined);
  assert.deepEqual(parsePoolCommand("/collection-rename"), { kind: "form", form: "collection-rename" });
  assert.deepEqual(parsePoolCommand("/collection-delete 线上问题"), {
    kind: "collection-delete",
    collection: "线上问题",
    force: false,
  });
  assert.deepEqual(parsePoolCommand("/collection-delete 线上问题 --force"), {
    kind: "collection-delete",
    collection: "线上问题",
    force: true,
  });
  assert.deepEqual(parsePoolCommand("/collection-delete"), { kind: "form", form: "collection-delete" });
  assert.equal(parsePoolCommand("/collection-delete --force"), undefined, "只剩 --force 等于没给集名");
});

test("TC-POOL-38 版本登记：建 → 关 → 不能再建，版本清单显示状态", () => {
  const { base, root } = makePool();
  const now = new Date("2026-12-01T10:00:00.000Z");
  assert.deepEqual(ensureVersion(root, "1.4.0", now), { ok: true, created: true });
  assert.deepEqual(ensureVersion(root, "1.4.0", now), { ok: true, created: false }, "重复建幂等");
  assert.equal(isVersionClosed(root, "1.4.0"), false);
  assert.deepEqual(closeVersion(root, "1.4.0", now), { ok: true });
  assert.equal(isVersionClosed(root, "1.4.0"), true, "关掉后不能再推进");
  assert.deepEqual(closeVersion(root, "1.4.0", now), { ok: true, already: true }, "重复关幂等");
  assert.equal(ensureVersion(root, "1.4.0", now).ok, false, "已关闭版本不允许复活");

  createPlannedTask(root, { desc: "版本清单任务", pool: "版本池", now });
  const moved = runPoolCommand(base, { kind: "push", ids: ["1"], version: "1.4.0" });
  assert.ok(moved.includes("已关闭"), moved);

  const ok = runPoolCommand(base, { kind: "version-new", version: "1.5.0" });
  assert.ok(ok.includes("已新建版本 1.5.0"), ok);
  const listed = formatVersionList(listVersions(root), readVersions(root));
  assert.ok(listed.includes("1.4.0 · 已关闭"), listed);
  assert.ok(listed.includes("1.5.0 · 进行中"), listed);
});

test("TC-POOL-95 推进卡片下拉：进行中版本按登记时间从新到旧，已关闭的不入下拉", () => {
  const { root } = makePool();
  // 乱序登记：后登的 1.6.0 应排第一（下拉预选它）
  ensureVersion(root, "1.4.0", new Date("2026-12-01T10:00:00.000Z"));
  ensureVersion(root, "1.6.0", new Date("2026-12-01T12:00:00.000Z"));
  ensureVersion(root, "1.5.0", new Date("2026-12-01T11:00:00.000Z"));
  ensureVersion(root, "1.3.0", new Date("2026-12-01T09:00:00.000Z"));
  closeVersion(root, "1.3.0", new Date("2026-12-01T13:00:00.000Z"));
  assert.deepEqual(openVersionNames(root), ["1.6.0", "1.5.0", "1.4.0"], "已关闭的版本不能出现在推进下拉里");
  assert.deepEqual(openVersionNames(join(root, "不存在")), [], "没有登记表时按空处理");
});

test("TC-POOL-39 任务集改名：集记录与任务归属一起改，重名报错", () => {
  const { base, root } = makePool();
  const now = new Date("2026-12-01T10:00:00.000Z");
  const created = createPlannedTask(root, { desc: "改名测试", pool: "临时池", collection: "线上问题", now });
  assert.ok(created.dir);
  createPlannedTask(root, { desc: "另一个集", pool: "临时池", collection: "支付问题", now });

  const renamed = renameCollection(root, "线上问题", "线上bug", now);
  assert.equal(renamed.ok, true);
  assert.equal(renamed.moved, 1);
  assert.equal(readManifest(created.dir as string).collection, "线上bug");

  const conflict = renameCollection(root, "线上bug", "支付问题", now);
  assert.equal(conflict.ok, false);
  assert.ok(conflict.error?.includes("已存在"), conflict.error);

  const missing = renameCollection(root, "不存在的集", "新名字", now);
  assert.equal(missing.ok, false);
});

test("TC-POOL-40 删除任务集：有任务要 --force，强删后任务退回未归集", () => {
  const { base, root } = makePool();
  const now = new Date("2026-12-01T10:00:00.000Z");
  const task = createPlannedTask(root, { desc: "待删集任务", pool: "临时池", collection: "待删集", now });
  const kept = createPlannedTask(root, { desc: "留着的任务", pool: "临时池", collection: "保留集", now });

  const blocked = deleteCollection(root, "待删集", false, now);
  assert.equal(blocked.ok, false);
  assert.ok(blocked.error?.includes("/task-move"), blocked.error);

  const forced = deleteCollection(root, "待删集", true, now);
  assert.equal(forced.ok, true);
  assert.equal(forced.released, 1);
  assert.equal(readManifest(task.dir as string).collection, "", "任务本身不删，只退回未归集");
  assert.equal(readManifest(kept.dir as string).collection, "保留集", "别的集不受影响");

  const gone = runPoolCommand(base, { kind: "collection-delete", collection: "待删集", force: true });
  assert.ok(gone.includes("找不到任务集"), gone);
});

test("TC-POOL-41 状态播报：文案含阶段与下一步，只播报未播过的阶段", () => {
  const text = buildStageAnnouncementText({ name: "房间麦位掉线", stage: "测试中", version: "1.4.0" });
  assert.ok(text.includes("房间麦位掉线"), text);
  assert.ok(text.includes("测试中"), text);
  assert.ok(text.includes("（版本 1.4.0）"), text);
  assert.ok(text.includes("问题直接在群里提"), text);
  assert.ok(!text.includes("@所有人"), "播报不 @所有人，避免每轮打扰");

  const pending = planAnnouncements([
    { dir: "/a", chatId: "oc_1", name: "A", stage: "开发中" },
    { dir: "/b", chatId: "oc_2", name: "B", stage: "开发中", announcedStage: "开发中" },
    { dir: "/c", chatId: "", name: "C", stage: "测试中" },
  ]);
  assert.deepEqual(
    pending.map((item) => item.dir),
    ["/a"],
  );
});

test("TC-POOL-42 跨池清单与面板新按钮", () => {
  const { base, root } = makePool();
  const now = new Date("2026-12-01T10:00:00.000Z");
  createPlannedTask(root, { desc: "临时池任务", pool: "临时池", now });
  createPlannedTask(root, { desc: "版本池任务", pool: "版本池", now });

  const text = formatAllPoolList(readPoolTasks(root));
  assert.ok(text.includes("【临时池】"), text);
  assert.ok(text.includes("【版本池】"), text);
  assert.ok(text.includes("规划中任务 · 共 2 条"), text);
  assert.ok(text.includes("1. R-"), "序号从 1 开始，跨池连续", text);

  const card = JSON.stringify(buildPoolPanelCard({ tempCount: 1, versionCount: 1, collectionCount: 0, looseCount: 2 }));
  assert.ok(card.includes("看全部任务"), card);
  assert.deepEqual(parsePoolPanelActionValue({ op: "list" }), { op: "list" });
  assert.deepEqual(parsePoolPanelActionValue({ op: "list", pool: "版本池" }), { op: "list", pool: "版本池" });
});

test("TC-POOL-43 新命令经 parseBotCommand 分发，且不抢 /req 与 /pool 前缀", () => {
  assert.deepEqual(parseBotCommand("/version-close 1.4.0"), {
    name: "requirement-pool",
    command: { kind: "retired", name: "version-close" },
  });
  assert.deepEqual(parseBotCommand("/collection-rename 线上问题 线上bug"), {
    name: "requirement-pool",
    command: { kind: "collection-rename", from: "线上问题", to: "线上bug" },
  });
  assert.equal(parseBotCommand("/version"), undefined, "裸 /version 不是命令");
});

test("TC-POOL-44 /pool-new 可显式指定池，缺省仍是临时池", () => {
  assert.deepEqual(parsePoolCommand("/pool-new 登录页卡顿"), {
    kind: "new",
    pool: "临时池",
    desc: "登录页卡顿",
  });
  assert.deepEqual(parsePoolCommand("/pool-new 登录页卡顿 版本池"), {
    kind: "new",
    pool: "版本池",
    desc: "登录页卡顿",
  });
  assert.deepEqual(parsePoolCommand("/pool-new 麦位掉线排查 临时池"), {
    kind: "new",
    pool: "临时池",
    desc: "麦位掉线排查",
  });
  // 只有池名没有描述 = 缺描述
  assert.equal(parsePoolCommand("/pool-new 版本池"), undefined);
  assert.equal(parsePoolCommand("/pool-new"), undefined);

  const { base } = makePool();
  const out = runPoolCommand(base, { kind: "new", pool: "版本池", desc: "指定池建任务" });
  assert.ok(out.includes("已登记"), out);
  const tasks = readPoolTasks(join(base, "知识库", "需求池"), "版本池");
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].pool, "版本池");
});

test("TC-POOL-49 /pool-edit：无参发卡片、有参追加到 01-需求.md", () => {
  assert.deepEqual(parsePoolCommand("/pool-edit"), { kind: "form", form: "pool-edit" });
  assert.deepEqual(parsePoolCommand("/pool-edit 1 验收要覆盖断网"), {
    kind: "edit",
    id: "1",
    text: "验收要覆盖断网",
  });
  assert.equal(parsePoolCommand("/pool-edit 1"), undefined, "只给序号算半参数，不认");

  const { base, root } = makePool();
  const now = new Date("2026-12-01T10:00:00.000Z");
  const created = createPlannedTask(root, { desc: "补充需求测试", pool: "临时池", now });
  assert.ok(created.dir);
  const before = readFileSync(join(created.dir as string, "01-需求.md"), "utf8");

  const out = runPoolCommand(base, { kind: "edit", id: "1", text: "上线范围：仅安卓" });
  assert.ok(out.includes("已补充到"), out);
  const after = readFileSync(join(created.dir as string, "01-需求.md"), "utf8");
  assert.ok(after.startsWith(before.trimEnd()), "原文不能改，只能在后面追加");
  // 日期取运行时当天（写入时用的是 new Date()），不能写死具体日期，否则隔天就红
  assert.match(after, /## 补充说明（\d{4}-\d{2}-\d{2}）/, after);
  assert.ok(after.includes("上线范围：仅安卓"), after);

  // 按需求ID 也能补，且可以连着补两次
  runPoolCommand(base, { kind: "edit", id: created.id as string, text: "验收：断网可恢复" });
  const twice = readFileSync(join(created.dir as string, "01-需求.md"), "utf8");
  assert.ok(twice.includes("验收：断网可恢复"), twice);
  assert.ok(twice.includes("上线范围：仅安卓"), "前一次补充不能被覆盖");

  // 找不到任务 / 空内容都要报错而不是静默
  assert.ok(runPoolCommand(base, { kind: "edit", id: "99", text: "x" }).includes("超出范围"));
  assert.ok(runPoolCommand(base, { kind: "edit", id: "R-不存在", text: "x" }).includes("找不到"));

  // 2026-12-03 起任务池只保留 /pool：说明改成「哪一页能做什么」，不再列命令
  const help = poolHelpText();
  assert.ok(help.includes("改任务说明"), help);
  assert.ok(help.includes("任务页"), help);
  assert.equal(help.includes("/pool-edit"), false, "命令已并入面板，说明里不该再教用户敲命令");
});
