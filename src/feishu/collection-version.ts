/**
 * 任务集归集的纯判定层（2026-12-09 口径：任务集与版本统一）。
 *
 * 只回答「这条任务归到目标集时该做什么」，不读盘、不建群、不写字段 —— 执行层在
 * `collection-provision.ts`。判定必须零 IO：分支单测都要零依赖跑，
 * 否则每个分支都得造需求池目录与飞书桩，覆盖不全时线上会走错分支。
 *
 * 口径（用户 2026-12-09 定）：
 * - **归集不改阶段**：入集 / 换集 / 退出集只写 `manifest.collection`，阶段只由
 *   「新建需求 / 推进开发 / 推进测试 / 发版」这些关键操作改；
 * - 已发生产不允许补录归属（保持旧口径，避免历史任务被拉进新批次播报）；
 * - 已关闭的集不能再收成员；
 * - 同名即无事可做，不重复写盘、不重复建群。
 */
/**
 * 版本号形态：允许 `1.3.7` / `v1.3.7`；`v1.3`、`2026.11`、`V1.3.7`（大写 V）都不算。
 * 保留导出是为了兼容尚未退役的调用方（版本登记表迁移期），新代码不应据此判断集类型。
 */
export const VERSION_NAME_PATTERN = /^v?\d+\.\d+\.\d+$/;

/** 集名是版本号形态（历史兼容用；2026-12-09 起集不再分类型） */
export function isVersionCollection(name: string): boolean {
  return VERSION_NAME_PATTERN.test(name.trim());
}

/** 归集判定的输入：调用方先读盘，把现状摊平传进来 */
export type CollectionMoveInput = {
  /** 目标集名，空串 = 退回未归集 */
  collection: string;
  /** 任务当前集名 */
  currentCollection: string;
  /** 规划中 / 分析中 / 开发中 / 测试中 / 待发布 / 已发生产 */
  stage: string;
  /** 目标集登记为已关闭（目标为空时忽略） */
  collectionClosed: boolean;
};

export type CollectionMovePlan =
  | { kind: "assign"; collection: string; from: string }
  | { kind: "leave"; from: string }
  | { kind: "noop"; collection: string }
  | { kind: "reject-closed"; collection: string }
  | { kind: "reject-released"; collection: string };

export function planCollectionMove(input: CollectionMoveInput): CollectionMovePlan {
  const target = input.collection.trim();
  const from = input.currentCollection.trim();
  const stage = input.stage.trim();

  // 已发生产只读：不补录、不改归属（存量 500+ 条历史任务不能被拉进新批次）
  if (stage === "已发生产") return { kind: "reject-released", collection: target || from };
  if (!target) {
    return from ? { kind: "leave", from } : { kind: "noop", collection: "" };
  }
  if (input.collectionClosed) return { kind: "reject-closed", collection: target };
  if (from === target) return { kind: "noop", collection: target };
  return { kind: "assign", collection: target, from };
}
