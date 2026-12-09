/**
 * 发版审查：七套固定口径、群名、开群说明与审查提示词（纯函数，不碰 IO）。
 *
 * 口径原文由需求方逐字给定（`01-需求-2.md` §1），**不许改写** —— 审查结论的质量全靠这段原文，
 * 改一个词就可能让模型输出技术细节或漏掉「按优先级」。
 *
 * 为什么口径固定不可增删：2026-12-02 需求方明确「7 条提示词固定、只允许勾选启用」，
 * 面板上不做增删改，避免每个版本口径漂移、结论无法横向对比。
 */
import { MAX_GROUP_MEMBERS, MAX_GROUP_NAME, versionPrefix } from "./group-provision.ts";

/** 一套审查口径的标识（存进 `版本审查.json` 的 key，改了就等于丢历史） */
export type ReviewKind =
  | "experience"
  | "compat"
  | "conflict"
  | "config"
  | "currency"
  | "google"
  | "performance";

export type ReviewKindDef = {
  kind: ReviewKind;
  /** 群名与面板上的中文名 */
  name: string;
  /** 需求方给的原文，逐字使用 */
  prompt: string;
};

/** 七套口径，顺序即面板顺序；第 6 条额外要求「拿不准只给政策名称，不编 URL」 */
export const REVIEW_KINDS: ReviewKindDef[] = [
  {
    kind: "experience",
    name: "体验审查",
    prompt:
      "检查即将发布的任务，用户视角是否有体验不好的地方，按影响优先级列出，用简洁的语言描述，不要带有技术说明。",
  },
  {
    kind: "compat",
    name: "新旧版本审查",
    prompt:
      "检查即将发版任务是否有影响旧版本使用的场景，有的话按优先级给我列出来，用简洁的语言描述，不要带有技术说明。",
  },
  {
    kind: "conflict",
    name: "功能冲突审查",
    prompt:
      "检查即将发布的任务与已上线功能是否有冲突或其他影响，有的话按优先级给我列出来，用简洁的语言描述，不要带有技术说明。",
  },
  {
    kind: "config",
    name: "发布前配置审查",
    prompt:
      "检查即将发布的任务是否存在相关配置需要上线前完成配置的，查阅配置状态告知我哪些漏配了，用简洁的语言描述，不要带有技术说明。",
  },
  {
    kind: "currency",
    name: "货币类型使用审查",
    prompt:
      "检查即将发布的任务是否存在涉及货币类型变动，如果有的话，请检查是否有映射对应的货币变动类型，是否与线上货币类型 ID 冲突，用简洁的语言描述，不要带有技术说明。",
  },
  {
    kind: "google",
    name: "谷歌审核风险审查",
    prompt:
      "检查即将发布的任务是否存在谷歌审核风险，有的话按优先级给我列出来并附带谷歌政策原文地址，用简洁的语言描述，不要带有技术说明。",
  },
  {
    kind: "performance",
    name: "代码性能问题审查",
    prompt: "检查即将发布的任务是否存在性能问题。",
  },
];

/** 谷歌政策总目录：模型拿不准具体条款时只给这个入口，不许自己编 URL */
/** 播报里最多列多少个需求名：群消息一行太长没人看，超出给总数 */
export const MAX_ANNOUNCE_NEEDS = 20;

export const GOOGLE_POLICY_INDEX = "https://support.google.com/googleplay/android-developer/topic/9858052";

const KIND_BY_KEY = new Map(REVIEW_KINDS.map((def) => [def.kind, def]));

/** 按 key 取口径定义（未知 key 返回 undefined，回调侧要能静默忽略） */
export function findReviewKind(kind: string): ReviewKindDef | undefined {
  return KIND_BY_KEY.get(kind as ReviewKind);
}

/**
 * 勾选解析结果。
 *
 * 注意：本仓 `tsconfig` 是 `strict:false`，**判别联合收窄不生效**（`if (!x.ok) x.error` 会报 TS2339），
 * 所以这里用「单一类型 + 可选 error」，不要让调用方依赖类型收窄。
 */
export type ReviewSelection = { ok: boolean; kinds: ReviewKindDef[]; error?: string };

