/**
 * 单任务 CRUD（改名 / 移出任务集 / 删除 / 恢复）与详情类视图的单测。
 *
 * 2026-12-03 用户要求「任务和任务集增删改查功能有哪些欠缺的，补上，集成到面板」，
 * 这一组用例覆盖补齐的那几项，重点在**回滚与拒绝路径**：
 * 改名只动 manifest 与标题、删除只允许规划中、恢复在原路径被占用时必须拒绝。
 * 只读写临时目录，不联网、不连库。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPlannedTask, moveCollectionToPool, moveTaskToPool, readPoolTasks } from "../src/feishu/requirement-pool.ts";
import {
  deletePoolTask,
  leaveTaskCollection,
  readTaskDetail,
  readTaskTrash,
  reassignTaskVersion,
  renamePoolTask,
  restorePoolTask,
} from "../src/feishu/pool-task-crud.ts";
import { buildDeleteConfirmView, buildCollectionDetailView, buildTaskDetailView, buildTrashView } from "../src/feishu/pool-task-views.ts";
import { viewPanel } from "../src/feishu/pool-panel-ui.ts";
import { buildTaskForm } from "../src/feishu/pool-task-forms.ts";
import { ensureCollection } from "../src/feishu/collections.ts";
import { parsePoolPanelActionValue } from "../src/feishu/pool-panel-card.ts";

const roots: string[] = [];

/** 建临时工作区：<base>/知识库/需求池 各阶段目录齐全，返回 {base, root} */
function makeWorkspace(): { base: string; root: string } {
  const base = mkdtempSync(join(tmpdir(), "pi-task-crud-"));
  roots.push(base);
  const root = join(base, "知识库", "需求池");
  for (const stage of ["规划中", "分析中", "开发中", "测试中", "待发布"]) {
    mkdirSync(join(root, stage), { recursive: true });
  }
  return { base, root };
}

function addTask(root: string, desc: string, collection = ""): string {
  const created = createPlannedTask(root, {
    desc,
    pool: "临时池",
    collection,
    requester: "ou_x",
    requesterName: "测试",
    now: new Date("2026-12-03T02:00:00.000Z"),
  });
  assert.ok(created.ok, created.error);
  return created.id!;
}

