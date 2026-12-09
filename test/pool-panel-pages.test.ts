/**
 * 任务池面板「分页 / 表单子视图 / 命令入口」用例（TC-POOL-41/42）。
 * 与 pool-panel.test.ts 分开是为了让两个文件都在 500 行以内（见 Skill file-size）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { buildPoolPanelCard, parsePoolPanelActionValue } from "../src/feishu/pool-cards.ts";

test("TC-POOL-41 分页 / 表单子视图 / 草稿入池 回调解析", () => {
  assert.deepEqual(parsePoolPanelActionValue({ op: "page", page: "versions" }), {
    op: "page",
    page: "versions",
  });
  // 未知页名不报错、回落到任务页：用户点到旧卡（含已删除的概览页）时，看到面板总比看到一片空白好
  assert.deepEqual(parsePoolPanelActionValue({ op: "page", page: "不存在" }), {
    op: "page",
    page: "tasks",
  });
  assert.deepEqual(parsePoolPanelActionValue({ op: "page", page: "overview" }), {
    op: "page",
    page: "tasks",
  });
  assert.deepEqual(parsePoolPanelActionValue({ op: "form", kind: "pool-move" }), {
    op: "form",
    kind: "pool-move",
  });
  assert.deepEqual(parsePoolPanelActionValue({ op: "form", kind: "new-task" }), {
    op: "form",
    kind: "new-task",
  });
  assert.deepEqual(parsePoolPanelActionValue({ op: "form", kind: "stage-owners-clear" }), {
    op: "form",
    kind: "stage-owners-clear",
  });
  assert.equal(parsePoolPanelActionValue({ op: "form", kind: "瞎写" }), undefined);
  assert.deepEqual(parsePoolPanelActionValue({ op: "draft-open" }), { op: "draft-open" });
});

/** 把一张卡里所有按钮的回调值挖出来（折叠面板走 elements，分栏走 columns[].elements） */
function collectActions(card: unknown): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  const walk = (nodes: any[]): void => {
    for (const node of nodes) {
      const value = node?.behaviors?.[0]?.value;
      if (value && typeof value === "object") out.push(value as Record<string, unknown>);
      if (node?.tag === "column_set") {
        for (const col of node.columns ?? []) walk(col.elements ?? []);
      }
      // 一级菜单是折叠面板，按钮全在面板内容里（2026-12-03 改造）
      if (node?.tag === "collapsible_panel") walk(node.elements ?? []);
    }
  };
  walk(((card as any).body?.elements ?? []) as any[]);
  return out;
}

test("TC-POOL-42 面板入口与在用的任务池能力一一对应（含 /stage-owners）", () => {
  const stats = { tempCount: 1, versionCount: 1, collectionCount: 1, looseCount: 0, collections: [{ name: "X" }] };
  const cwd = "/tmp/ws";
  const actions = ["tasks", "versions", "collections", "settings"]
    .flatMap((page) => collectActions(buildPoolPanelCard(stats, { page: page as any, cwd })))
    .map((value) => JSON.stringify(value));
  const want = (value: Record<string, unknown>) => JSON.stringify(value);
  // 斜杠命令 → 面板入口：改命令/改按钮对不上会在这里挂
  // 2026-12-09 口径：池与「推进到版本」入口已从面板移除，只剩
  // 任务页（清单/建/改说明/归集/草稿/同步）、发版页（发版并关闭任务集 + 集清单审查）、任务集页、设置页
  const expectEntries = [
    { op: "list", page: "tasks" }, // 看全部任务
    { op: "draft-open" }, // /pool-add
    { op: "pool-sync" }, // /pool-sync
    { op: "collections" }, // 看任务集
    { op: "versions", cwd }, // 集清单与发版审查
    { op: "help" },
    { op: "form", kind: "new-task" }, // /pool-new
    { op: "form", kind: "pool-edit" }, // /pool-edit
    { op: "form", kind: "task-move" }, // /task-move
    { op: "form", kind: "collection-new" }, // /collection-new
    { op: "form", kind: "collection-rename" }, // /collection-rename
    { op: "form", kind: "collection-delete" }, // /collection-delete
    { op: "form", kind: "version-complete" }, // 发版并关闭任务集
    { op: "form", kind: "stage-owners" }, // /stage-owners
    { op: "form", kind: "stage-owners-clear" }, // /stage-owners 解绑
  ];
  for (const entry of expectEntries) {
    assert.ok(actions.includes(want(entry)), `面板缺少入口：${want(entry)}`);
  }
});

test("TC-POOL-113 一级菜单是折叠面板，只展开当前页，切页不再走回调", () => {
  const stats = { tempCount: 1, versionCount: 1, collectionCount: 1, looseCount: 0, collections: [{ name: "X" }] };
  const elements = (buildPoolPanelCard(stats, { cwd: "/tmp/ws" }) as any).body.elements as any[];
  const json = JSON.stringify(elements);

  // 默认页 = 任务页：任务页专属入口在，已删除的概览页引导语不再出现
  assert.ok(json.includes("看全部任务"), "默认应直接渲染任务页");
  assert.ok(!json.includes("点上面的分组进入"), "概览页已移除");

  // 渲染顺序：统计 → 一级菜单四个折叠面板（当前页展开，内容在面板里）
  assert.equal(elements[0].tag, "markdown", "第一块是统计");
  const panels = elements.filter((el) => el.tag === "collapsible_panel" && String(el.element_id).startsWith("panel_"));
  assert.deepEqual(
    panels.map((el) => el.element_id),
    ["panel_tasks", "panel_versions", "panel_collections", "panel_settings"],
    "一级菜单只有这四项",
  );
  assert.deepEqual(
    panels.map((el) => el.expanded),
    [true, false, false, false],
    "只有当前页展开，其余收起（展开/收起是客户端本地行为，不走回调）",
  );
  assert.ok(String(panels[0].header.title.content).startsWith("**任务** · "), "标题带分组名与用途");

  // 切到别的页同样成立：展开项跟着走，标题跟着变
  for (const [page, index, label] of [
    ["versions", 1, "发版"],
    ["collections", 2, "任务集"],
    ["settings", 3, "设置"],
  ] as const) {
    const other = (buildPoolPanelCard(stats, { page, cwd: "/tmp/ws" }) as any).body.elements as any[];
    const otherPanels = other.filter((el) => el.tag === "collapsible_panel" && String(el.element_id).startsWith("panel_"));
    assert.equal(otherPanels[index].element_id, `panel_${page}`, `${page} 面板位置固定`);
    assert.deepEqual(
      otherPanels.map((el) => el.expanded),
      [0, 1, 2, 3].map((i) => i === index),
      `${page} 页只展开自己那一块`,
    );
    assert.ok(
      String(otherPanels[index].header.title.content).startsWith(`**${label}** · `),
      `${page} 页标题应跟着切`,
    );
  }
});
