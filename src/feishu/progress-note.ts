/**
 * 工具执行过程清单（纯函数 + 无 IO）。
 *
 * 背景：Pi 执行长任务时，飞书「回复中」卡片长时间不动，用户分不清「在干活」还是「卡了」。
 * 这里把 Pi 的 tool_execution_start / tool_execution_end 事件累积成一份可读清单，
 * 由 CardKitStream 推到卡片的独立 markdown 元件（element_id: progress）上，
 * 与正文元件互不抢空间。
 *
 * 五档展示（对应 progressMode 配置）：
 * - off     ：不展示，等价于改造前的行为
 * - live    ：定高滚动视窗（思考流 + 最近几步 + 工具实时输出 + 过程旁白，超出从头部截断不拉长卡片）
 * - steps   ：累积清单，每行一个工具（✅/⏳/❌/⛔ + 工具名 + 命令 + 耗时）
 * - smart   ：精简版 steps —— 历史只留耗时 ≥1 分钟的步骤（最多 20 条），
 *             当前命令常驻最后一行，长命令每 30 秒才刷新一次耗时（省飞书 API 配额）
 * - action  ：只显示当前这一个工具那一行
 * - timeout ：平时不显示，单个工具超过阈值才提示「已执行 Ns…」
 */
import { debugLog } from "./debug.ts";

/** 兜底清单卡的清单字节上限，给卡片其余部分留足余量 */
export const OVERSIZE_PROGRESS_BYTES = 8 * 1024;

/** 过程展示档位 */
export type ProgressMode = "off" | "live" | "steps" | "smart" | "action" | "timeout";

/** smart 档：历史步骤最短耗时（秒）——短命令不留痕，只记住值得看的慢步骤 */
export const SMART_HISTORY_SECONDS = 60;
/** smart 档：历史步骤最多保留条数 */
export const SMART_MAX_HISTORY = 20;
/** smart 档：长命令耗时的刷新粒度（秒）——比 steps 的 5 秒稀，避免刷爆卡片接口 */
export const SMART_REFRESH_SECONDS = 30;

/** 单条工具执行记录 */
/**
 * 收尾卡「执行详情」用的单步快照。
 * 与 ProgressEntry 的区别：已结算成最终值（耗时、状态），并带上完整入参与出参。
 */
export type ProgressStepDetail = {
  toolName: string;
  ok: boolean;
  aborted: boolean;
  awaiting: boolean;
  running: boolean;
  ms: number;
  /** 单行摘要（折叠面板的标题用） */
  summary: string;
  /** 完整入参（多行原样） */
  args: string;
  /** 工具出参（多行，已截断）；没抓到就是空 */
  output?: string;
  /** 工具运行中的实时增量输出（保留尾部，来自 tool_execution_update） */
  liveOutput?: string;
  /** 实时输出递增版本号，供通道快速去重 */
  outputRev?: number;
};

export type ProgressEntry = {
  toolCallId: string;
  toolName: string;
  /** 单行化后的命令/参数摘要（完整命令，超长才中部省略） */
  detail: string;
  startedAt: number;
  /** 已结束才有值 */
  endedAt?: number;
  /** false = 工具报错（含被中断） */
  ok?: boolean;
  /** 被用户中断（session.abort 后兜底标记） */
  aborted?: boolean;
  /**
   * 异步委派：工具已返回，但子 agent 还在后台跑。
   * 这种行不能定格成 ✅，否则用户看到「已完成」其实人还在干活。
   */
  awaiting?: boolean;
  /** 完整入参（保留换行），供收尾卡「执行详情」折叠面板展开查看 */
  argsFull?: string;
  /** 工具出参（已截断），同上 */
  output?: string;
  /** 工具运行中的实时增量输出（保留尾部） */
  liveOutput?: string;
  /** 实时输出变更计数 */
  outputRev?: number;
};

export type ProgressTrackerOptions = {
  mode: ProgressMode;
  /** 清单最多保留多少行，超出折叠（默认 50） */
  maxLines: number;
  /** 超过该秒数才显示耗时（默认 30） */
  timeoutSeconds: number;
  /** 单行命令上限字符数（默认 200） */
  commandChars?: number;
  /**
   * 耗时文本的刷新粒度秒数（默认 5；smart 档内部至少 30）。
   * 量化到固定粒度，文本才会「五分钟一变」而不是每个 tick 都变，
   * 否则 action / timeout 档会每次 tick 就 PUT 一次卡片。
   */
  refreshSeconds?: number;
  /** smart 档：历史只保留耗时达到该秒数的步骤（默认 60） */
  smartHistorySeconds?: number;
  /** smart 档：历史最多保留多少条（默认 20） */
  smartMaxHistory?: number;
};

