/**
 * /search 消息搜索的卡片：授权卡（OAuth 链接 + 白名单引导）、结果卡（片段/会话/链接/时间 + 分页）、
 * 错误卡（无结果 / API 错误 / 缺权限去授权）、授权成功回执卡。
 *
 * 按钮 value.action 以 `pi_feishu_search_` 开头，card-actions.ts 按前缀分派给 FeishuSearchService。
 * **安全不靠隐藏按钮**：分页/重新授权按钮在服务端过 owner 门 + 私聊门（fail-closed，PR #9/#11/#13 口径），
 * 卡片被转发到群或被他人点击一律拒绝。分页只带 sid，query/page_token 留在服务端会话里。
 * 卡片与日志绝不出现 access_token / refresh_token / code / state 的值。
 */
import { sharedCardConfig } from "./cards.ts";
import { chatLink } from "./search-oauth.ts";
import type { Domain } from "./types.ts";

export type SearchActionValue =
  | { action: "pi_feishu_search_next"; sid: string }
  | { action: "pi_feishu_search_reauth" };

const ACTION_PREFIX = "pi_feishu_search_";
const KNOWN_ACTIONS = new Set(["pi_feishu_search_next", "pi_feishu_search_reauth"]);

export function isSearchActionValue(value: unknown): boolean {
  return Boolean(
    value && typeof value === "object"
    && typeof (value as { action?: unknown }).action === "string"
    && ((value as { action: string }).action).startsWith(ACTION_PREFIX),
  );
}

export function parseSearchActionValue(value: unknown): SearchActionValue | undefined {
  if (!isSearchActionValue(value)) return undefined;
  const v = value as { action: string; sid?: unknown };
  if (!KNOWN_ACTIONS.has(v.action)) return undefined;
  if (v.action === "pi_feishu_search_next") {
    if (typeof v.sid !== "string" || !v.sid.trim()) return undefined;
    return { action: "pi_feishu_search_next", sid: v.sid };
  }
  return { action: "pi_feishu_search_reauth" };
}

function button(label: string, value: SearchActionValue, type: "primary" | "default" | "danger" = "default") {
  return { tag: "button", text: { tag: "plain_text", content: label }, type, value };
}
function linkButton(label: string, url: string) {
  return { tag: "button", text: { tag: "plain_text", content: label }, type: "primary", url };
}
function md(content: string) {
  return { tag: "markdown", content };
}
function actions(...buttons: any[]) {
  return { tag: "action", actions: buttons };
}
function shell(title: string, template: string, elements: any[]) {
  return {
    config: sharedCardConfig(),
    header: { template, title: { tag: "plain_text", content: title } },
    elements,
  };
}

const PRIVACY_FOOTER = "搜索仅能看到**你本人可见**的消息（用你自己的 user_access_token）；命令与按钮仅**本人**在**私聊**可用，转发到群或被他人点击会被拒绝。";

/* ---------------- 授权卡 ---------------- */

export type SearchAuthCardArgs = {
  authorizeUrl: string;
  consoleSafeUrl: string;
  consoleScopeUrl: string;
  redirectUri: string;
  note?: string;
};

/** 无有效用户令牌时的授权引导卡：OAuth 链接 + 白名单/权限两个人类步骤 + 刷新链接按钮。 */
export function buildSearchAuthCard(args: SearchAuthCardArgs): object {
  const elements: any[] = [];
  if (args.note) elements.push(md(args.note));
  elements.push(md([
    "消息搜索要用**你本人的用户身份**（user_access_token）调用，先完成一次授权：",
    "**第 1 步（必须你手动点）· 配置重定向 URL**：打开下方「安全设置」页，在 **重定向 URL** 区域添加下面这条地址（精确一致，含端口）：",
    `\`${args.redirectUri}\``,
    "**第 2 步 · 开通权限**：在「权限管理」开通 `search:message`（搜消息）与 `offline_access`（离线刷新），并**发布版本**使其生效。",
    "**第 3 步 · 授权**：点「去授权」，在飞书授权页同意后即自动跳回本机完成授权（授权码 5 分钟内有效、仅一次）。",
  ].join("\n")));
  elements.push(actions(
    linkButton("去授权", args.authorizeUrl),
    linkButton("安全设置（重定向 URL）", args.consoleSafeUrl),
  ));
  elements.push(actions(linkButton("权限管理（search:message）", args.consoleScopeUrl)));
  elements.push(actions(button("刷新授权链接", { action: "pi_feishu_search_reauth" })));
  elements.push(md("授权链接过期或点不开时，点「刷新授权链接」重新生成；等价命令：再发一次 `/search <关键词>`。"));
  elements.push({ tag: "hr" });
  elements.push(md(PRIVACY_FOOTER));
  return shell("🔐 消息搜索 · 需要授权", "wathet", elements);
}

/* ---------------- 结果卡 ---------------- */

export type SearchHit = {
  messageId: string;
  snippet: string;
  chatId?: string;
  chatName?: string;
  createTime?: string;
  isP2p?: boolean;
  type?: string;
};

