/**
 * 任务池面板的卡片 UI 原子件（按钮 / 分栏行 / 折叠面板结果区 / 提示条）。
 *
 * 2026-12-03 起面板是 JSON 2.0：2.0 已不支持 `action` 容器（官方原文：「卡片 JSON 2.0 结构
 * 已不支持交互模块相关属性，可直接将按钮放置于 elements 中」），所以一整行按钮用
 * `column_set` + 加权列铺满，而不是 v1 的 `action.actions`。
 */
import {
  NOTICE_ICON,
  taskRowButtons,
  type PoolPanelNotice,
  type PoolPanelView,
  type PoolPanelViewItem,
} from "./pool-panel-types.ts";

/**
 * 结果区正文字符上限：清单/命令说明都是 markdown 单元，整卡有体积限制，
 * 超长就在这里截断并留一句提示，避免整张卡发不出去。
 */
export const MAX_VIEW_CHARS = 3000;

/** 面板按钮：2.0 的回传参数走 behaviors，不再有 `action` 容器 */
export function panelButton(
  label: string,
  value: Record<string, unknown>,
  type: "default" | "primary" = "default",
): Record<string, unknown> {
  return {
    tag: "button",
    text: { tag: "plain_text", content: label },
    type,
    behaviors: [{ type: "callback", value }],
  };
}

/**
 * 一行等宽按钮。2.0 没有 `action` 容器，用 column_set + weighted 列铺满整行；
 * 一行放 5 个以上在窄屏会挤，调用方自己分行。
 */
export function buttonRow(buttons: Array<Record<string, unknown>>): Record<string, unknown> {
  return {
    tag: "column_set",
    flex_mode: "flow",
    background_style: "default",
    columns: buttons.map((button) => ({
      tag: "column",
      width: "weighted",
      weight: 1,
      vertical_align: "center",
      elements: [button],
    })),
  };
}

/**
 * 二级卡的「← 返回任务池」行：把同一张卡换回任务池面板（op=back-to-pool，处理在 pool-panel-callbacks）。
 *
 * 必须带 cwd：这些卡的回调在 daemon 进程里跑，`process.cwd()` 不一定是卡片所属工作区。
 * 2026-12-11 黄智样反馈：版本清单 / 发版审查 / 发版确认这几张卡把面板整张替换掉，
 * 又没有回来的入口，用户点进去只能重新发 /pool。
 */
export function backToPoolRow(cwd: string): Record<string, unknown> {
  return buttonRow([panelButton("← 返回任务池", { op: "back-to-pool", cwd })]);
}

/** 一段 markdown（超长截断并留提示，避免整卡超限发不出去） */
function markdownItem(content: string): Record<string, unknown> {
  const text =
    content.length > MAX_VIEW_CHARS
      ? `${content.slice(0, MAX_VIEW_CHARS)}\n\n> 内容过长已截断，完整结果请用对应的斜杠命令查看。`
      : content;
  return { tag: "markdown", content: text || "（暂无内容）" };
}

/**
 * 一行任务：标题文字在左列，操作按钮在右列**同一行**（按钮回传里带任务ID）。
 *
 * 2026-12-04 黄智样反馈「删除和推进到版本按钮没了，而且操作按钮要和任务标题同一行」：
 * 按钮回到行内。但飞书卡片 2.0 单卡**元素**上限 200，超了直接拒发
 * （`code 230099 · ErrCode 11310 · element exceeds the limit`）。这个行结构
 * （column_set + 两列 + 文字 + 3 个按钮）一行 7 个元素，所以每页条数由
 * `LIST_PAGE_SIZE` / `MAX_COLLECTION_ROWS` 压死（5 条/页），保证整卡留出余量。
 */
function taskItemRow(item: Extract<PoolPanelViewItem, { kind: "task" }>): Record<string, unknown> {
  // 兜底按钮：调用方没给 stage，只回退成「详情」（移集/推进/删除要按阶段判定，不能瞎给）
  const buttons = item.buttons ?? taskRowButtons(item.id, "");
  return {
    tag: "column_set",
    flex_mode: "none",
    background_style: "default",
    columns: [
      {
        tag: "column",
        width: "weighted",
        weight: 5,
        vertical_align: "center",
        elements: [markdownItem(item.text)],
      },
      {
        tag: "column",
        width: "auto",
        vertical_align: "center",
        elements: buttons.map((button) => panelButton(button.label, button.action)),
      },
    ],
  };
}

/** 结构化内容 → 卡片元素（文本 / 任务行 / 按钮排） */
function viewItemElements(items: PoolPanelViewItem[]): Array<Record<string, unknown>> {
  return items.map((item) => {
    if (item.kind === "text") return markdownItem(item.content);
    if (item.kind === "buttons") return buttonRow(item.buttons.map((b) => panelButton(b.label, b.action)));
    return taskItemRow(item);
  });
}

/** 结果区：默认展开的折叠面板，用户可收起把表单让回视口 */
export function viewPanel(view: PoolPanelView): Record<string, unknown> {
  // content 与 items 同时存在时**两样都要渲染**：以前二选一，
  // 凡是「说明文字 + 按钮行」的视图（如删集确认页）说明就被整段吞掉了。
  const elements: Record<string, unknown>[] = [];
  if (view.content) elements.push(markdownItem(view.content));
  if (view.items && view.items.length > 0) elements.push(...viewItemElements(view.items));
  if (elements.length === 0) elements.push(markdownItem("（没有内容）"));
  return {
    tag: "collapsible_panel",
    element_id: "pool_panel_view",
    expanded: true,
    header: {
      title: { tag: "plain_text", content: view.title },
      vertical_align: "center",
      icon_position: "right",
      icon_expanded_angle: -180,
    },
    elements,
  };
}

/**
 * 一次性结果提示条。
 * 不用 `notice` 组件：它属于「展示组件」，2.0 下属性校验比 1.0 严，写错整卡发不出去；
 * markdown + emoji 在两种结构里都安全。
 */
export function noticeElement(notice: PoolPanelNotice): Record<string, unknown> {
  return { tag: "markdown", content: `${NOTICE_ICON[notice.level]} ${notice.content}` };
}
