/**
 * 「发版并关闭任务集」预检与蓝图用例（纯函数 + 假 git，不跑任何命令、不碰真库）。
 *
 * 覆盖的判据顺序：集存在 → 阻塞阶段 → 空集 → ends 缺失 / 未知 → 分支 → 工作区脏 → 只有 proto；
 * 以及端收敛（官网双端、proto 不算端）与发版窗口。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildProdReleasePlan,
  isReleaseWindow,
  resolveTargets,
  unknownEnds,
  type GitRunner,
} from "../src/feishu/prod-release-plan.ts";

const roots: string[] = [];

test.after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

const STAGES = ["规划中", "分析中", "开发中", "测试中", "待发布", "已发生产"];
const COLLECTION = "v1.3.7";

/** 造一个最小工作区：`<base>/知识库/需求池/<阶段>`，cwd 传 base */
function makeWorkspace(collections: string[] = [COLLECTION]): string {
  const base = mkdtempSync(join(tmpdir(), "pi-prod-release-"));
  roots.push(base);
  const pool = join(base, "知识库", "需求池");
  for (const stage of STAGES) mkdirSync(join(pool, stage), { recursive: true });
  writeFileSync(
    join(pool, "任务集.json"),
    JSON.stringify(collections.map((name) => ({ name, created_at: "2026-12-01T00:00:00.000Z" }))),
    "utf8",
  );
  return base;
}

function addNeed(
  base: string,
  stage: string,
  id: string,
  options: { ends?: string[]; collection?: string } = {},
): void {
  const dir = join(base, "知识库", "需求池", stage, id);
  mkdirSync(dir, { recursive: true });
  const manifest: Record<string, unknown> = {
    id,
    name: `需求${id}`,
    stage,
    collection: options.collection ?? COLLECTION,
  };
  if (options.ends) manifest.ends = options.ends;
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest), "utf8");
}

type GitState = { branch?: string; dirty?: string; tag?: string; migrations?: string; head?: string };

function fakeGit(state: GitState = {}): GitRunner {
  const branch = state.branch ?? "main";
  const tag = state.tag ?? "prod/rust_server-20261208";
  return (args) => {
    const [first, second] = args;
    if (first === "rev-parse" && second === "HEAD") return state.head ?? "abcdef1234567890";
    if (first === "rev-parse" && second === "--abbrev-ref") return branch;
    if (first === "status") return state.dirty ?? "";
    if (first === "describe") {
      if (!tag) throw new Error("No names found");
      return tag;
    }
    if (first === "diff") return state.migrations ?? "";
    return "";
  };
}

test("端收敛：顺序固定、官网展开双端、proto 不算端", () => {
  const targets = resolveTargets(["Flutter", "proto", "官网", "Rust"]);
  assert.deepEqual(
    targets.map((t) => t.key),
    ["rust_server", "quasar-offical-web", "senlan-official-web", "flutter"],
  );
  // 顺序与 TARGET_ORDER 一致：rust_server 在官网之前、flutter 最后
  assert.deepEqual(resolveTargets(["proto"]), []);
  assert.deepEqual(unknownEnds(["Rust", "Server", "外管"]), ["Server"]);
});

test("发版窗口：周末或 12:00 前算窗口内", () => {
  assert.equal(isReleaseWindow(new Date("2026-12-12T15:00:00")), true); // 周六
  assert.equal(isReleaseWindow(new Date("2026-12-11T09:30:00")), true); // 周五上午
  assert.equal(isReleaseWindow(new Date("2026-12-11T15:00:00")), false); // 周五下午
});

test("计划通过：待发布成员 + main + 干净工作区", () => {
  const base = makeWorkspace();
  addNeed(base, "待发布", "R-1", { ends: ["Rust", "Quasar"] });
  addNeed(base, "待发布", "R-2", { ends: ["H5"] });
  const plan = buildProdReleasePlan({
    cwd: base,
    collection: COLLECTION,
    git: fakeGit({ migrations: "rust_server/migrations/600_add_x.sql\n" }),
  });
  assert.equal(plan.ok, true, plan.reasons.join("；"));
  assert.deepEqual(plan.targets.map((t) => t.key), ["rust_server", "quasar", "quasar_h5"]);
  assert.equal(plan.tasks.length, 2);
  assert.deepEqual(plan.tasks.map((t) => t.ends), [["Rust", "Quasar"], ["H5"]]);
  assert.equal(plan.estimateMinutes, 10 + 6 + 6);
  assert.deepEqual(plan.migrations, ["rust_server/migrations/600_add_x.sql"]);
  assert.equal(plan.migrationsBase, "prod/rust_server-20261208");
  assert.equal(plan.repoRoot, base);
});