const DEFAULT_COMMAND_CHARS = 200;
/** 超过这个长度的命令改用代码块（行内代码不折行，长命令会被中部省略吃掉参数） */
const INLINE_COMMAND_CHARS = 60;
/** 代码块里最多显示几行命令 */
const STEP_CODE_MAX_LINES = 3;
const DEFAULT_REFRESH_SECONDS = 5;
/** 折叠面板标题里的命令摘要长度（只有一行，不能占满） */
const TITLE_DETAIL_CHARS = 30;
/** 选择题摘要上限：本来就短，40 字足够分辨是哪道题 */
const STRUCTURED_ARG_CHARS = 40;
/** 委派摘要上限：要比选择题宽，才放得下「动作 · agent · 任务 · 后台」四段 */
const DISPATCH_ARG_CHARS = 60;
/** 命令行工具的上限：手机上 200 字命令会占满整屏，后半段多是参数噪音 */
const COMMAND_TOOL_CHARS = 60;
/** 参数是一整篇结构化 JSON 的工具：自己拼摘要，绝不打印原始 JSON。
 *  `ask_user_question` 是兼容层：桥接提示词优先 feishu_ask，但装了走 ctx.ui.select/input 的
 *  问卷扩展时它仍可能被调用并正常出卡片，所以摘要逻辑要一并覆盖。 */
const STRUCTURED_ARG_TOOLS = new Set(["feishu_ask", "ask_user_question"]);
/** 委派类工具：最有用的信息是「谁去干 + 干什么」 */
const DISPATCH_ARG_TOOLS = new Set(["subagent"]);
/** 委派任务摘要保留多少字（第一行，够看出干啥就够） */
const DISPATCH_TASK_CHARS = 24;
/** 命令类工具：detail 按更短上限截断 */
const COMMAND_TOOL_NAMES = new Set(["bash", "shell", "run_command", "exec_command", "terminal"]);

/**
 * 单个工具在清单里的 detail 上限。
 * 结构化工具与命令行工具各有更小的上限，其余沿用配置值（commandChars）。
 * 用 Math.min 是为了不放大用户显式配置的小值。
 */
export function toolDetailLimit(
  toolName: string,
  commandChars: number = DEFAULT_COMMAND_CHARS,
): number {
  if (STRUCTURED_ARG_TOOLS.has(toolName)) return Math.min(STRUCTURED_ARG_CHARS, commandChars);
  if (DISPATCH_ARG_TOOLS.has(toolName)) return Math.min(DISPATCH_ARG_CHARS, commandChars);
  if (COMMAND_TOOL_NAMES.has(toolName)) return Math.min(COMMAND_TOOL_CHARS, commandChars);
  return commandChars;
}

/** args 里优先当作「命令」展示的字段（命中即用，避免打印一大坨 JSON） */
const PREFERRED_ARG_KEYS = [
  "command",
  "path",
  "file_path",
  "pattern",
  "query",
  "url",
  "prompt",
];

const MAX_ARGS_FULL = 800;
const MAX_OUTPUT_FULL = 1200;
const MAX_LIVE_OUTPUT_FULL = 1200;

/** 多行尾部裁剪：保留最新输出（运行中实时日志用），头部超长标出省略量 */
export function clipMultilineTail(text: string, maxChars: number): string {
  const clean = text.replace(/\r\n/g, "\n").replace(/[ \t]+$/gm, "").trim();
  if (clean.length <= maxChars) return clean;
  const tail = clean.slice(clean.length - maxChars).replace(/^\n+/, "");
  return `… 已省略前 ${clean.length - tail.length} 字\n${tail}`;
}

