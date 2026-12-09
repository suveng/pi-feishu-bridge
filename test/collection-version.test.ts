/**
 * 归集判定纯函数（TC-POOL-133 / 134 / 158）。
 *
 * 判定层不做任何 IO：这里只喂结构体、只看返回分支。
 * 2026-12-09 口径：任务集只有一种，归集只写归属、不改阶段；
 * 判定顺序是需求口径，任何重排都会让「已关闭的集被写字段」「已发生产被改归属」复活。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  isVersionCollection,
  planCollectionMove,
  type CollectionMoveInput,
} from "../src/feishu/collection-version.ts";

function input(patch: Partial<CollectionMoveInput>): CollectionMoveInput {
  return {
    collection: "",
    currentCollection: "",
    stage: "规划中",
    collectionClosed: false,
    ...patch,
  };
}

test("TC-POOL-133 旧「版本集名」识别仍可调用（仅兼容导出，不再参与判定）", () => {
  assert.equal(isVersionCollection("1.3.7"), true);
  assert.equal(isVersionCollection("v1.3.7"), true);
  assert.equal(isVersionCollection(" 1.3.7 "), true);
  assert.equal(isVersionCollection("V1.3.7"), false);
  assert.equal(isVersionCollection("v1.3"), false);
  assert.equal(isVersionCollection("性能优化"), false);
});

test("TC-POOL-134 五组状态各走唯一分支", () => {
  // 1. 未归集 → 归到普通集：直接写归属
  assert.deepEqual(planCollectionMove(input({ collection: "性能优化" })), {
    kind: "assign",
    collection: "性能优化",
    from: "",
  });

  // 2. 已发生产 → 一律拒绝改归属（哪怕目标就是当前集）
  assert.equal(
    planCollectionMove(input({ collection: "v1.3.7", currentCollection: "v1.3.6", stage: "已发生产" })).kind,
    "reject-released",
  );

  // 3. 目标集已关闭 → 拒绝，哪怕任务还在规划中
  assert.deepEqual(
    planCollectionMove(input({ collection: "v1.3.7", collectionClosed: true, stage: "规划中" })),
    { kind: "reject-closed", collection: "v1.3.7" },
  );

  // 4. 已关闭集优先拒绝：同集成员重归也报错（闭合判定在 noop 之前）
  assert.deepEqual(
    planCollectionMove(input({ collection: "v1.3.7", currentCollection: "v1.3.7", collectionClosed: true })),
    { kind: "reject-closed", collection: "v1.3.7" },
  );

  // 5. 目标与当前一致 → noop（活跃集）
  assert.equal(
    planCollectionMove(input({ collection: "性能优化", currentCollection: "性能优化", stage: "开发中" })).kind,
    "noop",
  );
  assert.equal(planCollectionMove(input({ collection: "", currentCollection: "", stage: "分析中" })).kind, "noop");

  // 6. 目标为空串且当前有集 → 退出任务集（阶段与目录都不动）
  assert.deepEqual(planCollectionMove(input({ collection: "", currentCollection: "性能优化", stage: "测试中" })), {
    kind: "leave",
    from: "性能优化",
  });

  // 7. 换集：从旧集换到新集只写归属，不再有「换版本」这个动作
  assert.deepEqual(
    planCollectionMove(input({ collection: "v1.3.7", currentCollection: "v1.3.6", stage: "分析中" })),
    { kind: "assign", collection: "v1.3.7", from: "v1.3.6" },
  );
});

test("TC-POOL-158 测试中 / 待发布的任务入普通集 → 普通归集，不再有阶段门", () => {
  assert.equal(
    planCollectionMove(input({ collection: "性能优化", currentCollection: "", stage: "测试中" })).kind,
    "assign",
  );
  assert.equal(
    planCollectionMove(input({ collection: "性能优化", currentCollection: "v1.3.6", stage: "待发布" })).kind,
    "assign",
  );
  assert.equal(planCollectionMove(input({ collection: "", currentCollection: "v1.3.6", stage: "待发布" })).kind, "leave");
});
