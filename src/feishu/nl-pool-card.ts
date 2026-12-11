/**
 * 自然语言登记卡片（2026-12-09 口径：池与版本退役，只剩任务集）。
 *
 * 两个入口共用这一张卡：
 *   ① 群内「@机器人 记一个需求 xxx」——需求群里产出需求后，一句话就能登记；
 *   ② 「建任务到 v1.3.6 任务集并拉群」这类整句 —— 识别出的任务集预填进下拉。
 *
 * 为什么是卡片而不是直接照做：任务集一旦选错，群会建到错的集里、人也会被拉错群，
 * 返工比确认一次贵得多。卡片只负责把机器猜到的选项摆出来让人改，
 * 真正的建任务 + 归集 + 建群在 card-actions.ts 的 `op: "nl-new"` 分支里执行。
 *
 * 硬约束（踩过）：下拉的 `initial_option` 必须是 options 里已存在的 value，
 * 所以「识别到但还没登记」的任务集也要作为选项塞进去；单项最多 20 个，超出飞书拒收整卡。
 */
import type { PoolIntent } from "./nl-pool-intent.ts";
import { VERSION_NAME_PATTERN } from "./release-tasks.ts";

/** 任务集下拉里「不归集」的占位值 */
const NO_COLLECTION = "__none__";
/** 单个下拉最多列多少项（卡片体量 + 可点性） */
const MAX_OPTIONS = 20;

/**
 * 任务集选项文案：带「（任务集）」后缀。
 * 任务集常按版本号命名（`v1.3.6`），不加后缀时用户会以为这是版本概念又回来了。
 */
function collectionLabel(name: string, kind: "existing" | "new"): string {
  const versionLike = VERSION_NAME_PATTERN.test(name.trim());
  if (kind === "new") return versionLike ? `${name}（新建任务集）` : `${name}（新建任务集）`;
  return versionLike ? `${name}（任务集）` : `${name}（任务集）`;
}

export type PoolIntentCardContext = {
  /** 可归集的任务集（只列活跃集，已关闭集不再收任务） */
  collections: Array<{ name: string }>;
  /** 本次对话是私聊还是群聊：决定建群时拉不拉全公司 */
  sessionKind: "p2p" | "group";
  /** 发卡时所在的工作区根：会话可能切过工作区，回调里不能再用 daemon 的 process.cwd() */
  cwd: string;
};

function plain(content: string) {
  return { tag: "plain_text", content };
}

function selectOption(label: string, value: string) {
  return { text: plain(label), value: value };
}

/** 任务集下拉：不归集 + 识别到的集 + 已登记的活跃集（去重、截断） */
function collectionSelect(intent: PoolIntent, ctx: PoolIntentCardContext) {
  const values: Array<{ label: string; value: string }> = [{ label: "不归集（先只登记）", value: NO_COLLECTION }];
  const seen = new Set<string>([NO_COLLECTION]);
  if (intent.collection && !seen.has(intent.collection)) {
    // 识别出的集名可能早已登记（同名集）：别把已有集错标成「新建」
    const registered = ctx.collections.some((item) => item.name === intent.collection);
    values.push({ label: collectionLabel(intent.collection, registered ? "existing" : "new"), value: intent.collection });
    seen.add(intent.collection);
  }
  for (const item of ctx.collections) {
    if (values.length >= MAX_OPTIONS) break;
    if (seen.has(item.name)) continue;
    values.push({ label: collectionLabel(item.name, "existing"), value: item.name });
    seen.add(item.name);
  }
  const initial = intent.collection && seen.has(intent.collection) ? intent.collection : NO_COLLECTION;
  return {
    tag: "select_static",
    name: "nl_collection",
    placeholder: plain("归到哪个任务集（可不选）"),
    initial_option: initial,
    options: values.map((item) => selectOption(item.label, item.value)),
  };
}

/** 识别结果说明行：让人一眼看出机器读到了什么，读错了改下拉即可 */
function recognizedMarkdown(intent: PoolIntent): string {
  const lines = [
    "**从你的话里识别出：**",
    `· 任务集：${intent.collection ?? "（未识别，可以现在选）"}`,
    `· 拉群：${intent.wantGroup ? "是" : "否"}`,
  ];
  if (intent.source) lines.push(`· 原话：「${intent.source}」`);
  lines.push(
    "",
    "确认或改一下下面的选项，点「确认登记」才会真的建任务。",
    "选了任务集会直接建群；不选就只登记到任务池，之后在面板里归集。",
  );
  return lines.join("\n");
}

/**
 * 卡片本体。没有正文时也出卡片（输入框留空让用户补），
 * 因为「记一个需求」这句话本身就没写要做什么，靠卡片把信息补齐。
 */
export function buildPoolIntentCard(intent: PoolIntent, ctx: PoolIntentCardContext): Record<string, unknown> {
  return {
    config: { wide_screen_mode: true },
    header: { template: "turquoise", title: plain("登记需求") },
    elements: [
      { tag: "markdown", content: recognizedMarkdown(intent) },
      {
        tag: "form",
        name: "nl_pool_form",
        elements: [
          {
            tag: "input",
            name: "nl_desc",
            placeholder: plain("一句话说明要做什么（必填）"),
            max_length: 200,
            default_value: intent.desc,
          },
          collectionSelect(intent, ctx),
          {
            tag: "select_static",
            name: "nl_group",
            placeholder: plain("建完要不要拉个群"),
            initial_option: intent.wantGroup ? "yes" : "no",
            options: [selectOption("建群并拉人", "yes"), selectOption("不建群", "no")],
          },
          {
            tag: "button",
            name: "nl_submit",
            text: plain("确认登记"),
            type: "primary",
            action_type: "form_submit",
            // sessionKind 与 cwd 跟着卡片走：群聊里点的卡片不该拉全公司；
            // 回调里也拿不到会话 key，只能靠卡片自带的工作区根找需求池。
            // 这张是 1.0 卡（顶层 elements），顶层 value 不会被丢，不需要 behaviors（2026-12-11 核实）
            value: { op: "nl-new", session: ctx.sessionKind, cwd: ctx.cwd },
          },
        ],
      },
    ],
  };
}
