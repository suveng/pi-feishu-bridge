/**
 * 面板里的「详情类」视图：单任务详情、集内任务明细、回收站、删除确认。
 *
 * 为什么与 pool-task-crud.ts 分开：这里是**纯展示组装**（不落盘、不改数据），
 * 那边是**会改磁盘的动作**。分开后删除/改名/恢复的测试只需要造目录，
 * 视图测试只需要造数据对象，两边互不牵连。
 */
import { relative } from "node:path";
import { allStageTasks, allStageTasksIncludingReleased, PLANNING_STAGE_DIR } from "./requirement-pool.ts";
import { readTaskDetail, readTaskTrash } from "./pool-task-crud.ts";
import type { PoolPanelView, PoolPanelViewItem } from "./pool-panel-types.ts";
import { taskRowButtons } from "./pool-panel-types.ts";
import { poolCompactLabel, poolDetailLabel } from "./pool-types.ts";

/** 详情正文里最多列几个文件，再多就折成一句提示（卡片有体积上限） */
const MAX_DETAIL_FILES = 12;

/** 路径转成「相对工作区」的短形式，便于在卡片里读 */
function shortPath(cwd: string, path: string): string {
  const rel = relative(cwd, path);
  if (!rel || rel.startsWith("..")) return path;
  return rel;
}

function kindLabel(stage: string): string {
  return stage === PLANNING_STAGE_DIR ? "规划中" : stage;
}

/**
 * 单任务详情。
 * 按钮只给当前阶段可用的：规划中能改名/移出集/删除/推进；已推进只能看（改与删都拦在 CRUD 层）。
 */
export function buildTaskDetailView(
  poolRoot: string,
  cwd: string,
  id: string,
): { ok: boolean; view?: PoolPanelView; error?: string } {
  const result = readTaskDetail(poolRoot, id);
  if (!result.ok || !result.detail) return { ok: false, error: result.error ?? "读任务详情失败" };
  const detail = result.detail;
  const files = detail.files.slice(0, MAX_DETAIL_FILES);
  const moreFiles = detail.files.length > MAX_DETAIL_FILES ? `（另有 ${detail.files.length - MAX_DETAIL_FILES} 个未列出）` : "";
  const body = [
    `**ID**：${detail.id}`,
    `**名称**：${detail.name}`,
    `**池**：${poolDetailLabel(detail.pool, detail.stage)}`,
    `**任务集**：${detail.collection}`,
    `**阶段**：${kindLabel(detail.stage)}`,
    `**版本**：${detail.version}`,
    `**提出人**：${detail.requesterName}`,
    `**创建时间**：${detail.createdAt}`,
    `**目录**：\`${shortPath(cwd, detail.dir)}\``,
    `**文件**：${files.length > 0 ? files.join("、") : "（暂无）"}${moreFiles}`,
  ].join("\n");
  const items: PoolPanelViewItem[] = [];
  if (detail.stage === PLANNING_STAGE_DIR) {
    items.push({
      kind: "buttons",
      buttons: [
        { label: "改名", action: { op: "task-rename-form" } },
        { label: "移出任务集", action: { op: "task-leave-form" } },
        { label: "删除", action: { op: "task-delete-pick", id: detail.id } },
        { label: "推进到版本", action: { op: "push-one", id: detail.id } },
      ],
    });
  } else {
    // 已推进任务也要能改归属：换版本集（群改名）与移出任务集（群保留 + 群内说明），
    // 否则「入集自动推进」之后任务就再也退不出去了。
    // 测试中/待发布改归属会被阶段门直接拒（版本台账会漏项）：不摆死路按钮，只说明怎么退
    const canRegroup = detail.stage === "分析中" || detail.stage === "开发中";
    const buttons: Array<{ label: string; action: Record<string, unknown> }> = [];
    if (canRegroup) {
      buttons.push({ label: "换版本集", action: { op: "form", kind: "task-move", presetTaskId: detail.id } });
      if (detail.collection) {
        buttons.push({ label: "移出任务集", action: { op: "task-leave-form", presetTaskId: detail.id } });
      }
    }
    // 删除对所有阶段开放（2026-12-06）：整目录进回收站可恢复，需求群不解散
    buttons.push({ label: "删除", action: { op: "task-delete-pick", id: detail.id } });
    if (buttons.length > 0) items.push({ kind: "buttons", buttons });
    items.push({
      kind: "text",
      content: canRegroup
        ? `已在「${kindLabel(detail.stage)}」，不能再改名；要回退先点「撤销推进」。删除只是移进回收站，可恢复。`
        : detail.stage === "已发生产"
          ? `已在「${kindLabel(detail.stage)}」：已上线的任务不许改版本归属，要复用就新建一条任务。`
          : `已在「${kindLabel(detail.stage)}」：不能改任务集（会让版本台账漏项），先在面板点「撤销推进」退回分析中；删除只是移进回收站，可恢复。`,
    });
  }
  return { ok: true, view: { title: `任务详情 · ${detail.id}`, content: body, items } };
}

