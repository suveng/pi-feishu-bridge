/**
 * 自然语言任务意图识别（2026-12-02 用户要求）：
 * 「通过自然语言，识别包含版本和任务池和任务集（非必填）等关键词，自动填充这些关键词，弹出面板」。
 *
 * 为什么要有这一层：斜杠命令只有记得住的人才会用；团队实际说法是
 * 「建任务到 1.3.6 任务集并拉群」这种整句。命中后不再交给 LLM 猜，
 * 而是直接把池 / 任务集 / 版本预填进卡片，由人点一下确认 —— 既省 token，
 * 也避免「模型理解成别的版本号」这类偏差。
 *
 * 硬约束（误判会吞掉用户消息，所以门槛必须严）：
 *   1. 必须同时命中「动作词」与「结构词」，只说「任务池怎么样」不触发；
 *   2. 含疑问词（吗 / 怎么 / 为什么 / ? …）一律不触发 —— 那是在讨论，不是在下单；
 *   3. 文本长度超过 MAX_TEXT 视为讨论贴，不触发；
 *   4. 含元话语词（修改 / 逻辑 / 概念 / 插件 …）不触发 —— 那是在描述规则，不是下单。
 *
 * 纯函数、不读盘：可用性（任务集是否存在、版本是否进行中）由调用方查好后一起塞进卡片。
 */

/** 超过这个长度就当作讨论/汇报，不做下单解析 */
const MAX_TEXT = 600;

/** 疑问词：出现任意一个都说明用户是在问，不是在派活 */
const QUESTION_HINTS = ["?", "？", "吗", "能不能", "可否", "怎么", "为什么", "如何", "是不是", "有没有", "要不要"];

/**
 * 元话语词：出现任意一个就说明这条是「讨论 / 改造插件 / 讲口径」，不是在派活。
 *
 * 2026-12-03 修的真事故：用户发「修改飞书桥接插件，不是让你建任务，任务池相关逻辑修改：
 * 任务集不归属于任务池，任务集可以加任务池的任务进去」——「加任务池的任务」命中了旧的动作词
 * 正则，插件当成入池下单弹了「确认建任务」卡片，用户连问三次「你怎么又给我建任务了」。
 * 宁可少弹一次卡（用户还能手打 /pool-new），也不能把讨论句变成下单。
 */
const META_HINTS = [
  "修改", "改成", "调整为", "调整", "逻辑", "概念", "含义", "定义", "口径",
  "不是让你", "不允许", "不能", "禁止", "插件", "代码", "重构", "应该是", "需求是",
];

/**
 * 动作词：真的在要求「建一条任务 / 拉群 / 推进版本」。
 *
 * 比旧版严在两处：
 *   ① 「建任务」后面跟「池 / 集 / 列表 / 面板」是名词复合（建任务集、建任务池面板），不是下单；
 *   ② 「加 / 提 / 报 / 开」必须带「一 / 个 / 条 / 到 / 进」这类量词或方向词才算派活
 *      —— 「加任务池的任务进去」这种描述性说法就此不再命中。
 */
const ACTION_PATTERN =
  /(?:建|新建|创建)[^。；;，,]{0,4}(?:任务|需求|缺陷|bug|BUG|单)(?!池|集|列表|面板)|(?:加|提|报|开|录入|登记)[^。；;，,]{0,3}(?:一|个|条|到|进)[^。；;，,]{0,4}(?:任务|需求|缺陷|bug|BUG|单)|拉群|建群|开群|拉个群|推进到/;

/** 结构词：出现「任务集」这类能预填的字段，就不必依赖下面的记录类说法 */
const STRUCTURE_PATTERN = /(任务集|任务集合|版本池|临时池|版本\s*[A-Za-z0-9._-]{1,20})/;

/**
 * 入口 D（2026-12-09 黄智样要求）：需求群里产出需求后，一句「记一个需求 / 登记一下这个需求」
 * 就该弹登记卡，不需要同时说出任务集名。
 *
 * 门槛仍要严：只有「记录类动词 + 需求/任务」紧邻出现才算，闲聊里提到「需求」不会触发；
 * 放在疑问词与元话语词拦截之后，与其它下单句同一套过滤。
 */