/** 手工造一条「已推进」的任务目录（不需要跑完整推进流程） */
function addPromotedTask(root: string, id: string, stage: string, extra: Record<string, unknown> = {}): string {
  const dir = join(root, stage, id);
  mkdirSync(dir, { recursive: true });
  const manifest = {
    id,
    name: "已推进任务",
    stage,
    pool: "版本池",
    collection: "",
    version: "1.0.0",
    created_at: "2026-12-01T00:00:00.000Z",
    ...extra,
  };
  writeFileSync(join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return dir;
}

test.after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

test("TC-POOL-118 改名：manifest 与 01-需求.md 标题同步，需求ID 与目录不动", () => {
  const { root } = makeWorkspace();
  const id = addTask(root, "旧名字任务");
  const renamed = renamePoolTask(root, id, "  新名字  任务 ", new Date("2026-12-03T03:00:00.000Z"));
  assert.equal(renamed.ok, true);
  assert.equal(renamed.oldName, "旧名字任务");
  assert.equal(renamed.newName, "新名字 任务", "中间空白压成一个");

  const dir = join(root, "规划中", id);
  const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
  assert.equal(manifest.name, "新名字 任务");
  assert.equal(manifest.updated_at, "2026-12-03T03:00:00.000Z");
  assert.equal(readPoolTasks(root)[0].name, "新名字 任务", "清单读的是 manifest 里的名字");
  const need = readFileSync(join(dir, "01-需求.md"), "utf8").split("\n");
  assert.equal(need[0], "# 新名字 任务", "文档首行标题一起改");
  assert.ok(need.join("\n").includes("旧名字任务"), "正文里的原始描述不动");
  assert.equal(existsSync(dir), true, "目录名（含需求ID）不动");

  // 拒绝路径：空名 / 超长 / 不存在
  assert.equal(renamePoolTask(root, id, "   ", new Date()).ok, false);
  assert.equal(renamePoolTask(root, id, "长".repeat(41), new Date()).ok, false);
  assert.equal(renamePoolTask(root, "R-20260101-不存在", "x", new Date()).ok, false);
});

test("TC-POOL-119 移出任务集：collection 置空，未归集时明确报错", () => {
  const { root } = makeWorkspace();
  assert.equal(ensureCollection(root, "回归集", new Date()).ok, true);
  const id = addTask(root, "归集任务", "回归集");
  assert.equal(readPoolTasks(root)[0].collection, "回归集");

  const left = leaveTaskCollection(root, id, new Date("2026-12-03T04:00:00.000Z"));
  assert.equal(left.ok, true);
  assert.equal(left.previous, "回归集");
  assert.equal(readPoolTasks(root)[0].collection, "", "manifest.collection 置空");
  // 任务集本身不删
  assert.equal(existsSync(join(root, "任务集.json")), true);

  // 再点一次：本来就没归集，要明确说，而不是静默成功
  const again = leaveTaskCollection(root, id, new Date());
  assert.equal(again.ok, false);
  assert.match(String(again.error), /本来就没归集/);
});

test("TC-POOL-120 删除：任何阶段都能整份移进回收站并记账（含已推进）", () => {
  const { base, root } = makeWorkspace();
  const id = addTask(root, "要删的任务");
  const dir = join(root, "规划中", id);

  const deleted = deletePoolTask({ poolRoot: root, cwd: base, id, operatorName: "黄智样", now: new Date("2026-12-03T05:00:00.000Z") });
  assert.equal(deleted.ok, true);
  assert.equal(existsSync(dir), false, "原目录要消失");
  assert.equal(existsSync(deleted.entry!.toDir), true, "回收站里要有整份目录");
  assert.equal(existsSync(join(deleted.entry!.toDir, "manifest.json")), true);
  assert.equal(readPoolTasks(root).length, 0, "清单里不再出现");

  const entries = readTaskTrash(base);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].id, id);
  assert.equal(entries[0].deletedBy, "黄智样");
  assert.equal(entries[0].fromDir, dir);

  // 已推进任务也能删（2026-12-06）：整目录进回收站，index 记第二笔
  const promoted = addPromotedTask(root, "R-20261201-已推进", "开发中");
  const removed = deletePoolTask({ poolRoot: root, cwd: base, id: "R-20261201-已推进", now: new Date() });
  assert.equal(removed.ok, true, removed.error);
  assert.equal(existsSync(promoted), false, "已推进任务的原目录也要消失");
  assert.equal(readTaskTrash(base).length, 2, "两次删除各记一笔");

  // 不在池里的阶段（已发生产）找不到，不进回收站
  assert.equal(deletePoolTask({ poolRoot: root, cwd: base, id: "R-不存在", now: new Date() }).ok, false);
});

test("TC-POOL-121 恢复：原路放回并从索引里移除；原路径被占用时拒绝", () => {
  const { base, root } = makeWorkspace();
  const id = addTask(root, "删了又想要");
  const dir = join(root, "规划中", id);
  const deleted = deletePoolTask({ poolRoot: root, cwd: base, id, now: new Date("2026-12-03T06:00:00.000Z") });
  assert.equal(deleted.ok, true);
  const trashId = deleted.entry!.trashId;

  const restored = restorePoolTask(base, trashId, new Date("2026-12-03T07:00:00.000Z"));
  assert.equal(restored.ok, true);
  assert.equal(restored.id, id);
  assert.equal(existsSync(dir), true, "回到原路径");
  assert.equal(readTaskTrash(base).length, 0, "索引里移除这一条");
  assert.equal(readPoolTasks(root).length, 1, "又能被清单读到");

  // 原路径已存在：拒绝，且不动两边的目录
  const second = addTask(root, "第二次删");
  const secondDir = join(root, "规划中", second);
  const deleted2 = deletePoolTask({ poolRoot: root, cwd: base, id: second, now: new Date("2026-12-03T08:00:00.000Z") });
  assert.equal(deleted2.ok, true);
  mkdirSync(secondDir, { recursive: true });
  const blocked = restorePoolTask(base, deleted2.entry!.trashId, new Date());
  assert.equal(blocked.ok, false);
  assert.match(String(blocked.error), /原路径已存在/);
  assert.equal(existsSync(deleted2.entry!.toDir), true, "回收站里的目录不能被吃掉");
  assert.equal(readTaskTrash(base).length, 1);

  // 不存在的 trashId
  assert.equal(restorePoolTask(base, "20260101-000000-没这回事", new Date()).ok, false);
});

