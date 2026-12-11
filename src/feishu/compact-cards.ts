/**
 * /compact 的结果卡片（静态卡：无回调 value 按钮 → 不需要 card-actions.ts 分派）。
 *
 * 诚实口径（与会议/搜索卡一致）：
 * - 成功卡必须带压缩前后的 token 数字，并说清「历史保留、只是模型上下文变短」，
 *   绝不让人误以为会话被清空；
 * - 失败卡必须带具体原因（provider 报错文本原样展示），绝不裸一句「出错了」。
 */
import { sharedCardConfig } from "./cards.ts";
import type { CompactConversationResult } from "./runtime.ts";

function md(content: string) {
  return { tag: "markdown", content };
}

function card(template: string, title: string, elements: any[]) {
  return {
    config: sharedCardConfig(),
    header: { template, title: { tag: "plain_text", content: title } },
    elements,
  };
}

/** 与 /status 同口径的 token 缩写（97k / 1.2M） */
export function formatCompactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(0)}k`;
  return `${n}`;
}

/** 压缩成功卡：tokensBefore → estimatedTokensAfter + 历史保留说明 */
export function buildCompactSuccessCard(result: Extract<CompactConversationResult, { status: "compacted" }>) {
  const before = formatCompactTokens(result.tokensBefore);
  const after = result.estimatedTokensAfter != null ? formatCompactTokens(result.estimatedTokensAfter) : "未知";
  const elements: any[] = [
    md(`上下文 tokens：**${before} → ${after}**（压缩前 → 压缩后估算）`),
    md("完整会话历史仍保留在会话文件里，只是送给模型的上下文变短了；后续对话继续接着聊。"),
  ];
  if (result.instructions) {
    elements.push(md(`本次压缩重点：\n> ${result.instructions.replace(/\n/g, "\n> ")}`));
  }
  elements.push(md("上下文再次变长时可再发 `/compact`；想彻底从头开始用 `/new`。"));
  return card("green", "🗜 会话上下文已压缩", elements);
}

/** 压缩失败卡：具体原因原样展示（provider 报错 / 版本不支持等），附下一步指引 */
export function buildCompactFailureCard(reason: string) {
  return card("red", "❌ 会话压缩失败", [
    md(`原因：${reason}`),
    md("会话历史未受影响。可稍后重试 `/compact`；若持续失败，请检查模型服务是否可用（压缩本身也要调一次模型做总结）。"),
  ]);
}