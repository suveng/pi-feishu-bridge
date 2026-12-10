/**
 * 版本任务清单（release-tasks）用例。
 *
 * 覆盖 TC-F-RELEASE-002-18（归属两条口径 + 未归属只算未上线四阶段）、
 * -19（完成判据：阻塞 + 已发生产不阻塞）、-37（悬空待发布也阻塞）、-42（未归属不进 pendingNeeds）、
 * -49（空版本不能完成）。
 * 夹具一次性造 8 条，⑥⑦⑧ 三条专门覆盖「容易被误算进版本」的边角。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  canCompleteVersion,
  normalizeVersion,
  notReleased,
  pendingNeeds,
  unassignedPending,
  versionTasks,
} from "../src/feishu/release-tasks.ts";
import { backfillVersion } from "../scripts/backfill_version.ts";

const roots: string[] = [];

test.after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

function makePool(): string {
  const base = mkdtempSync(join(tmpdir(), "pi-release-"));
  roots.push(base);
  const root = join(base, "需求池");
  for (const stage of ["规划中", "分析中", "开发中", "测试中", "待发布", "已发生产"]) {
    mkdirSync(join(root, stage), { recursive: true });
  }
  // 任务集：v1.3.6（版本池，名字就是版本号）、测试集（临时池）、v1.3（形态不符）
  writeFileSync(
    join(root, "任务集.json"),
    JSON.stringify([
      { name: "v1.3.6", pool: "版本池", created_at: "2026-12-01T00:00:00.000Z" },
      { name: "测试集", pool: "临时池", created_at: "2026-12-01T00:00:00.000Z" },
      { name: "v1.3", pool: "版本池", created_at: "2026-12-01T00:00:00.000Z" },
    ]),
    "utf8",
  );
  return root;
}

/** 造一条需求：只写会被 release-tasks 读的字段 */
function addNeed(root: string, stage: string, id: string, extra: Record<string, unknown> = {}): void {
  const dir = join(root, stage, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ id, name: `需求${id}`, stage, ...extra }), "utf8");
}

/** 8 条夹具：①~⑧ 对应评审要求的两条归属口径与四类「不该算进来」 */
function seed(): string {
  const root = makePool();
  addNeed(root, "待发布", "R-A", { version: "1.3.6" }); // ① version 命中
  addNeed(root, "分析中", "R-B", { version: "v1.3.6" }); // ② v 前缀，归一后命中
  addNeed(root, "待发布", "R-C", { collection: "v1.3.6" }); // ③ 靠版本池任务集命中
  addNeed(root, "待发布", "R-D", { version: "1.4.0" }); // ④ 别的版本 → 未归属
  addNeed(root, "测试中", "R-E"); // ⑤ 什么都没有 → 未归属
  addNeed(root, "待发布", "R-F", { collection: "测试集" }); // ⑥ 临时池的集，不算版本
  addNeed(root, "待发布", "R-G", { collection: "v1.3" }); // ⑦ 形态不符（只有两段），不算版本
  addNeed(root, "已发生产", "R-H", { version: "v1.3.6" }); // ⑧ 已发生产也算版本内
  return root;
}

test("TC-F-RELEASE-002-18 归属两条口径：version 归一 + 版本池任务集，未归属只算未上线四阶段", () => {
  const root = seed();
  const result = versionTasks(root, "v1.3.6");
  assert.deepEqual(
    result.tasks.map((t) => t.id).sort(),
    ["R-A", "R-B", "R-C", "R-H"],
    "①version 命中、②v 前缀归一后命中、③版本池集命中、⑧已发生产也在版本内",
  );
  assert.deepEqual(result.viaCollection, ["v1.3.6"], "命中口径要能追溯是哪个集带进来的");
  assert.deepEqual(
    result.unassigned.map((t) => t.id).sort(),
    ["R-D", "R-E", "R-F", "R-G"],
    "④别的版本 ⑤无归属 ⑥归在测试集 ⑦归在 v1.3：对这个版本而言都算未归属（全局未归属另算，见 unassignedTasks）",
  );
  assert.deepEqual(result.unassignedCounts, { 测试中: 1, 待发布: 3 }, "未归属按阶段计数（单版本明细）；面板顶部「还有 N 条没归到版本」必须用 unassignedSummary，别拿它逐版本累加");
  assert.equal(normalizeVersion(" V1.3.6 "), "1.3.6", "归一要去空白与大小写 v");
});

test("TC-F-RELEASE-002-19 完成判据：有未发生产就不能完成，全部已发生产才算完", () => {
  const root = seed();
  const blocked = canCompleteVersion(root, "1.3.6");
  assert.equal(blocked.ok, false, "R-A/R-B/R-C 还没发生产 → 不能完成");
  assert.deepEqual(
    blocked.blockers.map((t) => t.id).sort(),
    ["R-A", "R-B", "R-C"],
    // R-D 是 1.4.0 的待发布：属于别的版本，不该把 1.3.6 挡死（旧口径会，属 bug）
    // R-F / R-G 归在「测试集」「v1.3」里：2026-12-10 起非版本号形态的集也参与发版，
    // 它们由自己那一行追踪，不再算「悬空待发布」（只有全局未归属才阻塞）
  );
  assert.deepEqual(notReleased(blocked.result).map((t) => t.id).sort(), ["R-A", "R-B", "R-C"]);

  // 把三条都推到已发生产，且没有悬空的待发布 → 可完成
  const doneRoot = makePool();
  addNeed(doneRoot, "已发生产", "R-A", { version: "1.3.6" });
  addNeed(doneRoot, "已发生产", "R-B", { version: "v1.3.6" });
  addNeed(doneRoot, "已发生产", "R-C", { collection: "v1.3.6" });
  const pass = canCompleteVersion(doneRoot, "1.3.6");
  assert.equal(pass.ok, true);
  assert.deepEqual(pass.blockers, [], "已发生产不阻塞");
});

