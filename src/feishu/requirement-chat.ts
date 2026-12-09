/**
 * 「这个群是不是桥接自动创建的需求群」判定（2026-12-09，入口 D 用）。
 *
 * 为什么需要：入口 D 要在**非自动创建的需求群**里问「要不要把需求加入任务池/任务集」；
 * 自动创建的需求群（建群时就把 group_chat_id 写进了 manifest）已经有归属，
 * 再弹一次登记卡只是噪声，还会诱人重复建任务。
 *
 * 判据只有一个：某个任务的 manifest `group_chat_id` 等于当前群。群名不算数 ——
 * 群名可被改、也可能重名，而 chat_id 是稳定的。
 *
 * 性能：每条群消息都会问一次，而扫全池要读 N 个 manifest（池里常有几百个任务），
 * 所以加 5 分钟进程内缓存；新建群后最多 5 分钟内仍按「非自动群」处理，
 * 最多多弹一次卡，代价远小于每条消息扫盘。
 */
import { groupChatIdOf } from "./collection-manifest.ts";
import { readReleaseTasks } from "./release-tasks.ts";

/** 缓存有效期：5 分钟 */
const CACHE_TTL_MS = 5 * 60_000;

/** 键是 `池根|chatId`：同一进程可能服务多个工作区 */
const cache = new Map<string, { value: boolean; at: number }>();

export function isAutoCreatedRequirementChat(poolRoot: string, chatId: string): boolean {
  if (!poolRoot || !chatId) return false;
  const key = `${poolRoot}|${chatId}`;
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && now - hit.at < CACHE_TTL_MS) return hit.value;

  let matched = false;
  try {
    matched = readReleaseTasks(poolRoot).some((task) => groupChatIdOf(task.dir) === chatId);
  } catch {
    // 读盘失败按「不是自动群」处理：宁可多弹一次卡，也不要因为一次 IO 错误把入口 D 永久关掉
    matched = false;
  }
  cache.set(key, { value: matched, at: now });
  return matched;
}

/** 测试与长时间运行的进程用：清空缓存 */
export function resetRequirementChatCache(): void {
  cache.clear();
}