export type SearchResultsCardArgs = {
  query: string;
  hits: SearchHit[];
  sid: string;
  hasMore: boolean;
  page: number;
  total?: number;
  notice?: string;
  domain?: Domain;
};

/** 把 display_info 里的 <h>关键词</h> 转成 markdown 加粗，去掉其余标签，转义并截断。 */
export function renderSnippet(displayInfo: string | undefined, maxLen = 220): string {
  if (!displayInfo) return "（无文本片段）";
  // 命中关键词被 <h>...</h> 包裹：先用占位符护住，去其余标签 + 转义 markdown 后再还原成加粗。
  let text = displayInfo.replace(/<h>([\s\S]*?)<\/h>/gi, "\u0001$1\u0002");
  text = text.replace(/<[^>]+>/g, "");
  text = text.replace(/[`*_~[\]]/g, "\\$&");
  text = text.replace(/\u0001/g, "**").replace(/\u0002/g, "**");
  text = text.replace(/\s+/g, " ").trim();
  if (text.length > maxLen) text = `${text.slice(0, maxLen)}…`;
  return text || "（无文本片段）";
}

function formatTime(iso?: string): string {
  if (!iso) return "时间未知";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("zh-CN", { hour12: false });
}

/** 搜索结果卡：每条片段 + 会话名 + 时间 + 「打开所在会话」深链（官方 chat applink，F4）；
 * hasMore 时给「下一页」按钮（只带 sid）。消息级定位不可用（token 不透明，见 search-oauth.ts）。 */
export function buildSearchResultsCard(args: SearchResultsCardArgs): object {
  const elements: any[] = [];
  const summary = [`关键词：**${escapeMd(args.query)}**`, `第 ${args.page} 页`];
  if (typeof args.total === "number") summary.push(`约 ${args.total} 条`);
  elements.push(md(summary.join("｜")));
  if (args.notice) elements.push(md(`ℹ️ ${escapeMd(args.notice)}`));
  if (!args.hits.length) {
    elements.push(md("这一页没有内容。"));
  } else {
    args.hits.forEach((hit, i) => {
      const chatLabel = hit.chatName ? escapeMd(hit.chatName) : (hit.chatId ? `会话 ${hit.chatId}` : "未知会话");
      const lines = [
        `**${(args.page - 1) * 10 + i + 1}. ${chatLabel}** · ${formatTime(hit.createTime)}`,
        renderSnippet(hit.snippet),
      ];
      if (hit.chatId) lines.push(`[打开所在会话](${chatLink(hit.chatId, args.domain)})`);
      elements.push(md(lines.join("\n")));
      if (i < args.hits.length - 1) elements.push({ tag: "hr" });
    });
  }
  if (args.hasMore) {
    elements.push(actions(button("下一页", { action: "pi_feishu_search_next", sid: args.sid }, "primary")));
  } else {
    elements.push(md("已是最后一页。"));
  }
  elements.push({ tag: "hr" });
  elements.push(md(PRIVACY_FOOTER));
  return shell(`🔎 消息搜索 · ${truncateTitle(args.query)}`, "blue", elements);
}

/* ---------------- 错误 / 缺权限 / 回执卡 ---------------- */

/** 无结果或一般 API 错误：清晰说明 + 重试指引（不带授权链接）。 */
export function buildSearchErrorCard(title: string, message: string, query?: string): object {
  const elements: any[] = [md(message)];
  if (query) elements.push(md(`关键词：\`${escapeMd(query)}\`。可换关键词再发 \`/search <关键词>\`。`));
  elements.push({ tag: "hr" });
  elements.push(md(PRIVACY_FOOTER));
  return shell(title, "orange", elements);
}

/** 缺权限（99991679 / 20027 等）：去授权引导卡（重新授权补充 scope）。 */
export function buildSearchScopeCard(args: SearchAuthCardArgs & { reason?: string }): object {
  const card = buildSearchAuthCard(args) as any;
  card.header = { template: "orange", title: { tag: "plain_text", content: "🔐 消息搜索 · 权限不足，请重新授权" } };
  if (args.reason) {
    card.elements.unshift(md(args.reason));
  }
  return card;
}

/** 授权成功回执（OAuth 回调后发到原会话）。 */
export function buildSearchAuthorizedCard(): object {
  return shell("✅ 消息搜索 · 授权成功", "green", [
    md([
      "已完成用户授权，令牌已安全保存（仅本人可用，过期自动刷新）。",
      "现在可以发送 `/search <关键词>` 搜索你可见的消息了。",
    ].join("\n")),
    { tag: "hr" },
    md(PRIVACY_FOOTER),
  ]);
}

/** 授权被拒绝 / 失败回执。 */
export function buildSearchAuthFailedCard(reason: string): object {
  return shell("⚠️ 消息搜索 · 授权未完成", "orange", [
    md(reason),
    md("可再发一次 `/search <关键词>` 获取新的授权链接。"),
    { tag: "hr" },
    md(PRIVACY_FOOTER),
  ]);
}

function escapeMd(text: string): string {
  return text.replace(/[`*_~[\]]/g, "\\$&");
}
function truncateTitle(text: string): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > 20 ? `${t.slice(0, 20)}…` : t;
}