test("TC-POOL-122 详情视图：正文含关键字段，规划中给四个操作按钮，已推进只给归集按钮", () => {
  const { base, root } = makeWorkspace();
  const id = addTask(root, "看详情的任务");
  // 老数据里可能还留着 manifest.priority（优先级功能 2026-12-06 已删除）：详情必须忽略它
  const manifestFile = join(root, "规划中", id, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
  manifest.priority = "P1";
  writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);

  const built = buildTaskDetailView(root, base, id);
  assert.equal(built.ok, true);
  const body = built.view!.content;
  for (const expect of [id, "看详情的任务", "临时池", "规划中", "01-需求.md"]) {
    assert.ok(body.includes(expect), `详情里缺少「${expect}」：${body}`);
  }
  assert.ok(!body.includes("优先级"), `详情不该再有优先级那一行：${body}`);
  const buttons = (built.view!.items as any[]).find((item) => item.kind === "buttons").buttons;
  assert.deepEqual(
    buttons.map((btn: any) => btn.action.op),
    ["task-rename-form", "task-leave-form", "task-delete-pick", "push-one"],
  );

  // 已推进：不给改名，但「换版本集」「移出任务集」「删除」必须在
  // （R-20261206 需求规则 4/5：已推进任务也要能改归属，否则两个验收项都不可达）
  addPromotedTask(root, "R-20261201-读详情", "分析中", { collection: "v1.3.7" });
  const promoted = buildTaskDetailView(root, base, "R-20261201-读详情");
  assert.equal(promoted.ok, true);
  const promotedButtons = (promoted.view!.items as any[]).find((item) => item.kind === "buttons").buttons;
  assert.deepEqual(
    promotedButtons.map((btn: any) => btn.action.op),
    ["form", "task-leave-form", "task-delete-pick"],
    "已推进任务给归集按钮 + 删除（删除进回收站可恢复）",
  );
  const promotedText = JSON.stringify(promoted.view!.items);
  assert.ok(promotedText.includes("换版本集") && promotedText.includes("移出任务集"), promotedText);
  assert.ok(promotedText.includes("撤销推进"));
  // 预选必须真的被解析出来，否则用户还要在几十条里手找（发端写、收端不读 = 假绿）
  const moveBtn = promotedButtons.find((btn: any) => btn.action.op === "form");
  const parsedMove = parsePoolPanelActionValue(moveBtn.action, undefined) as any;
  assert.equal(parsedMove.presetTaskId, "R-20261201-读详情");
  const leaveBtn = promotedButtons.find((btn: any) => btn.action.op === "task-leave-form");
  const parsedLeave = parsePoolPanelActionValue(leaveBtn.action, undefined) as any;
  assert.equal(parsedLeave.presetTaskId, "R-20261201-读详情");

  // 测试中/待发布：阶段门会拒改归属，那就别摆一个点了必失败的按钮，只说明怎么退；
  // 但删除对所有阶段开放，所以按钮行里只允许「删除」
  addPromotedTask(root, "R-20261205-测试中", "测试中", { collection: "v1.3.7" });
  const testing = buildTaskDetailView(root, base, "R-20261205-测试中");
  const testingItems = testing.view!.items as any[];
  const testingOps = testingItems
    .filter((item) => item.kind === "buttons")
    .flatMap((item: any) => item.buttons.map((btn: any) => btn.action.op));
  assert.deepEqual(testingOps, ["task-delete-pick"], `测试中只该有删除按钮：${JSON.stringify(testingItems)}`);
  assert.ok(JSON.stringify(testingItems).includes("撤销推进"), JSON.stringify(testingItems));

  // 找不到
  const missing = buildTaskDetailView(root, base, "R-20260101-不存在");
  assert.equal(missing.ok, false);
  assert.match(String(missing.error), /回收站/);
});

test("TC-POOL-123 集内明细：跨阶段列出，两种阶段都是详情/移集/删除", () => {
  const { root } = makeWorkspace();
  assert.equal(ensureCollection(root, "跨阶段集", new Date()).ok, true);
  addTask(root, "规划中的集内任务", "跨阶段集");
  addPromotedTask(root, "R-20261201-已推进集内", "测试中", { collection: "跨阶段集" });

  const { view } = buildCollectionDetailView(root, "跨阶段集");
  const items = view.items as any[];
  const taskRows = items.filter((item) => item.kind === "task");
  assert.equal(taskRows.length, 2, "规划中与已推进都要列出来");
  assert.ok(String(view.title).includes("2 条"));
  // 渲染后每行右侧与标题同一行放按钮：2026-12-09 起归集与阶段无关，
  // 规划中与已推进（测试中）都是 详情/移入任务集/删除 三只
  const elements = (viewPanel(view) as any).elements as any[];
  const rowButtonOps = elements
    .filter((el: any) => el.tag === "column_set" && el.columns?.[1]?.elements?.[0]?.tag === "button")
    .map((el: any) => (el.columns[1].elements as any[]).map((btn: any) => btn.behaviors[0].value.op));
  assert.deepEqual(rowButtonOps, [
    ["task-detail", "form", "task-delete-pick"],
    ["task-detail", "form", "task-delete-pick"],
  ]);

  const empty = buildCollectionDetailView(root, "没这个集");
  assert.ok(String(empty.view.content).includes("没有任务"));
});

