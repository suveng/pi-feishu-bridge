/**
 * 任务集「并入另一个集」的用例（TC-POOL-180~186）。
 *
 * 为什么要有合并：已发生产任务的归集一律 reject-released，同一个版本被写成
 * 「v1.3.6 / 1.3.6」两批时，删集会把已上线任务变成永久未归集，改名又只能改一个字面量 ——
 * 2026-12-10 黄智样点「删除任务集 v1.3.6」删不掉，就是撞在这个缺口上。
 *
 * 全部走真实文件系统（临时目录）+ 假 transport：断言集合记录、manifest 字段与发群次数。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyCollectionMerge } from "../src/feishu/collection-provision.ts";
import { readCollections } from "../src/feishu/collections.ts";
import { mergeCollection, parsePoolCommand } from "../src/feishu/requirement-pool.ts";
import { buildArgFormCommand, buildArgFormElements } from "../src/feishu/arg-forms.ts";
import { buildCollectionDeleteConfirmView, buildCollectionDetailView } from "../src/feishu/pool-task-views.ts";
import type { FeishuTransport } from "../src/feishu/transport.ts";

type Call = { url: string; method: string; data?: unknown };

function makeTransport(calls: Call[]): FeishuTransport {
  return {
    requestApi: async (input: Call) => {
      calls.push({ url: input.url, method: input.method, data: input.data });
      return { code: 0, msg: "success", data: { message_id: "om_1" } };
    },
    uploadImageResource: async () => "img_key",
    sendText: async () => ({ ok: true }),
    replyText: async () => ({ ok: true }),
    createCard: async () => true,
  } as unknown as FeishuTransport;
}

const roots: string[] = [];

function makeWorkspace(collections: Array<Record<string, unknown>>): { root: string; pool: string } {
  const root = mkdtempSync(join(tmpdir(), "pi-collection-merge-"));
  roots.push(root);
  const pool = join(root, "知识库", "需求池");
  mkdirSync(pool, { recursive: true });
  writeFileSync(join(pool, "任务集.json"), `${JSON.stringify(collections, null, 2)}\n`, "utf8");
  return { root, pool };
}

function addTask(pool: string, stage: string, manifest: Record<string, unknown>): string {
  const dir = join(pool, stage, String(manifest.id));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return dir;
}

function manifestOf(dir: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Record<string, unknown>;
}

function collectionNames(pool: string): string[] {
  return readCollections(pool).map((record) => record.name);
}

test.after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

test("TC-POOL-180 合并把含已发生产成员的源集并进目标集：字段改到目标、源集记录移除", async () => {
  const { root, pool } = makeWorkspace([
    { name: "v1.3.6", created_at: "2026-12-02T01:35:56.000Z", state: "活跃" },
    { name: "1.3.6", created_at: "2026-12-06T14:24:22.000Z", state: "活跃" },
  ]);
  const released = addTask(pool, "已发生产", {
    id: "R-20261201-a",
    name: "甲",
    stage: "已发生产",
    collection: "v1.3.6",
    version: "v1.3.6",
    group_chat_id: "",
  });
  const analysis = addTask(pool, "分析中", {
    id: "R-20261206-b",
    name: "乙",
    stage: "分析中",
    collection: "v1.3.6",
    version: "v1.3.6",
  });
  const calls: Call[] = [];
  const merged = await applyCollectionMerge({
    transport: makeTransport(calls),
    cwd: root,
    from: "v1.3.6",
    to: "1.3.6",
  });

  assert.equal(merged.ok, true, merged.lines.join("\n"));
  // 已发生产成员也要改：它没有任何别的入口能归集
  assert.equal(manifestOf(released).collection, "1.3.6");
  assert.equal(manifestOf(released).stage, "已发生产", "合并不许动阶段");
  assert.equal(manifestOf(analysis).collection, "1.3.6");
  // version 已退役：合并时一并清空，免得老判断把任务算进另一个批次
  assert.equal(manifestOf(released).version, "");
  assert.equal(manifestOf(analysis).version, "");
  // 源集记录移除、目标集保留
  assert.deepEqual(collectionNames(pool).sort(), ["1.3.6"]);
  assert.match(merged.lines[0], /并入/);
});

test("TC-POOL-181 源集与目标集相同直接报错，不动任何文件", () => {
  const { pool } = makeWorkspace([{ name: "1.3.6", created_at: "2026-12-06T14:24:22.000Z", state: "活跃" }]);
  const dir = addTask(pool, "已发生产", { id: "R-20261201-a", name: "甲", collection: "1.3.6", version: "v1.3.6" });
  const merged = mergeCollection(pool, "1.3.6", "1.3.6", new Date());
  assert.equal(merged.ok, false);
  assert.match(merged.error ?? "", /相同/);
  assert.equal(manifestOf(dir).collection, "1.3.6");
});

test("TC-POOL-182 目标集已关闭时拒绝合并，成员字段一个都不改", () => {
  const { pool } = makeWorkspace([
    { name: "v1.3.6", created_at: "2026-12-02T01:35:56.000Z", state: "活跃" },
    { name: "1.3.6", created_at: "2026-12-06T14:24:22.000Z", state: "已关闭", closed_at: "2026-12-09T00:00:00.000Z" },
  ]);
  const dir = addTask(pool, "已发生产", { id: "R-20261201-a", name: "甲", collection: "v1.3.6", version: "v1.3.6" });
  const merged = mergeCollection(pool, "v1.3.6", "1.3.6", new Date());
  assert.equal(merged.ok, false);
  assert.match(merged.error ?? "", /已关闭/);
  assert.equal(manifestOf(dir).collection, "v1.3.6", "被拒绝时不许留下半截写入");
  assert.deepEqual(collectionNames(pool).sort(), ["1.3.6", "v1.3.6"]);
});

test("TC-POOL-183 源集既不在清单也无任务 → 报找不到；目标集未登记则按成员自动登记", () => {
  const { pool } = makeWorkspace([{ name: "1.3.6", created_at: "2026-12-06T14:24:22.000Z", state: "活跃" }]);
  const missing = mergeCollection(pool, "不存在的集", "1.3.6", new Date());
  assert.equal(missing.ok, false);
  assert.match(missing.error ?? "", /找不到任务集/);

  // 目标集只在任务上出现过（历史数据）：合并要顺手把它登记进清单，否则并完仍然「看不见」
  addTask(pool, "已发生产", { id: "R-20261201-a", name: "甲", collection: "1.3.6", version: "" });
  const merged = mergeCollection(pool, "1.3.6", "1.3.7", new Date());
  assert.equal(merged.ok, true, merged.error);
  assert.deepEqual(collectionNames(pool), ["1.3.7"]);
});

test("TC-POOL-184 命令解析与参数卡片：源集与目标集用 | 分隔，组装回等价命令", () => {
  const parsed = parsePoolCommand("/collection-merge v1.3.6 | 1.3.6");
  assert.deepEqual(parsed, { kind: "collection-merge", from: "v1.3.6", to: "1.3.6" });
  // 不带 | 时必须恰好两段，避免「源集名带空格」被猜错方向
  assert.deepEqual(parsePoolCommand("/collection-merge a b"), { kind: "collection-merge", from: "a", to: "b" });
  assert.equal(parsePoolCommand("/collection-merge a b c"), undefined);
  assert.deepEqual(parsePoolCommand("/collection-merge"), { kind: "form", form: "collection-merge" });

  const elements = buildArgFormElements(
    "collection-merge",
    {
      planning: [],
      promoted: [],
      collections: [{ name: "v1.3.6" }, { name: "1.3.6" }],
      versions: [],
    },
    {},
  );
  assert.ok(elements, "有集可选时要出表单");
  const names = elements.elements.map((item) => item.name).filter((name) => typeof name === "string" && !String(name).startsWith("arg_form_submit"));
  assert.deepEqual(names, ["v1", "v2"], "源集与目标集各一个下拉");
  assert.equal(buildArgFormCommand("collection-merge", { v1: "v1.3.6", v2: "1.3.6" }), "/collection-merge v1.3.6 | 1.3.6");
  assert.equal(buildArgFormCommand("collection-merge", { v1: "v1.3.6" }), undefined);
});

test("TC-POOL-185 删集确认卡按「含已发生产」的成员数判断：不会再给 force:false 却删不掉", () => {
  const { pool } = makeWorkspace([{ name: "v1.3.6", created_at: "2026-12-02T01:35:56.000Z", state: "活跃" }]);
  for (const id of ["R-20261201-a", "R-20261201-b"]) {
    addTask(pool, "已发生产", { id, name: id, collection: "v1.3.6", version: "v1.3.6" });
  }
  const built = buildCollectionDeleteConfirmView(pool, "v1.3.6");
  assert.equal(built.ok, true);
  const buttons = built.view?.items?.[0]?.buttons ?? [];
  const confirm = buttons.find((button) => button.label === "确认删除");
  assert.equal(confirm?.action.force, true, "有已发生产成员时必须带 force=true，否则执行层会拒绝");
  assert.match(built.view?.content ?? "", /2/, "成员数要算上已发生产");
});

test("TC-POOL-186 集详情页不列已发生产成员（2026-12-11 黄智样要求），空态把原因写清楚", () => {
  const { pool } = makeWorkspace([{ name: "v1.3.6", created_at: "2026-12-02T01:35:56.000Z", state: "活跃" }]);
  addTask(pool, "已发生产", { id: "R-20261201-a", name: "甲", collection: "v1.3.6", version: "v1.3.6", stage: "已发生产" });
  const { view } = buildCollectionDetailView(pool, "v1.3.6");
  // 只有已发生产成员时：标题说是 0 条进行中，正文告诉用户它们去哪了，不能只说「没有任务」
  assert.match(view.title, /0 条进行中/);
  assert.match(String(view.content), /1 条任务都已发生产/);

  // 混一条进行中的：只列进行中的，已发生产的不出现在清单里
  addTask(pool, "测试中", { id: "R-20261201-b", name: "乙", collection: "v1.3.6", stage: "测试中" });
  const mixed = buildCollectionDetailView(pool, "v1.3.6").view;
  assert.match(mixed.title, /1 条进行中/);
  const texts = (mixed.items ?? []).map((item) => String((item as { text?: string }).text ?? "")).join("\n");
  assert.match(texts, /R-20261201-b/);
  assert.doesNotMatch(texts, /R-20261201-a/);
  assert.match(texts, /R-20261201-b/);
});
