/**
 * 正文里混进「工具调用报文」的兜底清洗。
 *
 * 2026-12-02 实测事故：模型把「发卡片」的请求手写成正文 XML，桥接照常把这段文字发进群，
 * 用户看到 `<feishu_ask>questions: [...]</feishu_ask>` 一坨乱码，还以为是桥接把卡片弄丢了。
 * 桥接这边没法从 XML 里还原出真实的工具调用（没有 askId、没有回调注册），
 * 所以只能做两件事：把这段报文从正文剔除，并告诉用户「刚才那条是格式错误」。
 *
 * 只认 pi 侧真实存在的工具标签，避免误伤正常正文里的 `<div>`、`<2>` 之类。
 */
const TAG_NAMES = [
  "feishu_ask",
  "feishu_stage_notify",
  "feishu_learn_approval_submit",
  "feishu_learn_approval_status",
  // 兼容层：别的问卷扩展注册的工具。桥接的提示词已改成优先 feishu_ask，但模型仍可能
  // 被系统提示/自身习惯带去调它（尤其走 ctx.ui.select/input 的扩展在飞书里是能用的），
  // 所以手写成正文的报文仍要清洗。保留它不代表推荐它。
  "ask_user_question",
  "invoke",
  "function_calls",
  "tool_call",
  "tool_calls",
  "tool_use",
] as const;

/** 成对出现的整块报文：`<feishu_ask …>…</feishu_ask>` */
const PAIRED_TAG_RE = new RegExp(
  `<\\s*(${TAG_NAMES.join("|")})\\b[^>]*>[\\s\\S]*?<\\s*\\/\\s*\\1\\s*>`,
  "gi",
);

/** 没闭合的开标签（模型写到一半被截断）：从标签处删到文末 */
const OPEN_TAG_RE = new RegExp(`<\\s*(${TAG_NAMES.join("|")})\\b[^>]*>`, "i");

export interface ToolTagLeakResult {
  /** 清洗后的正文（可以直接发出去） */
  cleaned: string;
  /** 命中的标签名（小写、去重、按出现顺序），空数组表示没泄漏 */
  leaked: string[];
  /** 被删掉的字符数，用于日志与「确实动过正文」的判据 */
  removedChars: number;
}

/**
 * 剔除正文里的工具调用报文。
 *
 * - 成对报文整块删除（内容可能是很长的 JSON）
 * - 只剩开标签时从该标签删到文末：这种泄漏基本都写在回复末尾，宁可少发也不发乱码
 * - 不含这些标签的正文原样返回（`removedChars === 0`）
 */
export function stripToolTagLeak(text: string): ToolTagLeakResult {
  if (!text) return { cleaned: text ?? "", leaked: [], removedChars: 0 };
  const leaked: string[] = [];
  const record = (tag: string) => {
    const name = String(tag ?? "").toLowerCase();
    if (name && !leaked.includes(name)) leaked.push(name);
  };
  const before = text.length;
  let cleaned = text.replace(PAIRED_TAG_RE, (_all: string, tag: string) => {
    record(tag);
    return "";
  });
  const open = OPEN_TAG_RE.exec(cleaned);
  if (open) {
    record(open[1]);
    cleaned = cleaned.slice(0, open.index);
  }
  if (leaked.length === 0) return { cleaned: text, leaked, removedChars: 0 };
  // 删块后会留下多余空行，压到最多两个换行，避免卡片正文顶部一片空白
  cleaned = cleaned.replace(/\n{3,}/g, "\n\n").trimEnd();
  return { cleaned, leaked, removedChars: before - cleaned.length };
}

/**
 * 给用户看的一句解释：告诉他刚才那串不是卡片坏了，而是模型把工具调用写成了文字。
 */
export function toolTagLeakNotice(tag: string): string {
  const name = String(tag || "工具").trim();
  return `> ⚠️ 上面那段 \`<${name}>\` 是我把工具调用写成了正文（已自动移除），不是卡片坏了。需要你选的话，我重新发一次卡片。`;
}