test("阻塞阶段（开发中）拦下，并说清状态", () => {
  const base = makeWorkspace();
  addNeed(base, "待发布", "R-1", { ends: ["Rust"] });
  addNeed(base, "开发中", "R-2", { ends: ["Rust"] });
  const plan = buildProdReleasePlan({ cwd: base, collection: COLLECTION, git: fakeGit() });
  assert.equal(plan.ok, false);
  assert.ok(plan.reasons.some((r) => r.includes("开发中")), plan.reasons.join("；"));
  assert.equal(plan.blockers.length, 1);
});

test("ends 缺失 / 未知端名分别拦下", () => {
  const base = makeWorkspace();
  addNeed(base, "待发布", "R-1");
  const missing = buildProdReleasePlan({ cwd: base, collection: COLLECTION, git: fakeGit() });
  assert.equal(missing.ok, false);
  assert.ok(missing.reasons.some((r) => r.includes("没有声明涉及端")), missing.reasons.join("；"));

  const base2 = makeWorkspace();
  addNeed(base2, "待发布", "R-2", { ends: ["Server"] });
  const unknown = buildProdReleasePlan({ cwd: base2, collection: COLLECTION, git: fakeGit() });
  assert.equal(unknown.ok, false);
  assert.ok(unknown.reasons.some((r) => r.includes("无法识别")), unknown.reasons.join("；"));
});

test("非 main 分支与脏工作区都拦下", () => {
  const base = makeWorkspace();
  addNeed(base, "待发布", "R-1", { ends: ["Rust"] });
  const offMain = buildProdReleasePlan({ cwd: base, collection: COLLECTION, git: fakeGit({ branch: "feat/x" }) });
  assert.ok(offMain.reasons.some((r) => r.includes("只允许在 main")), offMain.reasons.join("；"));

  const dirty = buildProdReleasePlan({
    cwd: base,
    collection: COLLECTION,
    git: fakeGit({ dirty: " M quasar/src/a.js\n" }),
  });
  assert.ok(dirty.reasons.some((r) => r.includes("未提交改动")), dirty.reasons.join("；"));
  assert.deepEqual(dirty.dirty, ["M quasar/src/a.js"]);
});

test("集未登记 / 空集 / 只有 proto 三件事分开说", () => {
  const base = makeWorkspace(["别的集"]);
  addNeed(base, "待发布", "R-1", { ends: ["Rust"] });
  const missingCollection = buildProdReleasePlan({ cwd: base, collection: COLLECTION, git: fakeGit() });
  assert.ok(missingCollection.reasons.some((r) => r.includes("没有登记过任务集")), missingCollection.reasons.join("；"));

  const empty = makeWorkspace();
  const emptyPlan = buildProdReleasePlan({ cwd: empty, collection: COLLECTION, git: fakeGit() });
  assert.ok(emptyPlan.reasons.some((r) => r.includes("没有任务")), emptyPlan.reasons.join("；"));

  const protoOnly = makeWorkspace();
  addNeed(protoOnly, "待发布", "R-3", { ends: ["proto"] });
  const protoPlan = buildProdReleasePlan({ cwd: protoOnly, collection: COLLECTION, git: fakeGit() });
  assert.ok(protoPlan.reasons.some((r) => r.includes("只有 proto")), protoPlan.reasons.join("；"));
});

test("读不到生产 tag 时不冒充「无迁移」：migrationsBase 为空", () => {
  const base = makeWorkspace();
  addNeed(base, "待发布", "R-1", { ends: ["Rust"] });
  const plan = buildProdReleasePlan({ cwd: base, collection: COLLECTION, git: fakeGit({ tag: "" }) });
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.migrations, []);
  assert.equal(plan.migrationsBase, "");
});