/**
 * 解析卡片回传的勾选值。
 *
 * 飞书卡片做不到「不勾就禁用提交」，所以「一套都没勾」必须在服务端拒绝：
 * 这里返回 `ok:false` 加一句给人看的说明，调用方直接回给用户，不建群、不跑会话。
 * 去重、按面板顺序、丢弃未知 key（卡片版本比代码新时不会炸）。
 */
export function parseReviewSelection(raw: unknown): ReviewSelection {
  if (!Array.isArray(raw)) return { ok: false, kinds: [], error: "至少勾选一套审查" };
  const picked = new Set(raw.filter((v): v is string => typeof v === "string"));
  const kinds = REVIEW_KINDS.filter((def) => picked.has(def.kind));
  if (kinds.length === 0) return { ok: false, kinds: [], error: "至少勾选一套审查" };
  return { ok: true, kinds };
}

/** 审查群一次最多拉的人数（飞书建群上限留余量，与 group-provision 的 MAX_GROUP_MEMBERS 同口径） */
export const REVIEW_MEMBER_LIMIT = MAX_GROUP_MEMBERS;

/**
 * 算审查群成员：操作人 + 需求提出人 + 能使用 KK 的全体成员，去重后保持「先本人后全体」的顺序。
 *
 * 七套群拉的是同一批人，所以只在进入循环前算一次（逐套去查通讯录会白打七次接口）。
 * 超限时**少拉人不失败**，`truncated` 回传到开场白里写清「有 N 人没拉进来」。
 */
export function buildReviewMembers(input: {
  visible: string[];
  /** 需求提出人 */
  requesters?: string[];
  /** 需求上的阶段责任人（产品 / 开发 / 测试），与需求群口径一致 */
  owners?: string[];
  /** 调起审查的人等额外成员 */
  memberOpenIds?: string[];
  limit?: number;
}): { members: string[]; truncated: number } {
  const limit = input.limit ?? REVIEW_MEMBER_LIMIT;
  const ordered = [
    ...(input.memberOpenIds ?? []),
    ...(input.owners ?? []),
    ...(input.requesters ?? []),
    ...input.visible,
  ].filter(Boolean);
  const unique = Array.from(new Set(ordered));
  if (unique.length <= limit) return { members: unique, truncated: 0 };
  return { members: unique.slice(0, limit), truncated: unique.length - limit };
}

/** 审查群名：`v1.3.6-体验审查`（版本统一带 v，超长截断，口径名必须保住） */
export function reviewGroupName(version: string, def: ReviewKindDef, maxLength = MAX_GROUP_NAME): string {
  const prefix = versionPrefix(version);
  const name = `${prefix}-${def.name}`;
  if (name.length <= maxLength) return name;
  const keep = Math.max(0, maxLength - def.name.length - 1);
  return `${prefix.slice(0, keep)}-${def.name}`;
}

/** 开群说明：版本、口径、待发布清单、归集与未归属条数 */
export function buildReviewIntro(input: {
  version: string;
  kindName: string;
  needs: Array<{ id: string; name: string }>;
  viaCollection: number;
  unassigned: number;
  memberTruncated?: number;
}): string {
  const version = versionPrefix(input.version);
  const list = input.needs.length
    ? input.needs.map((n, i) => `${i + 1}. ${n.name}（${n.id}）`).join("\n")
    : "（无待发布需求）";
  const lines = [
    `本群审查版本 ${version} 的 ${input.needs.length} 个待发布需求：`,
    list,
    `审查口径：${input.kindName}`,
  ];
  if (input.viaCollection > 0) lines.push(`其中 ${input.viaCollection} 条按任务集归属计入本版本。`);
  if (input.unassigned > 0) lines.push(`另有 ${input.unassigned} 条未归属任何版本的需求（不计入本次审查）。`);
  if (input.memberTruncated && input.memberTruncated > 0) {
    lines.push(`群成员按上限 ${MAX_GROUP_MEMBERS} 人截断，少拉 ${input.memberTruncated} 人。`);
  }
  lines.push("机器人会按口径跑完审查，结论 @所有人 发在本群。");
  return lines.join("\n");
}

/**
 * 审查提示词：把需求池绝对路径、版本、清单、口径原文、结论要求一次讲清。
 *
 * 刻意**不禁止**模型用 `feishu_ask` 追问 —— 口径里「查阅配置状态」这类动作可能真缺信息，
 * 禁止追问只会让它编答案；群内追问比编造结论安全。
 */
