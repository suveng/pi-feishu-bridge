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
import { buildCollectionClosedAnnouncement, buildCompleteAnnouncement } from "./release-review.ts";
import {
  canCompleteVersion,
  collectionBlockers,
  collectionPendingArchive,
  collectionTasks,
  danglingPendingTasks,
  invalidateVersionTasks,
  versionTasks,
  type ReleaseTask,
} from "./release-tasks.ts";
import { TEMPORARY_COLLECTION_NAME, closeCollection, findCollection } from "./collections.ts";
import type { FeishuTransport } from "./transport.ts";
import { closeVersion, findVersion } from "./versions.ts";

/** 播报群固定名（用户 2026-12-02 指定：【运营&项目沟通群】） */
export const ANNOUNCE_GROUP_NAME = "运营&项目沟通群";

/** 按名找群的结果缓存（10 分钟）：关一个版本查一次就够，不必每次翻全部群 */
const CHAT_LOOKUP_TTL_MS = 10 * 60 * 1000;
let chatLookupCache: { at: number; chatId?: string; error?: string } | undefined;

/** 清查找缓存（单测与「刚把机器人拉进群」后重试用） */
export function resetAnnounceChatCache(): void {
  chatLookupCache = undefined;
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
  if (chatLookupCache && Date.now() - chatLookupCache.at < CHAT_LOOKUP_TTL_MS) {
    return chatLookupCache.chatId
      ? { ok: true, chatId: chatLookupCache.chatId }
      : { ok: false, error: chatLookupCache.error };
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
      chatLookupCache = { at: Date.now(), chatId: hit.chat_id };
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

// ─────────────────────────── 任务集关闭（2026-12-09 起） ───────────────────────────

export type CompleteCollectionResult = {
  ok: boolean;
  /** 集本来就是关闭状态（幂等成功，只补发播报） */
  already?: boolean;
  /** 还在规划中 / 分析中 / 开发中：阻止关闭 */
  blockers?: ReleaseTask[];
  /** 测试中 / 待发布：先归档到已发生产，再关闭 */
  pendingArchive?: ReleaseTask[];
  total?: number;
  error?: string;
  announceError?: string;
};

/**
 * 关闭一个任务集。
 *
 * 口径（2026-12-09 用户定）：
 * - 有成员停在规划中 / 分析中 / 开发中 → 阻塞，列出清单；
 * - 有成员停在测试中 / 待发布 → 先归档（由发版流程执行），本次不关闭；
 * - 全部已发生产 → 冻结集（`closeCollection`）→ 发关闭播报。
 *
 * 桥接不直接改需求阶段目录：待发布→已发生产只能由生产发版流程迁移，
 * 所以这里只做「检测 + 拒绝 + 归档完再关」。
 */
export async function completeCollection(input: {
  transport: FeishuTransport;
  poolRoot: string;
  collection: string;
  operatorOpenId?: string;
  operatorName?: string;
  force?: boolean;
  forceReason?: string;
  announceChatId?: string;
  now?: Date;
}): Promise<CompleteCollectionResult> {
  const name = input.collection.trim();
  const now = input.now ?? new Date();
  if (!name) return { ok: false, error: "缺少任务集名" };

  const record = findCollection(input.poolRoot, name);
  if (!record) {
    return { ok: false, error: `没有登记过任务集「${name}」；先在任务面板里建一个集。` };
  }
  if (record.state === "已关闭") return announceCollectionClosed(input, name);

  const detail = collectionTasks(input.poolRoot, name);
  const blockers = collectionBlockers(input.poolRoot, name);
  const pendingArchive = collectionPendingArchive(input.poolRoot, name);
  if (blockers.length > 0) {
    return { ok: false, blockers, pendingArchive, total: detail.tasks.length };
  }
  if (pendingArchive.length > 0) {
    return {
      ok: false,
      pendingArchive,
      total: detail.tasks.length,
      error: "还有成员没归档到「已发生产」：先跑发版归档，再回来关闭任务集。",
    };
  }
  if (detail.tasks.length === 0 && !input.force) {
    return { ok: false, error: "任务集里没有任务。（确有需要请加 --force 并说明原因）", total: 0 };
  }

  const forceEmpty = detail.tasks.length === 0;
  const closed = closeCollection(input.poolRoot, name, now, {
    closedBy: input.operatorOpenId,
    closedByName: input.operatorName,
    closedReason: forceEmpty ? input.forceReason || "--force 关闭空任务集" : undefined,
  });
  if (!closed.ok) return { ok: false, error: closed.error };
  // 并发两路同时关闭：另一路刚关掉，这一路也要补发播报
  if (closed.already) return announceCollectionClosed(input, name);
  invalidateVersionTasks(input.poolRoot);

  const announceError = await announceCollectionClosedInternal({
    transport: input.transport,
    collection: name,
    tasks: detail.tasks,
    forceNoNeeds: forceEmpty,
    announceChatId: input.announceChatId,
  });
  debugLog("feishu.collection.completed", {
    collection: name,
    total: detail.tasks.length,
    announced: !announceError,
  });
  return { ok: true, total: detail.tasks.length, announceError };
}

/** 已关闭任务集的「补发播报」：集状态不动，只再发一次关闭播报 */
async function announceCollectionClosed(
  input: {
    transport: FeishuTransport;
    poolRoot: string;
    announceChatId?: string;
  },
  collection: string,
): Promise<CompleteCollectionResult> {
  resetAnnounceChatCache();
  const done = collectionTasks(input.poolRoot, collection);
  const retryError = await announceCollectionClosedInternal({
    transport: input.transport,
    collection,
    tasks: done.tasks,
    forceNoNeeds: done.tasks.length === 0,
    announceChatId: input.announceChatId,
  });
  return { ok: true, already: true, total: done.tasks.length, announceError: retryError };
}

/** 发「任务集已关闭」播报，返回失败原因（成功返回 undefined）；播报失败不抛 */
async function announceCollectionClosedInternal(input: {
  transport: FeishuTransport;
  collection: string;
  tasks: ReleaseTask[];
  forceNoNeeds: boolean;
  announceChatId?: string;
}): Promise<string | undefined> {
  const text = buildCollectionClosedAnnouncement({
    collection: input.collection,
    total: input.tasks.length,
    forceNoNeeds: input.forceNoNeeds,
    needs: input.tasks.map((task) => task.name),
  });
  const cfg = loadConfig();
  const chat = await resolveChat(input.transport, {
    chatId: input.announceChatId ?? cfg?.releaseAnnounceChatId,
  });
  if (!chat.ok || !chat.chatId) {
    debugLog("feishu.collection.announce_skipped", { collection: input.collection, error: chat.error });
    return chat.error;
  }
  const sent = await sendGroupAnnouncement(input.transport, chat.chatId, text);
  if (!sent.ok) {
    debugLog("feishu.collection.announce_failed", { collection: input.collection, error: sent.error });
    return sent.error;
  }
  return undefined;
}

/** 把任务集关闭结果排成一条给用户看的文本 */
/**
 * 文本命令 / 参数卡片共用：按任务集发版关闭，返回一段可以直接回给用户的文本。
 *
 * 为什么不在这里做归档：待发布 → 已发生产是生产发版流程的职责
 * （knowledge-flow 的 `kb_need_advance` 明确「真正的已发生产只能由生产发版流程自动迁移」），
 * 桥接只负责判定「还能不能关」并给出缺哪一环。
 */
export async function completeCollectionWithNotice(input: {
  transport: FeishuTransport;
  cwd: string;
  collection: string;
  operatorOpenId?: string;
  operatorName?: string;
  force?: boolean;
  forceReason?: string;
  announceChatId?: string;
}): Promise<string> {
  const pool = poolRootOf(input.cwd);
  if (!pool) return "当前工作区下没有 知识库/需求池，无法关闭任务集。";
  const result = await completeCollection({
    transport: input.transport,
    poolRoot: pool,
    collection: input.collection,
    operatorOpenId: input.operatorOpenId,
    operatorName: input.operatorName,
    force: input.force,
    forceReason: input.forceReason,
    announceChatId: input.announceChatId,
  });
  return formatCompleteCollectionReply(result, input.collection);
}

export function formatCompleteCollectionReply(result: CompleteCollectionResult, collection: string): string {
  const head = `任务集「${collection}」`;
  // 预置「临时任务集」不建群（见 Skill feishu-collab §2.7），找不到播报群是设计如此，不是失败
  const noGroupByDesign = collection.trim() === TEMPORARY_COLLECTION_NAME;
  if (result.already) {
    if (result.announceError) {
      if (noGroupByDesign) return `${head} 已经是关闭状态（临时任务集不建群，无播报需要）。`;
      return `${head} 已经是关闭状态；这次补发播报仍然失败：${result.announceError}\n把机器人拉进群后再点一次关闭。`;
    }
    return `${head} 已经是关闭状态，已补发一次播报。`;
  }
  if (result.ok) {
    const tail = result.announceError
      ? noGroupByDesign
        ? "\n临时任务集不建群，已直接关闭（无播报）。"
        : `\n⚠️ 播报没发出去：${result.announceError}\n任务集已关闭，可稍后重试播报。`
      : "\n已在【运营&项目沟通群】@所有人 播报。";
    return `${head} 已关闭（${result.total ?? 0} 个需求全部上线）${tail}`;
  }
  if (result.blockers?.length || result.pendingArchive?.length) {
    const lines = [`${head} 还不能关闭：`];
    for (const task of result.blockers ?? []) {
      lines.push(`• ${task.name}（${task.id}）· 当前 ${task.stage}`);
    }
    for (const task of result.pendingArchive ?? []) {
      lines.push(`• ${task.name}（${task.id}）· ${task.stage}，需归档到「已发生产」`);
    }
    lines.push(
      result.pendingArchive?.length
        ? "先跑发版归档把测试中 / 待发布推成「已发生产」，再回来关闭任务集。"
        : "等集内任务全部发生产后再关闭。",
    );
    return lines.join("\n");
  }
  return `${head} 未关闭：${result.error ?? "未知原因"}`;
}