/**
 * 集内明细每页条数。
 *
 * 2026-12-04 黄智样要求「任务集里的任务也要能删/推进到版本，且按钮跟标题同一行」，
 * 2026-12-06 行内又多一个「移入任务集」，一行变 8 元素；与任务清单页同一把尺子，
 * 每页 5 行（整卡约 175，飞书 200 元素硬上限留足余量）。
 * 2026-12-06 黄智样反馈「看任务集的任务看不见全部」：只截断不给路是死路，改成真分页
 * （与 buildTaskListView 同一套 offset 口径，上一页/下一页换同一张卡，不新发消息）。
 */
export const COLLECTION_PAGE_SIZE = 5;

/**
 * 集内任务明细：只列进行中的任务（跨阶段），已发生产的不列（2026-12-11 黄智样要求）；
 * 规划中任务行内给推进/删除，已推进只给详情。要看上线任务走版本页的版本清单。
 *
 * @param offset 分页起点（0 起）；越界会被夹回最后一页，客户端传什么都不会出现空页
 */
export function buildCollectionDetailView(
  poolRoot: string,
  name: string,
  offset = 0,
): { view: PoolPanelView } {
  // 2026-12-11 黄智样要求：集内明细只看进行中的任务，已发生产的不列（要看上线任务走版本清单）。
  // 删集确认（buildCollectionDeleteConfirmView）仍用含已发生产的清单 —— 那个判据不能少算。
  const tasks = allStageTasks(poolRoot).filter((task) => task.collection === name);
  if (tasks.length === 0) {
    const released = allStageTasksIncludingReleased(poolRoot).filter((task) => task.collection === name).length;
    const content = released > 0
      ? `任务集「${name}」下的 ${released} 条任务都已发生产，不再列在这里（到版本页的版本清单里看）。`
      : `任务集「${name}」下没有任务。`;
    return { view: { title: `任务集 · ${name}（0 条进行中）`, content } };
  }
  const totalPages = Math.max(1, Math.ceil(tasks.length / COLLECTION_PAGE_SIZE));
  // 起点夹回合法范围：非整数/负数/超出末页都落到最近的一页，避免空白页让人以为集空了
  const rawStart = Number.isFinite(offset) ? Math.trunc(offset) : 0;
  const start = Math.min(Math.max(0, rawStart), (totalPages - 1) * COLLECTION_PAGE_SIZE);
  const shown = tasks.slice(start, start + COLLECTION_PAGE_SIZE);
  const items: PoolPanelViewItem[] = shown.map((task, index) => ({
    kind: "task",
    id: task.id,
    // 序号用全集序号：翻到第 2 页接着 6、7… 数，跟人翻纸的直觉一致
    text: `${start + index + 1}. ${task.id}\n${task.name} · ${kindLabel(task.stage)} · ${poolCompactLabel(task.pool, task.stage)}`,
    buttons: taskRowButtons(task.id, task.stage),
  }));
  if (totalPages > 1) {
    const page = Math.floor(start / COLLECTION_PAGE_SIZE) + 1;
    items.push({
      kind: "text",
      content: `第 ${page}/${totalPages} 页 · 共 ${tasks.length} 条（每页 ${COLLECTION_PAGE_SIZE} 条）`,
    });
    const jump = (nextOffset: number): Record<string, unknown> => ({
      op: "collection-detail",
      name,
      offset: nextOffset,
    });
    const buttons: Array<{ label: string; action: Record<string, unknown> }> = [];
    if (start > 0) buttons.push({ label: "← 上一页", action: jump(Math.max(0, start - COLLECTION_PAGE_SIZE)) });
    if (start + COLLECTION_PAGE_SIZE < tasks.length) {
      buttons.push({ label: "下一页 →", action: jump(start + COLLECTION_PAGE_SIZE) });
    }
    if (buttons.length > 0) items.push({ kind: "buttons", buttons });
  }
  return { view: { title: `任务集 · ${name}（${tasks.length} 条进行中）`, content: "", items } };
}