/** 多行裁剪：保留换行，超长在尾部标出省略量（不静默丢字） */
export function clipMultiline(text: string, maxChars: number): string {
  const clean = text.replace(/\r\n/g, "\n").replace(/[ \t]+$/gm, "").trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars)}\n… 已截断（原 ${clean.length} 字）`;
}

/**
 * 完整入参（**保留换行**，不压成单行）。
 * 与 summarizeToolArgs 的分工：那个给运行中的一行摘要，这个给收尾详情面板。
 */
export function formatToolArgsFull(args: unknown, toolName: string = ""): string {
  if (args == null) return "";
  if (DISPATCH_ARG_TOOLS.has(toolName)) {
    const dispatch = summarizeDispatch(args, MAX_ARGS_FULL);
    if (dispatch) return dispatch;
  }
  let text = "";
  if (typeof args === "string") {
    text = args;
  } else if (typeof args === "object") {
    const record = args as Record<string, unknown>;
    const hit = PREFERRED_ARG_KEYS.find(
      (key) => typeof record[key] === "string" && (record[key] as string).trim() !== "",
    );
    if (hit) {
      text = String(record[hit]);
    } else {
      try {
        text = JSON.stringify(args, null, 2);
      } catch {
        text = String(args);
      }
    }
  } else {
    text = String(args);
  }
  return clipMultiline(text, MAX_ARGS_FULL);
}

/**
 * 把工具参数压成一行可读摘要。
 * 优先取常见字段（command / path / ...），否则退回 JSON；统一压成单行并按上限截断。
 * 选择题类工具（feishu_ask / ask_user_question）单独拼「标题 + 题数 / 选项数」，
 * 因为它们的参数只有 questions 数组，退回 JSON 会打出一整屏不可读的 JSON。
 */
export function summarizeToolArgs(
  args: unknown,
  maxChars: number = DEFAULT_COMMAND_CHARS,
  toolName: string = "",
): string {
  let text = "";
  if (args == null) return "";
  if (STRUCTURED_ARG_TOOLS.has(toolName)) {
    const summary = summarizeQuestions(args);
    if (summary) return toSingleLine(summary, maxChars);
  }
  if (DISPATCH_ARG_TOOLS.has(toolName)) {
    const summary = summarizeDispatch(args, maxChars);
    if (summary) return summary;
  }
  if (typeof args === "string") {
    text = args;
  } else if (typeof args === "object") {
    const record = args as Record<string, unknown>;
    const hit = PREFERRED_ARG_KEYS.find(
      (key) => typeof record[key] === "string" && (record[key] as string).trim() !== "",
    );
    if (hit) {
      text = String(record[hit]);
    } else {
      try {
        text = JSON.stringify(args);
      } catch {
        text = String(args);
      }
    }
  } else {
    text = String(args);
  }
  return toSingleLine(text, maxChars);
}

/**
 * 选择题参数摘要：`推送方案（2 题 / 4 项）`。
 * 标题优先取第一题的 header，其次取 question 前 16 字；拼不出结构就返回空串，
 * 让调用方回落到通用逻辑（宁可打 JSON 也不要显示空）。
 */
function summarizeQuestions(args: unknown): string {
  if (typeof args !== "object" || args === null) return "";
  const questions = (args as { questions?: unknown }).questions;
  if (!Array.isArray(questions) || questions.length === 0) return "";
  const first = (questions[0] ?? {}) as Record<string, unknown>;
  const header = typeof first.header === "string" ? first.header.trim() : "";
  const question = typeof first.question === "string" ? toSingleLine(first.question, 16) : "";
  const name = header || question || "选择题";
  const optionCount = Array.isArray(first.options) ? first.options.length : 0;
  const shape = optionCount > 0 ? `${questions.length} 题 / ${optionCount} 项` : `${questions.length} 题`;
  return `${name}（${shape}）`;
}

/**
 * 委派参数摘要：`kb-scout · 摸清认证模块入口 · 后台`。
 * subagent 的唯一入参字段是 `args`，真实调用是 `{args:{agent,task,…}}`，
 * 直接打 JSON 会把任务全文、上下文、输出路径一起贴进卡片（截图里那种一屏乱码）。
 * 只取动作 / agent 名 / 任务首行 / 是否后台；全都拿不到就返回空串，让调用方回落。
 */
function summarizeDispatch(args: unknown, maxChars: number): string {
  if (typeof args !== "object" || args === null) return "";
  const record = args as Record<string, unknown>;
  const inner = liftDispatchArgs(record);
  const options =
    typeof inner.options === "object" && inner.options !== null && !Array.isArray(inner.options)
      ? (inner.options as Record<string, unknown>)
      : {};
  const pick = (key: string): string => {
    const top = typeof inner[key] === "string" ? (inner[key] as string) : "";
    const nested = typeof options[key] === "string" ? (options[key] as string) : "";
    return (top || nested).trim();
  };
  // 管理动作（status / wait / stop）没有 agent，字段名本身就是最有用的信息
  const action = pick("action");
  const names = dispatchAgentNames(inner, options);
  const rawTask = pick("task") || pick("description");
  const task = rawTask ? toSingleLine(rawTask, DISPATCH_TASK_CHARS) : "";
  const async = isTrueFlag(inner.async) || isTrueFlag(options.async);
  const parts: string[] = [];
  if (action) parts.push(action);
  if (names.length === 1) parts.push(names[0]);
  else if (names.length > 1) parts.push(`${names.length} 个 agent：${names.slice(0, 2).join("+")}`);
  if (task) parts.push(task);
  if (async) parts.push("后台");
  if (parts.length === 0) return "";
  return toSingleLine(parts.join(" · "), maxChars);
}

/**
 * pi-subagents 的唯一入参字段是 `args`：真实调用长成 `{args:{agent,task,…}}`，
 * 扁平写法 `{agent,task}` 仍然兼容。内层优先——它才是调用方真正填的那份。
 */
function liftDispatchArgs(record: Record<string, unknown>): Record<string, unknown> {
  const nested = record.args;
  if (typeof nested !== "object" || nested === null || Array.isArray(nested)) return record;
  return { ...record, ...(nested as Record<string, unknown>) };
}

/** 从单/多/链式/并行/工作流五种入参里收集 agent 名（去重保序） */
function dispatchAgentNames(
  inner: Record<string, unknown>,
  options: Record<string, unknown>,
): string[] {
  const names: string[] = [];
  const push = (value: unknown): void => {
    if (typeof value === "string") {
      const text = value.trim();
      if (text && !names.includes(text)) names.push(text);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) push(item);
      return;
    }
    if (typeof value === "object" && value !== null) {
      const record = value as Record<string, unknown>;
      if (record.agent !== undefined) push(record.agent);
      else if (record.parallel !== undefined) push(record.parallel);
      else if (record.steps !== undefined) push(record.steps);
    }
  };
  push(inner.agent);
  push(inner.agents);
  push(inner.chain);
  push(inner.parallel);
  push(inner.steps);
  push(options.agent);
  if (inner.workflow !== undefined || options.script !== undefined || options.scriptPath !== undefined) {
    push("workflow");
  }
  return names;
}

/** 布尔标志可能在入参里是字符串 "true"（模型常这么填） */
function isTrueFlag(value: unknown): boolean {
  return value === true || value === "true";
}

/** 压成单行并按上限截断（中部省略，保住命令开头与结尾） */
function toSingleLine(text: string, maxChars: number): string {
  const compact = text.replace(/\s+/g, " ").trim();
  if (compact.length <= maxChars) return compact;
  const head = Math.ceil((maxChars - 1) / 2);
  const tail = Math.floor((maxChars - 1) / 2);
  return `${compact.slice(0, head)}…${compact.slice(compact.length - tail)}`;
}

/** 耗时格式化：<1s 用 ms，<1min 用一位小数秒，再长用 m+s */
export function formatDuration(ms: number): string {
  const safe = Math.max(0, ms);
  if (safe < 1000) return `${Math.round(safe)}ms`;
  if (safe < 60_000) return `${(safe / 1000).toFixed(1)}s`;
  const minutes = Math.floor(safe / 60_000);
  const seconds = Math.round((safe % 60_000) / 1000);
  return `${minutes}m${seconds}s`;
}

/**
 * 用行内代码包裹一段文本。
 *
 * 不只是好看：命令里的 `*` `_` `[` 等 markdown 特殊字符会直接破坏渲染
 * （`rg -n "*foo*"` 会被吃成斜体），包进代码段才是安全的。
 */
export function inlineCode(text: string): string {
  if (!text) return "";
  if (!text.includes("`")) return `\`${text}\``;
  // 内容自带反引号时改用更长界定符 + 两侧空格（CommonMark 规则），否则代码段会被提前闭合
  return `\`\` ${text} \`\``;
}