test("TC-F-RELEASE-002-37 未归属的「待发布」也算完成阻塞（不归任何版本却等着发）", () => {
  const root = makePool();
  addNeed(root, "已发生产", "R-A", { version: "1.3.6" });
  addNeed(root, "待发布", "R-ORPHAN"); // 谁都不认识，但确实等着发
  const check = canCompleteVersion(root, "1.3.6");
  assert.equal(check.ok, false, "悬空待发布不阻塞的话，版本会把一条漏发版的需求关掉");
  assert.deepEqual(check.blockers.map((t) => t.id), ["R-ORPHAN"]);
  assert.deepEqual(unassignedPending(check.result).map((t) => t.id), ["R-ORPHAN"]);

  addNeed(root, "已发生产", "R-A2", { version: "1.3.6" });
  const onlyReleasedRoot = makePool();
  addNeed(onlyReleasedRoot, "已发生产", "R-A", { version: "1.3.6" });
  addNeed(onlyReleasedRoot, "测试中", "R-T"); // 未上线但不是待发布：不阻塞
  assert.equal(canCompleteVersion(onlyReleasedRoot, "1.3.6").ok, true, "只在测试中的未归属需求不阻塞完成");
});

test("TC-F-RELEASE-002-49 版本内一条都没有时不能完成（空版本要靠 --force）", () => {
  const root = makePool();
  addNeed(root, "已发生产", "R-OTHER", { version: "1.4.0" });
  const check = canCompleteVersion(root, "1.3.6");
  assert.equal(check.ok, false, "0 条需求的版本不能直接关：多半是版本号写错了");
  assert.deepEqual(check.blockers, []);
});

test("TC-F-RELEASE-002-33 存量补版本：预演不落盘、实写只补待发布，且先备份", () => {
  const root = makePool();
  addNeed(root, "待发布", "R-NO-VERSION", { collection: "v1.3.6" });
  addNeed(root, "待发布", "R-HAS-VERSION", { version: "1.4.0" });
  addNeed(root, "测试中", "R-IN-TEST");
  const ids = ["R-NO-VERSION", "R-HAS-VERSION", "R-IN-TEST", "R-MISSING"];

  const dry = backfillVersion(root, { ids, version: "1.3.6" });
  assert.equal(dry.rows.filter((row) => row.changed).length, 1, "预演只报告会改哪条");
  assert.equal(dry.backedUpTo, undefined, "预演不备份（没写盘就不用备份）");
  assert.equal(manifestVersion(root, "待发布/R-NO-VERSION"), "", "预演绝不能落盘");

  const applied = backfillVersion(root, {
    ids,
    version: "1.3.6",
    apply: true,
    now: new Date("2026-12-02T12:00:00.000Z"),
  });
  assert.ok(applied.backedUpTo, "实写必须先备份");
  assert.equal(manifestVersion(root, "待发布/R-NO-VERSION"), "1.3.6");
  assert.equal(manifestVersion(root, "待发布/R-HAS-VERSION"), "1.4.0", "已有版本不许覆盖");
  assert.equal(manifestVersion(root, "测试中/R-IN-TEST"), "", "非待发布跳过：推进时会自己写");
  const notes = applied.rows.map((row) => row.note ?? "").join(" | ");
  assert.match(notes, /已有版本/, "报告要写清为什么没改");
  assert.match(notes, /不是待发布/);
  assert.match(notes, /都没有这条需求/, "缺失条目只提示，不报错");
});

/** 读某条需求 manifest 的 version（没有就是空串） */
function manifestVersion(root: string, rel: string): string {
  const raw = JSON.parse(readFileSync(join(root, rel, "manifest.json"), "utf8")) as Record<string, unknown>;
  return typeof raw.version === "string" ? raw.version : "";
}

test("TC-F-RELEASE-002-42 未归属的待发布不进 pendingNeeds，只作为「另有 N 条未归属」出现", () => {
  const root = makePool();
  addNeed(root, "已发生产", "R-OK", { version: "1.3.6" });
  addNeed(root, "测试中", "R-T"); // 未归属、未上线
  addNeed(root, "待发布", "R-F"); // 未归属、待发布 —— 完成时也要拦
  const result = versionTasks(root, "1.3.6");
  assert.deepEqual(pendingNeeds(result), [], "版本内没有待发布需求，不能把未归属的算进来");
  assert.deepEqual(
    unassignedPending(result).map((task) => task.id),
    ["R-F"],
    "未归属的待发布单独统计，用来给「另有 N 条未归属」的提示",
  );
  assert.deepEqual(Object.keys(result.unassignedCounts).sort(), ["待发布", "测试中"]);
});
