/**
 * 版本完结：校验「全部需求已发生产」→ 关版本（记关闭人/时间）→ 发播报到运营群。
 *
 * 三条硬约束（见 02-设计-4.md §2.4）：
 * - **判据顺序写死**：已关闭 → 阻塞清单 → 0 需求无 force → 0 需求带 force。顺序变了会出现
 *   「空版本被 --force 直接关掉」或「有阻塞也关版本」；
 * - `--force` 只是存量空版本的逃生门：仅在「版本内 0 条需求 且 全局无未归属待发布」时放行，且必须写 `closed_reason`；
 * - 关闭成功但播报失败不算失败（`ok:true` + `announceError`），否则用户会以为版本没关掉而去重复操作。
 */
import { loadConfig } from "./config.ts";
import { poolRootOf } from "./requirement-pool.ts";
import { debugLog } from "./debug.ts";
import { sendGroupAnnouncement } from "./group-provision.ts";
import { buildCompleteAnnouncement } from "./release-review.ts";
import {
  canCompleteVersion,
  danglingPendingTasks,
  invalidateVersionTasks,
  versionTasks,
  type ReleaseTask,
} from "./release-tasks.ts";
import { resetAnnounceChatCache, resolveChat } from "./announce-chat.ts";
import type { FeishuTransport } from "./transport.ts";
import { closeVersion, findVersion } from "./versions.ts";

export { ANNOUNCE_GROUP_NAME } from "./announce-chat.ts";
export { resetAnnounceChatCache, resolveChat };
// 任务集关闭整块搬到了 collection-complete.ts（含「发版即发生产」的自动归档），同样 re-export。
export {
  completeCollection,
  completeCollectionWithNotice,
  formatCompleteCollectionReply,
  type CompleteCollectionResult,
} from "./collection-complete.ts";
export {
  archiveCollectionMembers,
  type ArchiveMembersResult,
  type ArchiveRunCmd,
} from "./collection-archive.ts";

export type CompleteVersionResult = {
  ok: boolean;
  /** 版本本来就是关闭状态（幂等成功） */
  already?: boolean;
  /** 还没发生产的版本内需求 */
  blockers?: ReleaseTask[];
  /** 未归属版本却停在待发布的需求（同样阻塞） */
  unassignedPending?: ReleaseTask[];
  /** 版本内需求总数（播报与文案用） */
  total?: number;
  error?: string;
  /** 版本已关闭但播报失败：可只重试播报 */
  announceError?: string;
};

/**
 * 关闭一个版本。
 *
 * 调用方必须已经拿到 transport 与池根目录（`runPoolCommand` 是同步纯函数，拿不到，所以有两个异步入口：
 * `/version-complete` 文本命令与卡片表单）。
 */
export async function completeVersion(input: {
  transport: FeishuTransport;
  poolRoot: string;
  version: string;
  operatorOpenId?: string;
  operatorName?: string;
  force?: boolean;
  forceReason?: string;
  /** 播报群 chat_id（配置里写死的那个）；不传就按群名找 */
  announceChatId?: string;
  now?: Date;
}): Promise<CompleteVersionResult> {
  const version = input.version.trim();
  const now = input.now ?? new Date();
  if (!version) return { ok: false, error: "缺少版本号" };

  const record = findVersion(input.poolRoot, version);
  if (!record) {
    return { ok: false, error: `没有登记过版本 ${version}；用 /version-new ${version} 先建一个。` };
  }
  if (record.state === "已关闭") {
    return announceOnClosed(input, version);
  }

  const check = canCompleteVersion(input.poolRoot, version);
  const unassignedPending = danglingPendingTasks(input.poolRoot);
  if (check.blockers.length > 0) {
    return {
      ok: false,
      blockers: check.blockers.filter((t) => check.result.tasks.includes(t)),
      unassignedPending,
      total: check.result.tasks.length,
    };
  }
  if (check.result.tasks.length === 0 && !input.force) {
    return { ok: false, error: "版本内没有需求。（确有需要请加 --force 并说明原因）", total: 0 };
  }

  const forceNoNeeds = check.result.tasks.length === 0;
  const closed = closeVersion(input.poolRoot, version, now, {
    closedBy: input.operatorOpenId,
    closedByName: input.operatorName,
    closedReason: forceNoNeeds ? input.forceReason || "--force 关闭空版本" : undefined,
  });
  if (!closed.ok) return { ok: false, error: closed.error };
  // 并发两路同时关闭：另一路刚关掉，这一路也要补发播报（否则结果里写着「已补发」其实没发）
  if (closed.already) return announceOnClosed(input, version);
  invalidateVersionTasks(input.poolRoot, version);

  const announceError = await announceComplete({
    transport: input.transport,
    version,
    tasks: check.result.tasks,
    forceNoNeeds,
    announceChatId: input.announceChatId,
  });
  debugLog("feishu.release.completed", {
    version,
    total: check.result.tasks.length,
    announced: !announceError,
  });
  return { ok: true, total: check.result.tasks.length, announceError };
}