/**
 * 行程清单的一行（markdown）。
 * 状态判定优先级：已中断 > 进行中 > 失败 > 成功。
 *
 * 不再用 padEnd 对齐工具名：加粗后渲染宽度不等，补空格反而参差。
 */
export function formatProgressLine(entry: ProgressEntry, now: number = Date.now()): string {
  const icon = entry.aborted
    ? "⛔"
    : entry.endedAt == null
      ? entry.awaiting
        ? "🛰"
        : "⏳"
      : entry.ok === false
        ? "❌"
        : "✅";
  const name = `**${entry.toolName}**`;
  const detail = entry.detail ? `  ${inlineCode(entry.detail)}` : "";
  const cost = entry.aborted
    ? "  · 已中断"
    : entry.endedAt != null
      ? `  · ${formatDuration(entry.endedAt - entry.startedAt)}`
      : entry.awaiting
        ? `  · 后台跑 ${formatDuration(Math.max(0, now - entry.startedAt))}`
        : "";
  return `${icon} ${name}${detail}${cost}`;
}

/**
 * 单步渲染：短命令仍用行内代码（省高度），长命令 / 多行命令改用代码块。
 *
 * 行内代码在飞书里不折行，长命令会被中部省略成 `tail -4 ~/github/pi/feishu/re...e('/Users/…`，
 * 关键参数正好被吃掉。代码块会自动折行，最多显示 3 行，再长就在块尾标出剩余行数。
 */
