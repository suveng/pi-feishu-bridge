/**
 * 发版播报群的定位与缓存（版本完结 / 任务集关闭共用）。
 *
 * 为什么单独抽一个文件：任务集关闭与版本完结两条路径都要「找播报群」，
 * 放在其中一边会被另一边反向依赖，抽出后两边都只依赖本文件（`release-complete.ts` 负责 re-export 保持旧 import 可用）。
 */
import { debugLog } from "./debug.ts";
import type { FeishuTransport } from "./transport.ts";

/** 播报群固定名（用户 2026-12-02 指定：【运营&项目沟通群】） */
export const ANNOUNCE_GROUP_NAME = "运营&项目沟通群";

/** 按名找群的结果缓存（10 分钟）：关一个版本查一次就够，不必每次翻全部群。
 * 必须按群名分桶：发版播报群与开发通知群是两个群，共用一个槽位会串台（拿到另一群的 chat_id）。 */
const CHAT_LOOKUP_TTL_MS = 10 * 60 * 1000;
const chatLookupCache = new Map<string, { at: number; chatId?: string; error?: string }>();

/** 清查找缓存（单测与「刚把机器人拉进群」后重试用） */
export function resetAnnounceChatCache(): void {
  chatLookupCache.clear();
}

/**
 * 找播报群 chat_id：配置里写死优先（最稳，不依赖应用有没有 `im:chat:readonly`），
 * 否则按群名在机器人所在群里翻（需要 `im:chat:readonly`）。
 */
export async function resolveChat(
  transport: FeishuTransport,
  input: { chatId?: string; groupName?: string } = {},
): Promise<{ ok: boolean; chatId?: string; error?: string }> {
  const configured = input.chatId?.trim();
  if (configured) return { ok: true, chatId: configured };
  const name = input.groupName ?? ANNOUNCE_GROUP_NAME;
  const cached = chatLookupCache.get(name);
  if (cached && Date.now() - cached.at < CHAT_LOOKUP_TTL_MS) {
    return cached.chatId ? { ok: true, chatId: cached.chatId } : { ok: false, error: cached.error };
  }
  try {
    // 必须翻页：机器人群多时目标群可能在第二页之后，只看第一页会误报「机器人不在群里」
    let pageToken: string | undefined;
    let found: { chat_id?: string; name?: string } | undefined;
    for (let page = 0; page < 10 && !found; page += 1) {
      const res = await transport.requestApi<{
        code?: number;
        msg?: string;
        data?: { items?: Array<{ chat_id?: string; name?: string }>; page_token?: string; has_more?: boolean };
      }>({
        url: "/open-apis/im/v1/chats",
        method: "GET",
        params: pageToken ? { page_size: 100, page_token: pageToken } : { page_size: 100 },
      });
      found = (res?.data?.items ?? []).find((item) => item.name === name && item.chat_id);
      if (!res?.data?.has_more || !res.data.page_token) break;
      pageToken = res.data.page_token;
    }
    const hit = found;
    if (hit?.chat_id) {
      chatLookupCache.set(name, { at: Date.now(), chatId: hit.chat_id });
      debugLog("feishu.release.announce_chat_found", { name, chatId: hit.chat_id });
      return { ok: true, chatId: hit.chat_id };
    }
    const error = `机器人不在【${name}】里，或该群不叫这个名字；把机器人拉进群后重试。`;
    // 失败不缓存：用户「刚把机器人拉进群」马上重试必须立刻生效
    return { ok: false, error };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // 缺 im:chat:readonly 时这里会 403：不是「找不到群」，别让用户去拉群白折腾
    const error = /permission|Forbidden|99991672|230002/i.test(message)
      ? `查群列表被拒（需要 im:chat:readonly 权限）：${message}`
      : `查群列表失败：${message}`;
    return { ok: false, error };
  }
}
