/**
 * 自然语言登记需求：命中「记一个需求 / 建任务到 X 任务集」这类句子就发一张预填卡片。
 *
 * 抽成独立文件是为了让 message-handler.ts 不越 500 行硬上限（见 Skill file-size）。
 *
 * 2026-12-09 口径：
 *   · 池与版本退役，卡片只填「任务集（可不选）+ 要不要拉群」；
 *   · 只在**非自动创建的需求群**里弹卡（自动创建的群已经在集里，再问一次是噪声），
 *     判定见 requirement-chat.ts；私聊不受限。
 */
import { debugLog } from "./debug.ts";
import { activeCollections } from "./collections.ts";
import { buildPoolIntentCard } from "./nl-pool-card.ts";
import { parsePoolIntent } from "./nl-pool-intent.ts";
import { sendCommandCard } from "./command-card.ts";
import { poolRootOf } from "./requirement-pool.ts";
import { isAutoCreatedRequirementChat } from "./requirement-chat.ts";
import type { FeishuTransport } from "./transport.ts";
import type { FeishuMessage } from "./types.ts";

export async function dispatchPoolIntent(input: {
  msg: FeishuMessage;
  key: string;
  text: string;
  cwd: string;
  transport: FeishuTransport;
}): Promise<boolean> {
  const { msg, key, text, cwd, transport } = input;
  const intent = parsePoolIntent(text);
  if (!intent) return false;

  const root = poolRootOf(cwd);
  if (!root) return false;

  // 自动创建的需求群已有归属，再弹「要不要入集」只会让人重复登记
  if (msg.chatType !== "p2p" && isAutoCreatedRequirementChat(root, msg.chatId)) {
    debugLog("feishu.pool.nl_intent_skip", { messageId: msg.messageId, reason: "auto_created_chat", chatId: msg.chatId });
    return false;
  }

  try {
    const card = buildPoolIntentCard(intent, {
      // 只列活跃集：已关闭的集不再收任务，列出来只会让人点了被拒
      collections: activeCollections(root).map((item) => ({ name: item.name })),
      sessionKind: msg.chatType === "p2p" ? "p2p" : "group",
      cwd,
    });
    // 话题群里回复原消息，卡片才会落进话题详情（与斜杠命令面板同口径）
    await sendCommandCard({ transport, msg, card });
    debugLog("feishu.pool.nl_intent", {
      messageId: msg.messageId,
      collection: intent.collection,
      wantGroup: intent.wantGroup,
      chatType: msg.chatType,
    });
    return true;
  } catch (err) {
    // 发卡失败不能把整条消息吞掉：留痕后交回原流程
    debugLog("feishu.pool.nl_intent_failed", {
      messageId: msg.messageId,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}