export function formatProgressBlock(entry: ProgressEntry, now: number = Date.now()): string {
  const code = (entry.argsFull ?? "").trim() || entry.detail;
  const multiline = code.includes("\n");
  if (!code || (!multiline && code.length <= INLINE_COMMAND_CHARS)) {
    return formatProgressLine(entry, now);
  }
  const head = formatProgressLine({ ...entry, detail: "" }, now);
  const lines = code.split("\n");
  const shown = lines.slice(0, STEP_CODE_MAX_LINES);
  const restLines = lines.length - shown.length;
  const fenced = ["```", ...shown, ...(restLines > 0 ? [`… 还有 ${restLines} 行`] : []), "```"];
  return `${head}\n${fenced.join("\n")}`;
}

/**
 * 把整块清单转成引用块。
 *
 * 目的：**展开面板后能和正文一眼分开**。引用块在飞书里带左侧竖线与缩进，
 * 而清单与正文是两个独立元件、中间没有任何分隔，不缩进就会连成一片。
 */
function quoteLines(text: string): string {
  return text
    .split("\n")
    .map((line) => (line.trim() ? `> ${line}` : line))
    .join("\n");
}

/**
 * 一次执行过程的清单状态机。
 *
 * 只做「记事件 + 渲染文本」，不碰网络也不碰卡片，便于单测。
 * 调用方（ReplyCard）拿到 render() 结果后交给 CardKitStream.setProgress()。
 */
export class ProgressTracker {
  private readonly opts: Required<ProgressTrackerOptions>;
  private readonly entries: ProgressEntry[] = [];
  private readonly byId = new Map<string, ProgressEntry>();

  constructor(options: ProgressTrackerOptions) {
    this.opts = {
      commandChars: DEFAULT_COMMAND_CHARS,
      refreshSeconds: DEFAULT_REFRESH_SECONDS,
      smartHistorySeconds: SMART_HISTORY_SECONDS,
      smartMaxHistory: SMART_MAX_HISTORY,
      ...options,
    };
  }

  get mode(): ProgressMode {
    return this.opts.mode;
  }

  get size(): number {
    return this.entries.length;
  }

  /** 工具开始。同一 toolCallId 重复上报时原地更新，不新增行 */
  start(toolCallId: string, toolName: string, args: unknown, now: number = Date.now()): void {
    if (!toolCallId) return;
    // 按工具类型收紧 detail 上限：bash 留 60 字，选择题只留标题与题数
    const detail = summarizeToolArgs(
      args,
      toolDetailLimit(toolName, this.opts.commandChars),
      toolName,
    );
    const argsFull = formatToolArgsFull(args, toolName);
    const existing = this.byId.get(toolCallId);
    if (existing) {
      existing.detail = detail;
      existing.argsFull = argsFull;
      return;
    }
    const entry: ProgressEntry = {
      toolCallId,
      toolName: toolName || "tool",
      detail,
      argsFull,
      startedAt: now,
    };
    this.byId.set(toolCallId, entry);
    this.entries.push(entry);
  }

  /**
   * 工具结束。未知 id 直接忽略：没有 start 就没有可更新的行，
   * 凭空补一行反而会让清单与实际执行对不上。
   */
  end(toolCallId: string, ok: boolean, now: number = Date.now(), background = false): void {
    const entry = this.byId.get(toolCallId);
    if (!entry || entry.endedAt != null) return;
    // 异步委派只是把活丢出去了：留着「在跑」，等完成通知再定格
    if (background) {
      entry.awaiting = true;
      return;
    }
    entry.endedAt = now;
    entry.ok = ok;
  }