test("TC-POOL-124 回收站视图：空时给提示，有条目时每条一个恢复按钮", () => {
  const { base, root } = makeWorkspace();
  const empty = buildTrashView(base);
  assert.ok(String(empty.view.content).includes("空的"));

  const id = addTask(root, "回收站里的任务");
  assert.equal(deletePoolTask({ poolRoot: root, cwd: base, id, operatorName: "测试", now: new Date("2026-12-03T09:00:00.000Z") }).ok, true);
  const { view } = buildTrashView(base);
  const items = view.items as any[];
  assert.ok(JSON.stringify(items).includes(id));
  const restoreButtons = items.filter((item) => item.kind === "buttons").flatMap((item) => item.buttons);
  assert.equal(restoreButtons.length, 1);
  assert.deepEqual(restoreButtons[0].action, { op: "task-restore", trashId: readTaskTrash(base)[0].trashId });
});

test("TC-POOL-125 三张表单：任务值用需求ID，改名多一个输入框，空池不出表单", () => {
  const { root } = makeWorkspace();
  assert.equal(buildTaskForm("task-rename", [], {}), undefined, "没有任务时不渲染空下拉");
  assert.equal(ensureCollection(root, "有集", new Date()).ok, true);
  const id = addTask(root, "表单里的任务", "有集");

  const planning = readPoolTasks(root);
  const rename = buildTaskForm("task-rename", planning, { panel: true, cwd: "/w" });
  assert.ok(rename);
  const select = rename!.elements[0] as any;
  assert.equal(select.options[0].value, id, "下拉值必须是需求ID，不是序号");
  const input = rename!.elements.find((el: any) => el.tag === "input") as any;
  assert.equal(input.name, "new_name");
  assert.equal(input.max_length, 40);
  const submit = rename!.elements.at(-1) as any;
  assert.equal(submit.value.op, "task-rename-submit");
  assert.equal(submit.value.panel, true);
  assert.equal(submit.value.cwd, "/w");

  // 移出集：只列已归集的任务
  const leave = buildTaskForm("task-leave", planning, { panel: true });
  assert.ok(leave);
  assert.equal((leave!.elements[0] as any).options.length, 1);
  const uncollected = buildTaskForm("task-leave", planning.map((t) => ({ ...t, collection: "" })), {});
  assert.equal(uncollected, undefined, "全部未归集时不给空表单");

  // 删除：提交按钮叫「下一步」，不直接删
  const del = buildTaskForm("task-delete", planning, { panel: true });
  const delSubmit = del!.elements.at(-1) as any;
  assert.equal(delSubmit.text.content, "下一步");
  assert.equal(delSubmit.value.op, "task-delete-submit");
});

