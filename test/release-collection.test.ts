/**
 * 任务集关闭（release-complete 的集口径）用例，2026-12-09 口径。
 *
 * 覆盖：成员归属只认 collection、阻塞三阶段、归档待办、全上线才关闭、重复关闭幂等补播报。
 * 全部用假 transport，不连飞书。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  collectionBlockers,
  collectionPendingArchive,
  collectionTasks,
} from "../src/feishu/release-tasks.ts";
import {
  completeCollection,
  formatCompleteCollectionReply,
  resetAnnounceChatCache,
} from "../src/feishu/release-complete.ts";
import { findCollection } from "../src/feishu/collections.ts";
import type { FeishuTransport } from "../src/feishu/transport.ts";

const roots: string[] = [];

test.after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

function makePool(): string {
  const base = mkdtempSync(join(tmpdir(), "pi-collection-complete-"));
  roots.push(base);
  const root = join(base, "需求池");
  for (const stage of ["规划中", "分析中", "开发中", "测试中", "待发布", "已发生产"]) {
    mkdirSync(join(root, stage), { recursive: true });
  }
  writeFileSync(
    join(root, "任务集.json"),
    JSON.stringify([{ name: "v1.3.6", created_at: "2026-12-01T00:00:00.000Z", state: "活跃" }]),
    "utf8",
  );
  resetAnnounceChatCache();
  return root;
}

function addNeed(root: string, stage: string, id: string, collection: string, version = ""): void {
  const dir = join(root, stage, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify({ id, name: `需求${id}`, stage, collection, version }),
    "utf8",
  );
}

function fakeTransport(options: { failMessages?: boolean; noOpsGroup?: boolean } = {}) {
  const sent: Array<{ chatId: string; text: string }> = [];
  const pages = options.noOpsGroup ? [] : [{ items: [{ chat_id: "oc_ops", name: "运营&项目沟通群" }] }];
  const transport = {
    async requestApi(req: { url: string; method?: string; params?: Record<string, unknown>; data?: Record<string, unknown> }) {
      if (req.url === "/open-apis/im/v1/messages") {
        if (options.failMessages) throw new Error("HTTP 400: chat not found");
        sent.push({
          chatId: String(req.data?.receive_id ?? ""),
          text: String(JSON.parse(String(req.data?.content ?? "{}")).text ?? ""),
        });
        return { code: 0, data: { message_id: "om_test" } };
      }
      if (req.url === "/open-apis/im/v1/chats") {
        return { code: 0, data: { items: pages[0]?.items ?? [], has_more: false } };
      }
      return { code: 0 };
    },
  } as unknown as FeishuTransport;
  return { transport, sent };
}

test("TC-POOL-130 集成员只认 collection：manifest.version 不再参与归属", () => {
  const root = makePool();
  addNeed(root, "开发中", "R-1", "v1.3.6");
  addNeed(root, "规划中", "R-2", "", "v1.3.6");
  addNeed(root, "测试中", "R-3", "别的集");

  const result = collectionTasks(root, "v1.3.6");
  assert.deepEqual(result.tasks.map((t) => t.id), ["R-1"]);
});

test("TC-POOL-131 阻塞三阶段 vs 归档两阶段分开统计", () => {
  const root = makePool();
  addNeed(root, "规划中", "R-a", "v1.3.6");
  addNeed(root, "分析中", "R-b", "v1.3.6");
  addNeed(root, "开发中", "R-c", "v1.3.6");
  addNeed(root, "测试中", "R-d", "v1.3.6");
  addNeed(root, "待发布", "R-e", "v1.3.6");
  addNeed(root, "已发生产", "R-f", "v1.3.6");

  assert.deepEqual(collectionBlockers(root, "v1.3.6").map((t) => t.id), ["R-a", "R-b", "R-c"]);
  assert.deepEqual(collectionPendingArchive(root, "v1.3.6").map((t) => t.id), ["R-d", "R-e"]);
});

test("TC-POOL-132 有阻塞成员时拒绝关闭，集仍是活跃", async () => {
  const root = makePool();
  addNeed(root, "开发中", "R-c", "v1.3.6");
  const { transport, sent } = fakeTransport();

  const result = await completeCollection({
    transport,
    poolRoot: root,
    collection: "v1.3.6",
    operatorName: "黄智样",
  });

  assert.equal(result.ok, false);
  assert.deepEqual(result.blockers?.map((t) => t.id), ["R-c"]);
  assert.equal(sent.length, 0);
  assert.equal(findCollection(root, "v1.3.6")?.state, "活跃");
  assert.match(formatCompleteCollectionReply(result, "v1.3.6"), /等集内任务全部发生产后再关闭/);
});

test("TC-POOL-133 只有测试中 / 待发布时提示先归档，不关闭", async () => {
  const root = makePool();
  addNeed(root, "测试中", "R-d", "v1.3.6");
  addNeed(root, "待发布", "R-e", "v1.3.6");
  const { transport } = fakeTransport();

  const result = await completeCollection({ transport, poolRoot: root, collection: "v1.3.6" });

  assert.equal(result.ok, false);
  assert.deepEqual(result.pendingArchive?.map((t) => t.id), ["R-d", "R-e"]);
  assert.equal(findCollection(root, "v1.3.6")?.state, "活跃");
  assert.match(formatCompleteCollectionReply(result, "v1.3.6"), /先跑发版归档/);
});

test("TC-POOL-134 成员全部已发生产 → 冻结集并播报集名", async () => {
  const root = makePool();
  addNeed(root, "已发生产", "R-1", "v1.3.6");
  addNeed(root, "已发生产", "R-2", "v1.3.6");
  const { transport, sent } = fakeTransport();

  const result = await completeCollection({
    transport,
    poolRoot: root,
    collection: "v1.3.6",
    operatorOpenId: "ou_1",
    operatorName: "黄智样",
  });

  assert.equal(result.ok, true);
  assert.equal(result.total, 2);
  const record = findCollection(root, "v1.3.6");
  assert.equal(record?.state, "已关闭");
  assert.equal(record?.closed_by_name, "黄智样");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].chatId, "oc_ops");
  assert.match(sent[0].text, /任务集「v1\.3\.6」已关闭/);
  assert.match(sent[0].text, /需求R-1/);
});

test("TC-POOL-135 重复关闭：幂等成功并补发播报", async () => {
  const root = makePool();
  addNeed(root, "已发生产", "R-1", "v1.3.6");
  const first = fakeTransport();
  await completeCollection({ transport: first.transport, poolRoot: root, collection: "v1.3.6" });

  const second = fakeTransport({ noOpsGroup: true });
  const result = await completeCollection({ transport: second.transport, poolRoot: root, collection: "v1.3.6" });

  assert.equal(result.ok, true);
  assert.equal(result.already, true);
  assert.match(formatCompleteCollectionReply(result, "v1.3.6"), /已经是关闭状态/);
});

test("TC-POOL-136 没登记过的集直接报错，不会凭空建集", async () => {
  const root = makePool();
  const { transport } = fakeTransport();
  const result = await completeCollection({ transport, poolRoot: root, collection: "v9.9.9" });
  assert.equal(result.ok, false);
  assert.match(String(result.error), /没有登记过任务集/);
  assert.equal(findCollection(root, "v9.9.9"), undefined);
});