  /**
   * 异步委派真的跑完了（收到完成通知）。
   * 未知 id 忽略：还没 start 就没有可收尾的行。
   */
  settle(toolCallId: string, ok = true, now: number = Date.now()): void {
    const entry = this.byId.get(toolCallId);
    if (!entry || entry.endedAt != null) return;
    entry.awaiting = false;
    entry.endedAt = now;
    entry.ok = ok;
  }

  /**
   * 把仍在执行的行全部标记为「已中断」。
   *
   * 必需：session.abort() 不保证发出 tool_execution_end，
   * 不做这步收尾，用户按了停止后清单会一直显示 ⏳，看起来还在跑。
   */
  abortAll(now: number = Date.now()): number {
    let count = 0;
    for (const entry of this.entries) {
      if (entry.endedAt != null) continue;
      entry.endedAt = now;
      entry.aborted = true;
      count += 1;
    }
    if (count > 0) {
      debugLog("feishu.progress.abort_all", { count, total: this.entries.length });
    }
    return count;
  }

  /**
   * 渲染成卡片上要展示的文本。
   * 无内容 / off 档返回 undefined，调用方据此跳过元件写入。
   */
  render(now: number = Date.now()): string | undefined {
    if (this.opts.mode === "off" || this.entries.length === 0) return undefined;
    // steps 档含多行代码块：引用块里再套 ``` 飞书会渲染坏，所以它不带引用前缀
    // （清单本来就在折叠面板里，边框已经足够区分）
    if (this.opts.mode === "steps" || this.opts.mode === "live") return this.renderSteps(now);
    // 其余档位只有单行文本，统一加引用前缀与正文区分
    if (this.opts.mode === "smart") return quoteLines(this.renderSmart(now) ?? "") || undefined;
    if (this.opts.mode === "action") return quoteLines(this.renderAction(now) ?? "") || undefined;
    return quoteLines(this.renderTimeout(now) ?? "") || undefined;
  }

  /**
   * steps：累积清单。
   *
   * 超过上限时**不按位置截**：留最近的几步（现场）+ 耗时最长的几步（重点），
   * 中间省略。按位置截会把「刚才跑了 3 分钟的构建」一起折掉，那正是要看的。
   */
  private renderSteps(now: number): string {
    const { kept, omitted } = this.pickSteps(now);
    const blocks = kept.map((entry) => formatProgressBlock(entry, now));
    if (omitted > 0) blocks.unshift(`… 更早 ${omitted} 步已省略 …`);
    return blocks.join("\n");
  }

  /** 清单保留策略：最近 N 步 + 其余步骤里耗时最长的 2 步，按时间还原顺序 */
  private pickSteps(now: number): { kept: ProgressEntry[]; omitted: number } {
    const max = Math.max(3, this.opts.maxLines);
    if (this.entries.length <= max) return { kept: this.entries, omitted: 0 };
    const recent = this.entries.slice(-Math.max(1, max - 2));
    const rest = this.entries.filter((entry) => !recent.includes(entry));
    const slowest = rest
      .map((entry) => ({ entry, ms: Math.max(0, (entry.endedAt ?? now) - entry.startedAt) }))
      .sort((a, b) => b.ms - a.ms)
      .slice(0, 2)
      .map((item) => item.entry);
    const kept = this.entries.filter((entry) => recent.includes(entry) || slowest.includes(entry));
    return { kept, omitted: this.entries.length - kept.length };
  }

  /** action：只留当前这一个工具（没有进行中的就留最后一个） */
  private renderAction(now: number): string | undefined {
    const running = this.findRunning();
    const entry = running ?? this.entries[this.entries.length - 1];
    if (!entry) return undefined;
    const line = formatProgressLine(entry, now);
    if (entry.endedAt != null) return line;
    const elapsed = this.quantizeElapsed(now - entry.startedAt);
    if (elapsed < this.opts.timeoutSeconds * 1000) return line;
    // 附注行也走统一引用前缀，不在这里手写 `>`
    return `${line}\n⏱ 耗时 ${formatDuration(elapsed)}`;
  }