/** 回收站清单：每行一个「恢复」按钮（回收站只增不改，不做分页，超过 20 条只列最近的） */
export function buildTrashView(cwd: string): { view: PoolPanelView } {
  const entries = readTaskTrash(cwd).slice(-20).reverse();
  if (entries.length === 0) {
    return { view: { title: "最近删除（0 条）", content: "回收站是空的。" } };
  }
  const items: PoolPanelViewItem[] = entries.map((entry, index) => ({
    kind: "text",
    content: `${index + 1}. ${entry.id} · ${entry.name}\n删除于 ${entry.deletedAt}${entry.deletedBy ? ` · 操作人 ${entry.deletedBy}` : ""}`,
  }));
  // 恢复按钮按条目逐个排一行，避免一条消息里按钮太多
  for (const entry of entries) {
    items.push({ kind: "buttons", buttons: [{ label: `恢复 ${entry.id}`, action: { op: "task-restore", trashId: entry.trashId } }] });
  }
  return { view: { title: `最近删除（${entries.length} 条）`, content: "", items } };
}

/** 删除二次确认：把要删的东西摊开，确认按钮带 id */
export function buildDeleteConfirmView(
  poolRoot: string,
  cwd: string,
  id: string,
): { ok: boolean; view?: PoolPanelView; error?: string } {
  const result = readTaskDetail(poolRoot, id);
  if (!result.ok || !result.detail) return { ok: false, error: result.error ?? "读任务详情失败" };
  const detail = result.detail;
  // 2026-12-06：任何阶段都能删（已发生产的任务不在池里，走不到这里）；需求群不随删除解散
  const body = [
    `即将删除 **${detail.id}** · ${detail.name}`,
    "",
    `- 阶段：${kindLabel(detail.stage)}`,
    `- 池：${poolDetailLabel(detail.pool, detail.stage)}`,
    `- 任务集：${detail.collection}`,
    `- 目录：\`${shortPath(cwd, detail.dir)}\``,
    "",
    "目录会整份移到回收站（`.pi/feishu/trash/pool/`），可在「最近删除」里恢复；该任务的需求群不会被解散。",
  ].join("\n");
  return {
    ok: true,
    view: {
      title: "确认删除",
      content: body,
      items: [
        {
          kind: "buttons",
          buttons: [
            { label: "确认删除", action: { op: "task-delete-confirm", id: detail.id } },
            { label: "取消", action: { op: "page", page: "tasks" } },
          ],
        },
      ],
    },
  };
}

/**
 * 删集确认：把「集下还有多少任务、删除后它们去哪」讲清楚。
 *
 * 任务集删除永远是安全的（只把任务的 collection 置空，不删任务目录），
 * 所以有任务时确认按钮直接带 force=true —— 用户在这一页已经看过后果，
 * 再让他在表单里选「强删」纯属多一步。
 */
export function buildCollectionDeleteConfirmView(
  poolRoot: string,
  name: string,
): { ok: boolean; view?: PoolPanelView; error?: string } {
  const tasks = allStageTasksIncludingReleased(poolRoot).filter((task) => task.collection === name);
  if (tasks.length === 0) {
    // 集不存在也可能是「只剩空集记录」，这时也要能删；交给调用层判断记录是否存在
    return {
      ok: true,
      view: {
        title: `确认删除任务集 · ${name}`,
        content: `任务集「${name}」下没有任务，删除只移除这条集记录。`,
        items: [
          {
            kind: "buttons",
            buttons: [
              { label: "确认删除", action: { op: "collection-delete-confirm", name, force: false } },
              { label: "取消", action: { op: "collections" } },
            ],
          },
        ],
      },
    };
  }
  const preview = tasks
    .slice(0, 5)
    .map((task) => `- ${task.id} · ${task.name}（${kindLabel(task.stage)}）`)
    .join("\n");
  const more = tasks.length > 5 ? `\n- …… 另有 ${tasks.length - 5} 条` : "";
  return {
    ok: true,
    view: {
      title: `确认删除任务集 · ${name}`,
      content: [
        `任务集「${name}」下有 **${tasks.length}** 条任务：`,
        preview + more,
        "",
        "删除后这些任务**退回未归集**，任务目录与需求文档都不动；只移除这条集记录。",
        "",
        "只想把两批同版本任务合成一批（尤其含已上线任务）的，用任务集页的「并入其它集」：删集会让已上线任务变成未归集，而它们之后再也归不了集。",
      ].join("\n"),
      items: [
        {
          kind: "buttons",
          buttons: [
            { label: "确认删除", action: { op: "collection-delete-confirm", name, force: true } },
            { label: "取消", action: { op: "collections" } },
          ],
        },
      ],
    },
  };
}