export function buildReviewPrompt(input: {
  poolRoot: string;
  version: string;
  def: ReviewKindDef;
  needs: Array<{ id: string; name: string; dir: string }>;
}): string {
  const version = versionPrefix(input.version);
  const list = input.needs.map((n) => `- ${n.name}（${n.id}）· ${n.dir}`).join("\n");
  const lines = [
    `[发版审查] 版本 ${version} · ${input.def.name}`,
    "",
    `需求池根目录：${input.poolRoot}`,
    `审查对象：本版本「待发布」的 ${input.needs.length} 个需求`,
    list,
    "",
    "审查口径（原文，严格照此执行）：",
    input.def.prompt,
  ];
  if (input.def.kind === "google") {
    lines.push(`政策地址拿不准时只给政策名称并附总目录 ${GOOGLE_POLICY_INDEX}，**不许自己编 URL**。`);
  }
  lines.push(
    "",
    "输出要求：",
    "1. 先给一句结论（有没有问题、几条）；",
    "2. 有问题的按影响优先级从高到低编号列出，每条一句话说清「什么场景 + 什么后果」；",
    "3. 不要写类名/文件名/接口名等技术说明；确实没有问题的项写「未发现问题」；",
    "4. 需要查代码或配置就自己查（需求目录与仓库都在当前工作区）。",
  );
  return lines.join("\n");
}

/** 结语（@所有人）：成功与失败都要发，失败要写明原因（R6） */
export function buildReviewDoneText(input: {
  version: string;
  kindName: string;
  ok: boolean;
  answer?: string;
  error?: string;
}): string {
  const head = `<at user_id="all">所有人</at> ${versionPrefix(input.version)} ${input.kindName}`;
  if (!input.ok) {
    return [head, "审查没跑完。", `原因：${input.error || "未知错误"}`, "可重新发起这一套审查。"].join("\n");
  }
  const answer = (input.answer || "").trim();
  return [head, answer || "审查已完成，但模型没有输出结论，请重新发起。"].join("\n");
}

/** 版本完结播报（@所有人） */
export function buildCompleteAnnouncement(input: {
  version: string;
  total: number;
  forceNoNeeds?: boolean;
  /** 版本内需求名（R11 要求播报里列出需求名；太多时只列前若干个） */
  needs?: string[];
}): string {
  const version = versionPrefix(input.version);
  if (input.forceNoNeeds) {
    return `<at user_id="all">所有人</at> ${version} 版本已完成（本版本无需求，已人工关闭）。`;
  }
  const names = (input.needs ?? []).filter(Boolean);
  const shown = names.slice(0, MAX_ANNOUNCE_NEEDS);
  const rest = names.length - shown.length;
  const list = shown.length > 0 ? `\n需求：${shown.join("、")}${rest > 0 ? ` 等 ${names.length} 个` : `（共 ${names.length} 个）`}` : "";
  return `<at user_id="all">所有人</at> ${version} 版本已完成，共 ${input.total} 个需求全部上线。${list}`;
}

/**
 * 任务集关闭播报（@所有人）。
 *
 * 2026-12-09 口径：任务集是版本批次的管理单元，发版归档完毕后才关闭，
 * 所以文案说「任务集已关闭」而不是「版本已完成」。
 */
export function buildCollectionClosedAnnouncement(input: {
  collection: string;
  total: number;
  forceNoNeeds?: boolean;
  needs?: string[];
}): string {
  const name = `任务集「${input.collection.trim()}」`;
  if (input.forceNoNeeds) {
    return `<at user_id="all">所有人</at> ${name}已关闭（集内无任务，已人工关闭）。`;
  }
  const names = (input.needs ?? []).filter(Boolean);
  const shown = names.slice(0, MAX_ANNOUNCE_NEEDS);
  const rest = names.length - shown.length;
  const list = shown.length > 0 ? `\n需求：${shown.join("、")}${rest > 0 ? ` 等 ${names.length} 个` : `（共 ${names.length} 个）`}` : "";
  return `<at user_id="all">所有人</at> ${name}已关闭，共 ${input.total} 个需求全部上线。${list}`;
}