  /** timeout：平时不显示，单个工具跑过阈值才出现 */
  private renderTimeout(now: number): string | undefined {
    const running = this.findRunning();
    if (!running) return undefined;
    const elapsed = this.quantizeElapsed(now - running.startedAt);
    if (elapsed < this.opts.timeoutSeconds * 1000) return undefined;
    return `⚠️ **${running.toolName}** 已执行 ${formatDuration(elapsed)}…`;
  }

  /**
   * smart 档：只留「值得看」的东西。
   *
   * - 历史：只保留耗时 ≥ smartHistorySeconds 的已结束步骤，最多 smartMaxHistory 条
   * - 当前：正在执行的命令常驻最后一行，跑够阈值才追加耗时（按 30 秒粒度量化）
   *
   * 短命令只在开始/结束各变一次文本；长命令每 30 秒才变一次 —— 相比 steps 的
   * 逐条累积 + 5 秒粒度，卡片更新频率降一个数量级，防刷爆飞书接口。
   */
  private renderSmart(now: number): string | undefined {
    const minMs = Math.max(1, this.opts.smartHistorySeconds) * 1000;
    const { kept, omitted } = this.smartHistory(minMs);
    const lines = kept.map((entry) => formatProgressLine(entry, now));
    if (omitted > 0) lines.unshift(`… 更早 ${omitted} 步已省略 …`);
    for (const entry of this.entries) {
      if (entry.endedAt != null) continue;
      lines.push(formatRunningLine(entry, now, minMs, this.elapsedStepMs()));
    }
    if (lines.length === 0) return undefined;
    return lines.join("\n");
  }

  /**
   * smart 档要保留的历史步骤（只算已结束且跑够阈值的，超上限截掉最早的）。
   *
   * 清单与折叠标题共用它，两处数字才对得上。
   */
  private smartHistory(minMs: number): { kept: ProgressEntry[]; omitted: number } {
    const max = Math.max(1, this.opts.smartMaxHistory);
    const long = this.entries.filter(
      (entry) => entry.endedAt != null && entry.endedAt - entry.startedAt >= minMs,
    );
    const kept = long.slice(Math.max(0, long.length - max));
    return { kept, omitted: long.length - kept.length };
  }

  /** 耗时量化步长：smart 档最稀（至少 30 秒），其余按 refreshSeconds */
  private elapsedStepMs(): number {
    const seconds = this.opts.mode === "smart"
      ? Math.max(this.opts.refreshSeconds, SMART_REFRESH_SECONDS)
      : this.opts.refreshSeconds;
    return Math.max(1, seconds) * 1000;
  }

  /** 把耗时量化到固定粒度，避免文本每 tick 都变 */
  private quantizeElapsed(ms: number): number {
    const step = this.elapsedStepMs();
    return Math.floor(Math.max(0, ms) / step) * step;
  }

  /**
   * 更新工具运行中的实时输出（tool_execution_update / partialResult）。
   * 保留尾部（最新日志），并递增 outputRev 方便面板通道去重。
   */
  updateOutput(toolCallId: string, text: string): void {
    const entry = this.byId.get(toolCallId);
    if (!entry || entry.endedAt != null || !text) return;
    const clipped = clipMultilineTail(text, MAX_LIVE_OUTPUT_FULL);
    if (!clipped || clipped === entry.liveOutput) return;
    entry.liveOutput = clipped;
    entry.outputRev = (entry.outputRev ?? 0) + 1;
  }

  /** 记下工具出参（收尾卡详情面板用）。空文本直接忽略，别把面板撑满 */
  attachOutput(toolCallId: string, text: string): void {
    const entry = this.byId.get(toolCallId);
    if (!entry || !text) return;
    const clipped = clipMultiline(text, MAX_OUTPUT_FULL);
    if (!clipped) return;
    entry.output = clipped;
  }

  /** 收尾卡「执行详情」：按时间顺序导出每一步的最终快照 */
  stepDetails(now: number = Date.now()): ProgressStepDetail[] {
    return this.entries.map((entry) => {
      const end = entry.endedAt ?? now;
      return {
        toolName: entry.toolName,
        ok: entry.ok !== false,
        aborted: entry.aborted === true,
        awaiting: entry.awaiting === true,
        running: entry.endedAt == null && entry.awaiting !== true,
        ms: Math.max(0, end - entry.startedAt),
        summary: entry.detail,
        args: entry.argsFull ?? entry.detail,
        output: entry.output,
        liveOutput: entry.liveOutput,
        outputRev: entry.outputRev,
      };
    });
  }