const RECORD_PATTERN =
  /(?:记一下|记录一下|记个|记一个|记下|登记一下|登记|录入一下)[^。；;，,]{0,8}(?:需求|任务|缺陷|bug|BUG)|(?:需求|任务|缺陷|bug|BUG)[^。；;，,]{0,6}(?:记一下|记录一下|登记一下|录入一下|记个|记下)/;

/** 任务集名里不允许出现的字符（空白与标点） */
const NAME_STOP = /[\s，,。；;、:：/\\|()（）【】\[\]"'“”‘’]/;

export type PoolName = "临时池" | "版本池";

export type PoolIntent = {
  /** 任务描述：把指令片段剔掉之后剩下的正文，可能为空串 */
  desc: string;
  /** 进哪个池：显式说了就听，否则有版本/任务集就当版本池 */
  pool: PoolName;
  /** 任务集（非必填） */
  collection?: string;
  /** 要推进到的版本（非必填） */
  version?: string;
  /** 是否要求拉群 */
  wantGroup: boolean;
  /** 命中的原句，调试与卡片展示用（截断到 120 字） */
  source: string;
};

/** 版本号：1.3.6 / v1.2 / 2026.11，与 pool-cards.ts 的 VERSION_PATTERN 同口径 */
const VERSION_TOKEN = /^v?(\d+(?:\.\d+){1,2})$/;

function cleanName(raw: string): string | undefined {
  const value = raw.trim().replace(/^[「『"“']|[」』"”']$/g, "").trim();
  if (!value) return undefined;
  if (NAME_STOP.test(value)) return undefined;
  if (value.length > 30) return undefined;
  return value;
}

/** 抽任务集：优先「到 X 任务集 / X 任务集」，再「任务集 X」 */
function extractCollection(text: string): string | undefined {
  const before = text.match(/(?:到|进|入|归到|归入|挂到|放进)\s*([^\s，,。；;、]{1,30}?)\s*任务集/);
  if (before) {
    const name = cleanName(before[1]);
    if (name) return name;
  }
  const suffix = text.match(/([^\s，,。；;、]{1,30}?)\s*任务集/);
  if (suffix) {
    const name = cleanName(suffix[1]);
    // 「建任务到 1.3.6 任务集」里的前缀可能是动词，过滤掉明显的动词残片
    if (name && !/^(建|新建|创建|加到|加|提|报)$/.test(name)) return name;
  }
  const after = text.match(/任务集\s*(?:[:：=]|叫|名为|是)?\s*([^\s，,。；;、]{1,30})/);
  if (after) {
    const name = cleanName(after[1]);
    if (name) return name;
  }
  return undefined;
}

/** 抽版本号：句中独立出现的 x.y（collection 本身是版本号时也认） */
function extractVersion(text: string, collection?: string): string | undefined {
  if (collection) {
    const m = collection.match(VERSION_TOKEN);
    if (m) return m[1];
  }
  const hit = text.match(/\bv?(\d+(?:\.\d+){1,2})\b/);
  return hit ? hit[1] : undefined;
}

/** 抽池：显式优先，否则按有没有版本/任务集推断 */
function extractPool(text: string, hasVersionOrCollection: boolean): PoolName {
  if (/临时池/.test(text)) return "临时池";
  if (/版本池/.test(text)) return "版本池";
  return hasVersionOrCollection ? "版本池" : "临时池";
}

/** 是否要求拉群 */
function wantsGroup(text: string): boolean {
  return /拉群|建群|开群|拉个群|并拉|再拉/.test(text);
}

/**
 * 抽任务描述：把「建任务到 X 任务集并拉群」这类指令片段从原句里剔掉。
 * 用户常把问题描述和指令写在一句里（「…先定位一下并修复 / 建任务到 1.3.6 任务集并拉群」），
 * 前半段就是任务正文，要原样保留进卡片输入框。
 */
function extractDesc(text: string): string {
  const segments = text.split(/\s*\/\s*|\n+/).map((item) => item.trim()).filter(Boolean);
  const instruction = /(?:建|新建|创建|加|提|报|开)[^，,。；;]{0,6}(?:任务|需求|缺陷|bug|BUG|群)|拉群|建群|开群|推进到|任务集|版本池|临时池/;
  const kept = segments.filter((item) => !instruction.test(item));
  const body = (kept.length > 0 ? kept.join(" / ") : segments.join(" / "))
    .replace(/(?:建|新建|创建|加|提|报|开)[^，,。；;]{0,6}(?:任务|需求|缺陷|bug|BUG|群)/g, " ")
    .replace(/(?:到|进|入|归到|归入|挂到|放进)\s*[^\s，,。；;、]{1,30}?\s*任务集/g, " ")
    .replace(/[^\s，,。；;、]{1,30}?\s*任务集/g, " ")
    .replace(/任务集\s*(?:[:：=]|叫|名为|是)?\s*[^\s，,。；;、]{1,30}/g, " ")
    .replace(/[并再]?\s*(?:拉群|建群|开群|拉个群)/g, " ")
    .replace(/[并再]?\s*推进到\s*[A-Za-z0-9._-]{1,20}/g, " ")
    .replace(/版本池|临时池/g, " ")
    .replace(/\s{2,}/g, " ")
    .replace(/^[\s/，,。；;、:：]+|[\s/，,。；;、:：]+$/g, "")
    .trim();
  // 只剩标点或过短（1 个字）视为没写正文，让用户在卡片里补
  return body.length >= 2 ? body.slice(0, 200) : "";
}

/**
 * 解析一句话是否在「下单建任务」。
 * 命中返回预填字段，否则返回 undefined（调用方照常交给 LLM，不改变原有行为）。
 */
export function parsePoolIntent(text: string): PoolIntent | undefined {
  const raw = (text || "").trim();
  if (!raw || raw.length > MAX_TEXT) return undefined;
  if (QUESTION_HINTS.some((hint) => raw.includes(hint))) return undefined;
  // 元话语（改插件 / 讲口径 / 否定句）先拦：这类句子常同时含动作词与结构词，误判代价最高
  if (META_HINTS.some((hint) => raw.includes(hint))) return undefined;
  // 结构词优先：说了任务集/版本就按原口径走；没说但命中「记一个需求」这类明确口令，也允许弹卡
  const recordLike = RECORD_PATTERN.test(raw);
  if (!ACTION_PATTERN.test(raw) && !recordLike) return undefined;
  if (!STRUCTURE_PATTERN.test(raw) && !recordLike) return undefined;

  const collection = extractCollection(raw);
  const version = extractVersion(raw, collection);
  const pool = extractPool(raw, Boolean(collection || version));

  return {
    desc: extractDesc(raw),
    pool,
    collection,
    version,
    wantGroup: wantsGroup(raw),
    source: raw.slice(0, 120),
  };
}

/** 卡片回调的统一解析：把用户在卡片上改过的字段覆盖回预填值 */
export function readPoolIntentForm(fields: Record<string, unknown> | undefined): PoolIntent | undefined {
  if (!fields) return undefined;
  // 飞书 form_submit 的字段有时直接平铺，有时包在 form 里（与 submittedPoolTaskCount 同口径）
  const flat = (
    fields.form && typeof fields.form === "object" ? fields.form : fields
  ) as Record<string, unknown>;
  const desc = typeof flat.nl_desc === "string" ? flat.nl_desc.trim() : "";
  const poolRaw = flat.nl_pool === "版本池" ? "版本池" : "临时池";
  const collectionRaw = typeof flat.nl_collection === "string" ? flat.nl_collection.trim() : "";
  // 版本有两条来源（与 `/pool` 推进卡同口径）：下拉选中的已有版本 `nl_version`、手填的新版本号 `nl_version_input`；
  // 输入框留空才用下拉 —— 手填优先，否则「选了下拉又填了输入框」时分不清用户想要哪个。
  const versionPicked = typeof flat.nl_version === "string" ? flat.nl_version.trim() : "";
  const versionTyped = typeof flat.nl_version_input === "string" ? flat.nl_version_input.trim() : "";
  const versionRaw = versionTyped || versionPicked;
  const groupRaw = flat.nl_group;
  if (!desc) return undefined;
  return {
    desc,
    pool: poolRaw as PoolName,
    collection: collectionRaw && collectionRaw !== "__none__" ? collectionRaw : undefined,
    version: versionRaw && versionRaw !== "__skip__" ? versionRaw : undefined,
    wantGroup: groupRaw === "yes" || groupRaw === true || groupRaw === "true",
    source: "",
  };
}
