/**
 * 命令面板卡片发到哪里（斜杠命令 / 自然语言入池 / 草稿自动弹卡共用的唯一判定）。
 *
 * 回归背景（2026-12-11 黄智样反馈）：在话题群里发 `/set`，弹出的需求入池面板
 * 用 `createCard(chatId)` 平铺发送，飞书把它落在**群主消息流**，用户在话题详情里
 * 根本看不到，只能回到群列表里找。
 *
 * 口径与 reply-card.ts 的 `resolveCardTarget` 保持一致：
 *   · 话题上下文（threadId / rootId / parentId 或 chatMode=topic）→ 回复原消息；
 *     飞书的 reply 接口会把消息归进该话题，卡片就出现在话题详情里。
 *   · 普通群与私聊继续平铺（create）—— 这两种场景里把卡片挂到回复链，
 *     会和回答卡挤成同一个回复簇，主聊天流只留最后一条预览，先到的卡看起来被刷掉。
 */
import type { FeishuMessage } from "./types.ts";
import type { FeishuTransport } from "./transport.ts";

/**
 * 这条消息是否处在话题（thread）上下文里。
 *
 * 判定与 messages.ts 的 `conversationKey` 同口径：有 threadId / rootId / parentId，
 * 或会话本身是话题群（chatMode=topic，此时消息自己就是话题的顶层消息）。
 * 私聊一律不算 —— 私聊没有话题，强行 reply 只会形成回复链。
 */
export function isTopicMessage(
  msg: Pick<FeishuMessage, "chatType" | "chatMode" | "threadId" | "rootId" | "parentId">,
): boolean {
  if (msg.chatType === "p2p") return false;
  return Boolean(msg.threadId || msg.rootId || msg.parentId || msg.chatMode === "topic");
}

/**
 * 发一张命令卡片：话题内回复原消息，其余平铺。
 *
 * `topic` 可显式覆盖判定：调用方手里只有 chatId / messageId（例如草稿自动弹卡）
 * 时由它把消息上下文判定带下来，避免这里的 Pick 又去补一堆字段。
 */
export async function sendCommandCard(input: {
  transport: FeishuTransport;
  msg: FeishuMessage;
  card: object;
  topic?: boolean;
}): Promise<string | undefined> {
  const topic = input.topic ?? isTopicMessage(input.msg);
  if (topic) return input.transport.replyCard(input.msg.messageId, input.card);
  return input.transport.createCard(input.msg.chatId, input.card);
}
