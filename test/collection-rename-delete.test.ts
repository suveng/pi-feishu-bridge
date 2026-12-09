/**
 * 任务集改名 / 删集的批量编排用例（TC-POOL-146/147/155/157/159）。
 *
 * 为什么单独成一个文件：改名与删集是「批量 + 跨阶段」的组合动作，
 * 一旦写错就会出现「改名顺手把任务推进了」或「删集把任务删了」——
 * 这两类错都要靠逐字段断言才看得见。
 *
 * 2026-12-09 口径：改名/删集只动归属字段（collection、version），不动阶段、不动目录、不删群。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyCollectionDelete, applyCollectionRename } from "../src/feishu/collection-provision.ts";
import type { CollectionMember } from "../src/feishu/requirement-pool.ts";
import type { FeishuTransport } from "../src/feishu/transport.ts";

type Call = { url: string; method: string; data?: unknown };

const roots: string[] = [];

function makeTransport(calls: Call[]): FeishuTransport {
  return {
    requestApi: async (input: Call) => {
      calls.push({ url: input.url, method: input.method, data: input.data });
      return { code: 0, msg: "success", data: { chat_id: `oc_${calls.length}` } };
    },
    uploadImageResource: async () => "img_key",
    sendText: async () => ({ ok: true }),
    replyText: async () => ({ ok: true }),
    createCard: async () => true,
  } as unknown as FeishuTransport;
}

function makeWorkspace(collections: Array<Record<string, unknown>> = []): { root: string; pool: string } {
  const root = mkdtempSync(join(tmpdir(), "pi-collection-batch-"));
  roots.push(root);
  const pool = join(root, "知识库", "需求池");
  mkdirSync(pool, { recursive: true });
  writeFileSync(join(pool, "任务集.json"), `${JSON.stringify(collections, null, 2)}\n`, "utf8");
  return { root, pool };
}

function addTask(pool: string, stage: string, manifest: Record<string, unknown>): CollectionMember {
  const dir = join(pool, stage, String(manifest.id));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  writeFileSync(join(dir, "01-需求.md"), "# 需求\n", "utf8");
  return {
    id: String(manifest.id),
    dir,
    stage,
    collection: String(manifest.collection ?? ""),
    version: String(manifest.version ?? ""),
  };
}

function readManifest(dir: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Record<string, unknown>;
}

const active = (name: string) => ({ name, created_at: "2026-12-01T00:00:00.000Z", state: "活跃" });

test.after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

test("TC-POOL-146 改名：所有阶段只改 collection，阶段/目录/群都不动", async () => {
  const { root, pool } = makeWorkspace([active("v1.3.7")]);
  const planning = addTask(pool, "规划中", { id: "R-a", name: "甲", stage: "规划中", collection: "v1.3.7", version: "" });
  const analyzing = addTask(pool, "分析中", {
    id: "R-b",
    name: "乙",
    stage: "分析中",
    collection: "v1.3.7",
    version: "",
    group_chat_id: "oc_b",
  });
  const testing = addTask(pool, "测试中", {
    id: "R-c",
    name: "丙",
    stage: "测试中",
    collection: "v1.3.7",
    version: "",
    group_chat_id: "oc_c",
  });
  const calls: Call[] = [];
  const result = await applyCollectionRename({
    transport: makeTransport(calls),
    cwd: root,
    from: "v1.3.7",
    to: "v1.3.8",
    tasks: [planning, analyzing, testing],
  });
  assert.equal(result.ok, true, result.lines.join("\n"));
  // 规划中任务没有被推进（旧口径会搬进分析中）
  assert.equal(readManifest(join(pool, "规划中", "R-a")).collection, "v1.3.8");
  for (const [stage, id, chat] of [
    ["分析中", "R-b", "oc_b"],
    ["测试中", "R-c", "oc_c"],
  ]) {
    const moved = readManifest(join(pool, stage, id));
    assert.equal(moved.collection, "v1.3.8");
    assert.equal(moved.version, "");
    assert.equal(moved.group_chat_id, chat);
  }
  // 改名不发消息、不建群（群名落后是可接受取舍，人工再改）
  assert.equal(calls.length, 0);
});

test("TC-POOL-147 改名到已存在的集：整批拒绝，任务字段一个都不动", async () => {
  const { root, pool } = makeWorkspace([active("v1.3.7"), active("v1.3.8")]);
  const planning = addTask(pool, "规划中", { id: "R-d", name: "丁", stage: "规划中", collection: "v1.3.7", version: "" });
  const result = await applyCollectionRename({
    transport: makeTransport([]),
    cwd: root,
    from: "v1.3.7",
    to: "v1.3.8",
    tasks: [planning],
  });
  assert.equal(result.ok, false);
  assert.ok(result.lines.join("").includes("已存在"), result.lines.join("|"));
  assert.equal(readManifest(join(pool, "规划中", "R-d")).collection, "v1.3.7");
});

test("TC-POOL-155 删集：清归属字段、发群说明，任务本身不删", async () => {
  const { root, pool } = makeWorkspace([active("性能优化")]);
  addTask(pool, "规划中", { id: "R-e", name: "戊", stage: "规划中", collection: "性能优化", version: "" });
  addTask(pool, "已发生产", {
    id: "R-f",
    name: "己",
    stage: "已发生产",
    collection: "性能优化",
    version: "",
    group_chat_id: "oc_f",
  });
  const calls: Call[] = [];
  const result = await applyCollectionDelete({
    transport: makeTransport(calls),
    cwd: root,
    name: "性能优化",
    force: true,
  });
  assert.equal(result.ok, true, result.lines.join("\n"));
  const planning = readManifest(join(pool, "规划中", "R-e"));
  assert.equal(planning.collection, "");
  const released = readManifest(join(pool, "已发生产", "R-f"));
  assert.equal(released.collection, "");
  assert.equal(released.version, "");
  assert.equal(released.group_chat_id, "oc_f");
  // 已发生产那条要发群说明
  assert.ok(calls.some((call) => call.url.endsWith("/open-apis/im/v1/messages")));
});

test("TC-POOL-157 只删空集：集里有任务时拒绝，字段不动", async () => {
  const { root, pool } = makeWorkspace([active("性能优化")]);
  addTask(pool, "规划中", { id: "R-g", name: "庚", stage: "规划中", collection: "性能优化", version: "" });
  const result = await applyCollectionDelete({
    transport: makeTransport([]),
    cwd: root,
    name: "性能优化",
    force: false,
  });
  assert.equal(result.ok, false);
  assert.equal(readManifest(join(pool, "规划中", "R-g")).collection, "性能优化");
});

test("TC-POOL-159 改名目标为空：拒绝，任务字段不动", async () => {
  const { root, pool } = makeWorkspace([active("性能优化")]);
  const planning = addTask(pool, "规划中", { id: "R-h", name: "辛", stage: "规划中", collection: "性能优化", version: "" });
  const result = await applyCollectionRename({
    transport: makeTransport([]),
    cwd: root,
    from: "性能优化",
    to: "  ",
    tasks: [planning],
  });
  assert.equal(result.ok, false);
  assert.equal(readManifest(join(pool, "规划中", "R-h")).collection, "性能优化");
});
