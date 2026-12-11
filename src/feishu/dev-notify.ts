/**
 * 开发通知群（自定义机器人 webhook）—— 版本审查结论的唯一出口。
 *
 * 背景（2026-12-11 黄智样定）：版本审查不再建群，七套结论汇总成一条发到开发通知群。
 * 为什么走 webhook 而不是 bot 发群消息：桥接机器人在全部所在群里搜「开发」「通知」均 0 命中，
 * 它没有被拉进那个群；而开发通知群已有打包用的自定义机器人 webhook（vkk 仓
 * `vkk_client_flutter/scripts/config/feishu.env` 的 FEISHU_WEBHOOK_URL），复用即零配置。
 * 代价：webhook 只能发纯文本，没有卡片与按钮。
 */

import type { ReviewRunResult } from "./release-review-runner.ts";

/** 单条文本消息的安全上限：飞书上限远大于此，但一条几千字在群里没法读，宁可按套截断 */
const MAX_SUMMARY_CHARS = 3000;
/** 单套结论保留的字符数：群里看摘要，全文回会话里看 */
const PER_KIND_CHARS = 320;
/** 最多拆几条：拆太多等于刷屏，超出部分明确写「省略」 */
const MAX_SEGMENTS = 5;

export type DevNotifyResult = { ok: boolean; error?: string };

/** 发一条纯文本到 webhook；返回是否真的成功（HTTP 200 且 code=0） */
export async function sendDevNotify(
  webhookUrl: string,
  text: string,
  fetchImpl: typeof fetch = fetch,
): Promise<DevNotifyResult> {
  const url = webhookUrl.trim();
  if (!url) return { ok: false, error: "没有配置开发通知群 webhook（config 的 devNotifyWebhook）" };
  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ msg_type: "text", content: { text } }),
      signal: AbortSignal.timeout(8000),
    });
    const raw = await res.text();
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}：${raw.slice(0, 200)}` };
    // 自定义机器人返回 {StatusCode:0,StatusMessage:"success"}；新版也带 code:0
    let body: { code?: number; StatusCode?: number; msg?: string; StatusMessage?: string } = {};
    try {
      body = JSON.parse(raw) as typeof body;
    } catch {
      return { ok: false, error: `返回不是 JSON：${raw.slice(0, 200)}` };
    }
    const code = body.code ?? body.StatusCode;
    if (code === 0) return { ok: true };
    return { ok: false, error: `${code ?? "?"} ${body.msg ?? body.StatusMessage ?? raw.slice(0, 200)}` };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** 把一套结论压成一行摘要：去换行、去 markdown 标题符号、超长截断 */
function condense(answer: string, limit = PER_KIND_CHARS): string {
  const flat = answer
    .replace(/\r/g, "")
    .split("\n")
    .map((line) => line.replace(/^[#>\-*\s]+/, "").trim())
    .filter(Boolean)
    .join("；");
  if (flat.length <= limit) return flat;
  return `${flat.slice(0, limit)}…`;
}

/**
 * 拼汇总文本：一条消息说清「哪一版、几套、谁失败、失败原因」，通过的只给摘要。
 * 不加 markdown 表格（群内纯文本渲染不出表格）。
 */
export function buildReviewSummaryText(input: {
  version: string;
  needCount: number;
  results: ReviewRunResult[];
  answers?: Record<string, string>;
  atAll?: boolean;
  now?: Date;
}): string {
  const { version, needCount, results } = input;
  const passed = results.filter((item) => item.ok).length;
  const failed = results.length - passed;
  const lines: string[] = [];
  if (input.atAll !== false) lines.push('<at user_id="all">所有人</at>');
  lines.push(`📋 发版审查结果 · ${version}`);
  lines.push(`待发布需求 ${needCount} 条 · 共 ${results.length} 套，通过 ${passed}，失败 ${failed}`);
  if (results.length === 0) lines.push("（没有跑任何一套）");
  results.forEach((item, index) => {
    const mark = item.ok ? "✅" : "❌";
    const head = `${index + 1}. ${item.kindName} ${mark}`;
    if (!item.ok) {
      lines.push(`${head} ${condense(String(item.error ?? "未知原因"), 160)}`);
      return;
    }
    const answer = condense(input.answers?.[item.kind] ?? "");
    lines.push(answer ? `${head} ${answer}` : `${head}（模型没有输出结论）`);
  });
  const text = lines.join("\n");
  if (text.length <= MAX_SUMMARY_CHARS) return text;
  // 超长时按行累加到上限，剩下的写「省略」，避免把一条几千字的消息硬塞进群
  const out: string[] = [];
  let used = 0;
  for (const line of lines) {
    if (used + line.length + 1 > MAX_SUMMARY_CHARS) {
      out.push(`…其余 ${results.length - out.length + 1} 套结果省略，全文见会话内回执`);
      break;
    }
    out.push(line);
    used += line.length + 1;
  }
  return out.join("\n");
}

/** 被段数上限截断时补在末尾的说明（长度要从预算里提前扣掉，否则最后一段会超限） */
const SPLIT_NOTE = "\n…（后续内容省略，全文见会话内回执）";

/** 超长文本按行切段（飞书单条消息体量有限，一次审查最多拆 MAX_SEGMENTS 条） */
export function splitDevNotifyText(text: string, limit = MAX_SUMMARY_CHARS): string[] {
  if (text.length <= limit) return [text];
  // 给尾注留出空间：否则第 5 段拼上说明后就超出 limit 了
  const budget = Math.max(200, limit - SPLIT_NOTE.length);
  const segments: string[] = [];
  let current = "";
  for (const line of text.split("\n")) {
    // 单行就超预算：按字符硬切，否则这一段永远压不下来
    for (let rest = line; ; ) {
      const room = budget - (current ? current.length + 1 : 0);
      if (rest.length <= room) {
        current = current ? `${current}\n${rest}` : rest;
        break;
      }
      if (current) {
        segments.push(current);
        current = "";
        if (segments.length >= MAX_SEGMENTS) break;
        continue;
      }
      segments.push(rest.slice(0, budget));
      rest = rest.slice(budget);
      if (segments.length >= MAX_SEGMENTS) break;
    }
    if (segments.length >= MAX_SEGMENTS) break;
  }
  if (current && segments.length < MAX_SEGMENTS) segments.push(current);
  if (segments.length >= MAX_SEGMENTS) {
    segments[MAX_SEGMENTS - 1] = `${segments[MAX_SEGMENTS - 1]}${SPLIT_NOTE}`;
  }
  return segments;
}

/** 一次发完（必要时分段）；任一段失败即返回失败，错误里带第几段 */
export async function sendDevNotifyText(
  webhookUrl: string,
  text: string,
  fetchImpl: typeof fetch = fetch,
): Promise<DevNotifyResult> {
  const segments = splitDevNotifyText(text);
  for (let index = 0; index < segments.length; index += 1) {
    const sent = await sendDevNotify(webhookUrl, segments[index], fetchImpl);
    if (!sent.ok) {
      return { ok: false, error: segments.length > 1 ? `第 ${index + 1}/${segments.length} 段：${sent.error}` : sent.error };
    }
  }
  return { ok: true };
}