test("TC-POOL-126 面板回调解析：新 op 认合法值、拒空值", () => {
  assert.deepEqual(parsePoolPanelActionValue({ op: "task-detail", id: " R-1 " }), { op: "task-detail", id: "R-1" });
  assert.equal(parsePoolPanelActionValue({ op: "task-detail", id: "  " }), undefined);
  assert.deepEqual(parsePoolPanelActionValue({ op: "collection-detail", name: "集A" }), { op: "collection-detail", name: "集A" });
  assert.equal(parsePoolPanelActionValue({ op: "collection-detail" }), undefined);
  assert.deepEqual(parsePoolPanelActionValue({ op: "task-delete-pick", id: "R-1" }), { op: "task-delete-pick", id: "R-1" });
  assert.deepEqual(parsePoolPanelActionValue({ op: "task-delete-confirm", id: "R-1" }), { op: "task-delete-confirm", id: "R-1" });
  assert.deepEqual(parsePoolPanelActionValue({ op: "trash-list" }), { op: "trash-list" });
  assert.deepEqual(parsePoolPanelActionValue({ op: "task-restore", trashId: "20261203-090000-R-1" }), {
    op: "task-restore",
    trashId: "20261203-090000-R-1",
  });
  assert.equal(parsePoolPanelActionValue({ op: "task-restore" }), undefined);
  assert.deepEqual(parsePoolPanelActionValue({ op: "task-rename-form" }), { op: "task-rename-form" });
  assert.deepEqual(parsePoolPanelActionValue({ op: "task-leave-form" }), { op: "task-leave-form" });
  // 表单提交：任务在 formValue.task，新名字在 formValue.new_name
  assert.deepEqual(parsePoolPanelActionValue({ op: "task-rename-submit" }, { task: "R-1", new_name: "新名" }), {
    op: "task-rename-submit",
    id: "R-1",
    name: "新名",
  });
  assert.equal(parsePoolPanelActionValue({ op: "task-rename-submit" }, { task: "R-1" }), undefined, "缺新名字不认");
  assert.deepEqual(parsePoolPanelActionValue({ op: "task-leave-submit" }, { task: "R-1" }), { op: "task-leave-submit", id: "R-1" });
  assert.deepEqual(parsePoolPanelActionValue({ op: "task-delete-submit" }, { task: "R-1" }), { op: "task-delete-submit", id: "R-1" });
  // 删集：名字必填；force 只认真布尔（字符串 "true" 不能绕过有任务时的保护）
  assert.deepEqual(parsePoolPanelActionValue({ op: "collection-delete-pick", name: " 集A " }), {
    op: "collection-delete-pick",
    name: "集A",
  });
  assert.equal(parsePoolPanelActionValue({ op: "collection-delete-pick" }), undefined);
  assert.deepEqual(parsePoolPanelActionValue({ op: "collection-delete-confirm", name: "集A", force: true }), {
    op: "collection-delete-confirm",
    name: "集A",
    force: true,
  });
  assert.deepEqual(parsePoolPanelActionValue({ op: "collection-delete-confirm", name: "集A", force: "true" }), {
    op: "collection-delete-confirm",
    name: "集A",
    force: false,
  });
  assert.equal(parsePoolPanelActionValue({ op: "collection-delete-confirm", force: true }), undefined, "缺集名不认");

  // 未知 op 一律不认
  assert.equal(parsePoolPanelActionValue({ op: "task-nuke", id: "R-1" }), undefined);
});

test("TC-POOL-127 删除确认视图：摊开阶段/池/集/目录，确认按钮带 id，已推进也能出确认页", () => {
  const { base, root } = makeWorkspace();
  assert.equal(ensureCollection(root, "确认集", new Date()).ok, true);
  const id = addTask(root, "确认删除的任务", "确认集");
  const built = buildDeleteConfirmView(root, base, id);
  assert.equal(built.ok, true);
  const body = built.view!.content;
  for (const expect of [id, "确认集", "trash/pool"]) assert.ok(body.includes(expect), `确认页缺少「${expect}」：${body}`);
  const buttons = (built.view!.items as any[]).find((item) => item.kind === "buttons").buttons;
  assert.deepEqual(buttons[0].action, { op: "task-delete-confirm", id });
  assert.deepEqual(buttons[1].action, { op: "page", page: "tasks" }, "取消要能回到任务页");

  // 已推进（待发布）也要能出确认页，并且正文要标出阶段与「群不解散」
  addPromotedTask(root, "R-20261201-可删", "待发布");
  const promoted = buildDeleteConfirmView(root, base, "R-20261201-可删");
  assert.equal(promoted.ok, true, promoted.error);
  assert.ok(promoted.view!.content.includes("待发布"), promoted.view!.content);
  assert.ok(promoted.view!.content.includes("需求群不会被解散"), promoted.view!.content);

  // 详情里的未归集兜底文案（优先级字段已删除，不再有「未定级」兜底）
  const plain = addTask(root, "没集");
  const detail = readTaskDetail(root, plain);
  assert.equal(detail.ok, true);
  assert.equal("priority" in detail.detail!, false, "详情对象不该再有 priority 字段");
  assert.equal(detail.detail!.collection, "未归集");
});

test("TC-POOL-135b 换版本：任务只在已发生产目录时拒绝改归属", () => {
  const { root } = makeWorkspace();
  const dir = join(root, "已发生产", "R-20261201-已上线");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "manifest.json"),
    `${JSON.stringify({ id: "R-20261201-已上线", name: "已上线", stage: "已发生产", version: "v1.3.6", collection: "v1.3.6" }, null, 2)}\n`,
    "utf8",
  );
  const moved = reassignTaskVersion(root, "R-20261201-已上线", { version: "v1.3.7", collection: "v1.3.7" }, new Date());
  assert.equal(moved.ok, false);
  assert.match(String(moved.error), /已上线/);
});