/**
 * 已关闭版本的「补发播报」：版本状态不动，只再发一次完成播报并返回结果。
 * 重跑 `/version-complete` 或再点一次「完成」走的都是这里 —— 这是 R11「播报失败可重试」的唯一兑现路径。
 */
async function announceOnClosed(
  input: {
    transport: FeishuTransport;
    poolRoot: string;
    version: string;
    announceChatId?: string;
  },
  version: string,
): Promise<CompleteVersionResult> {
  resetAnnounceChatCache();
  const done = versionTasks(input.poolRoot, version);
  const retryError = await announceComplete({
    transport: input.transport,
    version,
    tasks: done.tasks,
    forceNoNeeds: done.tasks.length === 0,
    announceChatId: input.announceChatId,
  });
  debugLog("feishu.release.completed_already", { version, announceRetried: !retryError });
  return { ok: true, already: true, total: done.tasks.length, announceError: retryError };
}

/**
 * 发「版本已完成」播报，返回失败原因（成功返回 undefined）。
 * 播报失败一律不抛：版本已经关掉了，抛上去会让调用方以为关闭失败。
 */
async function announceComplete(input: {
  transport: FeishuTransport;
  version: string;
  tasks: ReleaseTask[];
  forceNoNeeds: boolean;
  announceChatId?: string;
}): Promise<string | undefined> {
  const text = buildCompleteAnnouncement({
    version: input.version,
    total: input.tasks.length,
    forceNoNeeds: input.forceNoNeeds,
    needs: input.tasks.map((task) => task.name),
  });
  const cfg = loadConfig();
  const chat = await resolveChat(input.transport, {
    chatId: input.announceChatId ?? cfg?.releaseAnnounceChatId,
  });
  if (!chat.ok || !chat.chatId) {
    debugLog("feishu.release.announce_skipped", { version: input.version, error: chat.error });
    return chat.error;
  }
  const sent = await sendGroupAnnouncement(input.transport, chat.chatId, text);
  if (!sent.ok) {
    debugLog("feishu.release.announce_failed", { version: input.version, error: sent.error });
    return sent.error;
  }
  return undefined;
}

/** 把结果排成一条给用户看的文本（回执与卡片共用） */
export function formatCompleteReply(result: CompleteVersionResult, version: string): string {
  const head = `版本 ${version}`;
  if (result.already) {
    // 重跑的唯一意义就是补发播报：结果必须说出来，否则用户既不知道补没补上、也不知道还差什么
    if (result.announceError) {
      return `${head} 已经是关闭状态；这次补发播报仍然失败：${result.announceError}\n把机器人拉进群后再发一次 /version-complete ${version}。`;
    }
    return `${head} 已经是关闭状态，已补发一次播报。`;
  }
  if (result.ok) {
    const tail = result.announceError
      ? `\n⚠️ 播报没发出去：${result.announceError}\n版本已关闭，可稍后重试播报。`
      : "\n已在【运营&项目沟通群】@所有人 播报。";
    return `${head} 已完成（${result.total ?? 0} 个需求全部上线）${tail}`;
  }
  if (result.blockers || result.unassignedPending) {
    const lines = [`${head} 还不能完成：`];
    for (const task of result.blockers ?? []) {
      lines.push(`• ${task.name}（${task.id}）· 当前 ${task.stage}`);
    }
    for (const task of result.unassignedPending ?? []) {
      lines.push(`• ${task.name}（${task.id}）· 待发布但未归属任何版本`);
    }
    lines.push("等全部变成「已发生产」再点完成。");
    return lines.join("\n");
  }
  return `${head} 未完成：${result.error ?? "未知原因"}`;
}

/**
 * 命令入口：从工作区找池根 → 校验并关闭版本 → 播报，最后给一条可直接回给用户的文本。
 * `/version-close` 与 `/version-complete` 共用这一条（前者不带 --force）。
 */
export async function completeVersionWithNotice(input: {
  transport: FeishuTransport;
  cwd: string;
  version: string;
  operatorOpenId?: string;
  operatorName?: string;
  force?: boolean;
  forceReason?: string;
  announceChatId?: string;
}): Promise<string> {
  const pool = poolRootOf(input.cwd);
  if (!pool) return "当前工作区下没有 知识库/需求池，无法关闭版本。";
  const result = await completeVersion({
    transport: input.transport,
    poolRoot: pool,
    version: input.version,
    operatorOpenId: input.operatorOpenId,
    operatorName: input.operatorName,
    force: input.force,
    forceReason: input.forceReason,
    announceChatId: input.announceChatId,
  });
  return formatCompleteReply(result, input.version);
}

/** 供别处判断是否有关闭能力时复用的文案前缀（避免各处口径不一致） */
export const COMPLETE_COMMAND = "/version-complete";
