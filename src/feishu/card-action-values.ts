/**
 * 卡片回调里的取值与兜底助手：把「按钮 value / 表单 formValue / 已发消息正文」里的信息
 * 还原成结构化数据。全部是纯函数或只读一次接口的薄封装，从 card-actions.ts 拆出来单独放
 * （card-actions.ts 已逼近 500 行硬上限）。
 *
 * 只被 card-actions.ts 与它的用例使用；外部想拿这两个 helper 仍然可以从 card-actions.ts 导入。
 */
import { debugLog } from "./debug.ts";
import type { AskSettleStatus } from "./ask.ts";
import { parseReviewPickCardVersion, type ReleaseCardAction } from "./release-cards.ts";
import { parseReviewSelection } from "./release-review.ts";
import type { FeishuTransport } from "./transport.ts";
import type { FeishuCardAction } from "./types.ts";

/** 已结算提问被再点时的卡片状态：答完保持绿，超时 / 已结束走灰 */
export function settledCardStatus(status: AskSettleStatus | undefined): "done" | "timeout" | "canceled" {
  if (status === "done") return "done";
  return status === "canceled" ? "canceled" : "timeout";
}

/** 已结算提问被再点时的文本提示：卡片刷新之外再交代一句，让用户不用猜 */
export function settledAskNotice(status: AskSettleStatus | undefined): string {
  if (status === "done") return "✅ 这个问题已经答过了，本次点击未生效。";
  if (status === "timeout") return "⌛ 这个提问已超时，本次点击不会生效。需要的话让 Agent 重新问一次。";
  return "⚠️ 这个提问已结束，本次点击未生效。需要的话让 Agent 重新问一次。";
}

export function parseAskAnswerActionValue(
  value: unknown,
): { askId: string; questionIndex: number; label: string } | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as any;
  if (raw.action !== "pi_feishu_ask_answer") return undefined;
  if (typeof raw.askId !== "string" || !raw.askId) return undefined;
  if (!Number.isInteger(raw.questionIndex)) return undefined;
  if (typeof raw.label !== "string" || !raw.label) return undefined;
  return { askId: raw.askId, questionIndex: raw.questionIndex, label: raw.label };
}

export function parseAskInputActionValue(value: unknown): { askId: string; questionIndex: number } | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as any;
  if (raw.action !== "pi_feishu_ask_input") return undefined;
  if (typeof raw.askId !== "string" || !raw.askId) return undefined;
  if (!Number.isInteger(raw.questionIndex)) return undefined;
  return { askId: raw.askId, questionIndex: raw.questionIndex };
}

/** 取表单容器提交的输入框文本；缺失或非字符串一律当空串 */
export function readFormInput(formValue: unknown, name: string): string {
  if (!formValue || typeof formValue !== "object") return "";
  const value = (formValue as Record<string, unknown>)[name];
  return typeof value === "string" ? value : "";
}

export function parseCopyMarkdownActionValue(value: unknown): { copySourceId: string } | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as any;
  if (raw.action !== "pi_feishu_copy_markdown") return undefined;
  if (typeof raw.copySourceId !== "string" || !raw.copySourceId) return undefined;
  return { copySourceId: raw.copySourceId };
}

/** 读消息正文的 URL。`card_msg_content_type=user_card_content` 决定拿到的是 2.0 完整卡
 * （有 header.title.content）还是飞书降级出的 1.0 视图（只有顶层 title），兜底解版本依赖它。 */
export function messageContentUrl(messageId: string): string {
  return `/open-apis/im/v1/messages/${messageId}?card_msg_content_type=user_card_content`;
}

/** 读一条已发出的消息正文（GET /open-apis/im/v1/messages/<id>），失败只记日志返回 undefined */
async function readMessageContent(transport: FeishuTransport, messageId: string): Promise<string | undefined> {
  try {
    const res = await transport.requestApi<{ data?: { items?: Array<{ body?: { content?: string } }> } }>({
      url: messageContentUrl(messageId),
      method: "GET",
    });
    return res?.data?.items?.[0]?.body?.content;
  } catch (error) {
    debugLog("feishu.review_pick.read_message_failed", { messageId, error: String(error) });
    return undefined;
  }
}

/** 从表单提交值里取勾选的审查口径（未知 key 丢弃；没勾返回空数组，提示交给 parseReviewSelection） */
export function kindsFromFormValue(formValue: unknown): string[] {
  const raw = formValue && typeof formValue === "object" ? (formValue as Record<string, unknown>).kinds : undefined;
  return parseReviewSelection(raw).kinds.map((def) => def.kind);
}

/**
 * 2.0 勾选卡提交后的兜底：恢复「要跑哪几套审查」。
 *
 * 为什么会走到这里：2.0 卡片表单提交时，按钮 behaviors 里的 value 可能被客户端整块丢弃
 * （arg-form 2026-12-10 实测同一现象），回调里只剩按钮 name 与 formValue。
 * 此时回读这条消息的卡片标题（`发版审查 · <版本>`）拿版本，勾选值取自 formValue，
 * 工作区用进程 cwd（daemon 的工作目录就是工作区根）。恢复不出来就返回 undefined，由调用方提示重开。
 */
export async function recoverReviewSubmitAction(input: {
  action: FeishuCardAction;
  transport: FeishuTransport;
}): Promise<ReleaseCardAction | undefined> {
  const { action, transport } = input;
  const content = await readMessageContent(transport, action.messageId);
  const version = parseReviewPickCardVersion(content);
  if (!version) {
    debugLog("feishu.review_pick.title_missing", { messageId: action.messageId, name: action.name });
    return undefined;
  }
  const selection = kindsFromFormValue(action.formValue);
  debugLog("feishu.review_pick.value_recovered", {
    messageId: action.messageId,
    version,
    kinds: selection.length,
  });
  return {
    op: "review-start",
    version,
    kinds: selection,
    cwd: process.cwd(),
  };
}