test("TC-POOL-138b 换版本：目标版本或任务集为空直接拒绝，不写半套字段", () => {
  const { root } = makeWorkspace();
  const id = addTask(root, "校验空字段");
  const noVersion = reassignTaskVersion(root, id, { version: "  ", collection: "v1.3.7" }, new Date());
  assert.equal(noVersion.ok, false);
  assert.match(String(noVersion.error), /版本号不能为空/);
  const noCollection = reassignTaskVersion(root, id, { version: "v1.3.7", collection: "" }, new Date());
  assert.equal(noCollection.ok, false);
  assert.match(String(noCollection.error), /任务集不能为空/);
});

test("TC-POOL-166 池只对规划中任务显示：已推进不再显示裸池名，给「退回规划中」说明", () => {
  const { base, root } = makeWorkspace();
  // 规划中：池就是当前归属，直接显示池名
  const planningId = addTask(root, "规划中的任务");
  const planning = buildTaskDetailView(root, base, planningId);
  const planningBody = planning.view!.content;
  assert.ok(planningBody.includes("**池**：临时池"), `规划中要显示池名：${planningBody}`);
  assert.ok(!planningBody.includes("退回规划中"), "规划中不需要退回落点说明");

  // 已推进：池不代表当前归属，只说明退回落点（避免出现「池=版本池 + 阶段=开发中」的误解）
  addPromotedTask(root, "R-20261201-已推进池", "开发中", { collection: "池口径集" });
  const promoted = buildTaskDetailView(root, base, "R-20261201-已推进池");
  const promotedBody = promoted.view!.content;
  assert.ok(!promotedBody.includes("**池**：版本池"), `已推进任务不该再显示裸池名：${promotedBody}`);
  assert.ok(promotedBody.includes("退回规划中"), `已推进任务要说明池只在退回时生效：${promotedBody}`);

  // 删除确认页同一口径
  const confirm = buildDeleteConfirmView(root, base, "R-20261201-已推进池");
  assert.ok(confirm.view!.content.includes("退回规划中"), confirm.view!.content);

  // 池字段已被清空的已推进任务（2026-12-06 收尾迁移后的常态）：不能显示「退回落点：未入池」
  addPromotedTask(root, "R-20261201-已推进无池", "测试中", { pool: "" });
  const noPoolBody = buildTaskDetailView(root, base, "R-20261201-已推进无池").view!.content;
  assert.ok(noPoolBody.includes("不属于任何池"), noPoolBody);
  assert.ok(noPoolBody.includes("退回规划中时需要重新选池"), noPoolBody);
  assert.ok(!noPoolBody.includes("退回落点：未入池"), noPoolBody);

  // 集内明细行：规划中给池名，已推进给「—」
  const { view } = buildCollectionDetailView(root, "池口径集");
  const rows = (view.items as any[]).filter((item) => item.kind === "task");
  assert.deepEqual(rows.map((row) => row.text), [
    "1. R-20261201-已推进池\n已推进任务 · 开发中 · —",
  ]);
});

test("TC-POOL-167 换池提示：已推进任务改池只在退回规划中时生效", () => {
  const { root } = makeWorkspace();
  // 规划中换池：不需要额外说明
  const planningId = addTask(root, "规划中换池");
  assert.equal(moveTaskToPool(root, planningId, "版本池").note, "");

  // 已推进换池：必须回一句「只在退回规划中时生效」
  addPromotedTask(root, "R-20261201-已推进换池", "测试中");
  const promoted = moveTaskToPool(root, "R-20261201-已推进换池", "临时池");
  assert.equal(promoted.ok, true);
  assert.ok(String(promoted.note).includes("退回规划中"), String(promoted.note));

  // 集内整体换池：分别统计规划中与已推进的条数，好让文案说清楚
  addTask(root, "集内规划中", "混池集");
  addPromotedTask(root, "R-20261201-集内已推进", "开发中", { collection: "混池集", pool: "临时池" });
  const moved = moveCollectionToPool(root, "混池集", "版本池", new Date());
  assert.equal(moved.ok, true);
  assert.equal(moved.moved, 2, "规划中与已推进都要改字段（否则退回时带旧池）");
  assert.equal(moved.promotedMoved, 1, "已推进的单独计数");
});