  private findRunning(): ProgressEntry | undefined {
    for (let i = this.entries.length - 1; i >= 0; i -= 1) {
      if (this.entries[i].endedAt == null) return this.entries[i];
    }
    return undefined;
  }

  /**
   * 折叠面板的标题摘要（单行）。
   *
   * 这是**面板收起后唯一能看出「还在干活」的东西**：清单一収，用户就又回到
   * 「不知道卡没卡」的状态，而工具执行期间 Pi 不会输出任何正文，面板外的卡片
   * 完全静止 —— 所以标题必须带上当前动作与耗时。
   */
  renderTitle(now: number = Date.now()): string {
    if (this.opts.mode === "off" || this.entries.length === 0) return "执行过程";
    const running = this.findRunning();
    if (!running) {
      // smart 档清单被过滤过（只留长步骤），标题按同一口径计数，否则数字与清单对不上
      if (this.opts.mode === "smart") {
        const minMs = Math.max(1, this.opts.smartHistorySeconds) * 1000;
        const { kept, omitted } = this.smartHistory(minMs);
        const total = kept.length + omitted;
        // 全是短命令时清单本来就空，标题不要写「共 0 步」这种噪音
        return total > 0 ? `执行过程（共 ${total} 步）` : "执行过程";
      }
      return `执行过程（已完成 ${this.entries.length} 步）`;
    }
    const elapsed = this.quantizeElapsed(now - running.startedAt);
    // 单个工具跑很久时，标题上的耗时是「还活着」最直接的证据
    const cost = elapsed >= this.opts.timeoutSeconds * 1000
      ? ` · 已 ${formatDuration(elapsed)}`
      : "";
    const detail = running.detail ? ` · ${toSingleLine(running.detail, TITLE_DETAIL_CHARS)}` : "";
    return `执行过程（正在执行 ${running.toolName}${detail}${cost}）`;
  }
}

/**
 * smart 档的运行中行：跑够阈值才追加耗时。
 *
 * 耗时按步长量化（默认 30 秒），所以长命令在跑的时候文本每 30 秒才变一次，
 * 卡片接口不会被 tick 刷。
 */
function formatRunningLine(
  entry: ProgressEntry,
  now: number,
  minMs: number,
  stepMs: number,
): string {
  const base = formatProgressLine(entry, now);
  const elapsed = Math.floor(Math.max(0, now - entry.startedAt) / Math.max(1, stepMs)) * stepMs;
  if (elapsed < minMs) return base;
  return `${base}  · 已 ${formatDuration(elapsed)}`;
}

/** 该档位是否需要卡片上预留 progress 元件（off 档不预留，零开销） */
export function progressNeedsElement(mode: ProgressMode): boolean {
  return mode !== "off";
}

/** UTF-8 字节数（飞书的卡片体积上限是按字节算的） */
export function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/**
 * 按 UTF-8 字节上限裁剪清单，**从末尾保留**（最近执行的步骤优先）。
 *
 * 用在整卡体积超限后的兜底新卡上：那张卡的体积完全由清单决定，
 * 不裁就可能又撞一次上限。
 */
export function trimProgressToBytes(text: string, maxBytes: number): string {
  if (!text || maxBytes <= 0) return "";
  if (byteLength(text) <= maxBytes) return text;

  const lines = text.split("\n");
  const kept: string[] = [];
  let used = 0;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const cost = byteLength(lines[i]) + 1; // +1 是换行符
    if (used + cost > maxBytes) break;
    kept.unshift(lines[i]);
    used += cost;
  }
  if (kept.length === 0) return cutToBytes(lines[lines.length - 1], maxBytes);

  // 折叠提示行自己也占字节，必须先算进预算里，否则裁完反而超了
  const build = (keptLines: string[]) =>
    `… 前 ${lines.length - keptLines.length} 行因卡片体积超限未展示\n${keptLines.join("\n")}`;
  // 提示行装不下就从头部继续丢；丢到一行不剩就退回硬切（保最后一行，最新的步骤）
  while (kept.length > 0 && byteLength(build(kept)) > maxBytes) kept.shift();
  return kept.length > 0 ? build(kept) : cutToBytes(lines[lines.length - 1], maxBytes);
}

/** 连一行都放不下时的最后手段：按字节硬切（toString 会丢掉不完整的多字节尾部） */
function cutToBytes(text: string, maxBytes: number): string {
  return `${Buffer.from(text, "utf8").subarray(0, Math.max(0, maxBytes - 3)).toString("utf8")}…`;
}
