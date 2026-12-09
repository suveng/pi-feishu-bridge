/**
 * 「带意图的建任务」两条卡片的处理：草稿入池（/pool-add）与自然语言建任务（nl-new）。
 *
 * 为什么单独一个文件：这两条都比普通面板按钮多一层「建完还要归集/建群」，
 * 留在 pool-panel-callbacks.ts 里会把那个分发器顶过 500 行硬上限；它们又都需要 transport，
 * 不能下沉到 requirement-pool.ts（那层没有飞书连接）。
 *
 * 2026-12-09 口径：任务集只有一种，选集即归集（建群），不推进阶段；
 * 版本号不再是独立维度，表单里的版本输入只在「没选集」时用来提示用户改选集。
 */
import { debugLog } from "./debug.ts";
import { loadConfig } from "./config.ts";
import { resolveUserName } from "./user-name.ts";
import { readPoolIntentForm } from "./nl-pool-intent.ts";
import { parseDraftIntakeValue } from "./pool-cards.ts";
import { createPlannedTask, poolRootOf } from "./requirement-pool.ts";
import { applyCollectionAssignment } from "./collection-provision.ts";
import { clearPoolDraft, readPoolDraft } from "./pool-draft.ts";
import type { FeishuTransport } from "./transport.ts";
import type { FeishuCardAction } from "./types.ts";

type CardInput = {
  action: FeishuCardAction;
  transport?: FeishuTransport;
  /** 工作区根（单测注入用）；缺省按卡片 value.cwd → process.cwd() 的顺序取 */
  cwd?: string;
};

/** 草稿入池卡片（/pool-add）：读草稿 → 建任务 → 删草稿 → 选了集就归集建群 */
export async function handleDraftAddCard({ action, transport, cwd }: CardInput): Promise<void> {
  if (!transport) {
    debugLog("feishu.pool.draft_add_skipped", { reason: "no_transport" });
    return;
  }
  const draftAction = parseDraftIntakeValue(action.value, action.formValue);
  if (!draftAction) return;
  // 卡片可能来自别的工作区；草稿就写在那边的 .pi/feishu 下，不能一律用 daemon 的 cwd
  const draftCwd = cwd || (action.value as { cwd?: string } | undefined)?.cwd || process.cwd();
  const draftRoot = poolRootOf(draftCwd);
  if (!draftRoot) {
    await transport.sendText(action.chatId, "当前工作区下没有 知识库/需求池，无法入池。");
    return;
  }
  const draft = readPoolDraft(draftCwd);
  if (!draft) {
    await transport.sendText(action.chatId, "还没有需求草稿。先在会话里把需求聊成形，我存好草稿后再发 /pool-add。");
    return;
  }
  const created = createPlannedTask(draftRoot, {
    desc: draft.desc,
    doc: draft.doc,
    pool: draftAction.pool,
    // 先建未归集，归集交给下面的 applyCollectionAssignment（保证建群与归属两步都在）
    requester: action.operatorOpenId,
    requesterName: await resolveUserName(action.operatorOpenId ?? "", loadConfig()),
    now: new Date(),
  });
  if (!created.ok || !created.id) {
    await transport.sendText(action.chatId, `入池失败：${created.error ?? "未知原因"}`);
    return;
  }
  // 落库成功立刻删草稿，避免下次 /pool-add 重复入池
  clearPoolDraft(draftCwd);
  const lines = [`已按草稿入${draftAction.pool}：${created.id}`];
  if (draftAction.collection) {
    // 归集：写归属 + 建群（已有群则复用），阶段仍是规划中
    const assigned = await applyCollectionAssignment({
      transport,
      cwd: draftCwd,
      taskRef: created.id,
      collection: draftAction.collection,
      operatorOpenId: action.operatorOpenId,
    });
    lines.push(...assigned.lines);
  } else {
    lines.push("状态：规划中（未归集；后续说「把 R-xxx 加到 <任务集>」即可归集）");
  }
  await transport.sendText(action.chatId, lines.join("\n"));
  debugLog("feishu.pool.draft_added", { pool: draftAction.pool, collection: draftAction.collection });
}

/** 自然语言建任务卡片：建任务 → 选了集就归集建群 */
export async function handleNlNewCard({ action, transport, cwd }: CardInput): Promise<void> {
  if (!transport) {
    debugLog("feishu.pool.nl_new_skipped", { reason: "no_transport" });
    return;
  }
  const nlValue = action.value as { op?: string; session?: string; cwd?: string } | undefined;
  const intent = readPoolIntentForm((action.formValue ?? {}) as Record<string, unknown>);
  if (!intent) {
    await transport.sendText(action.chatId, "任务描述不能为空：在卡片里填一句说明再点「确认建任务」。");
    return;
  }
  // 卡片自带工作区根：会话可能切过工作区，不能再用 daemon 的 process.cwd()
  // 工作区根：卡片自带 cwd 优先，其次是单测/调用方注入的 cwd，最后才是 daemon 的进程目录
  const workCwd = nlValue?.cwd || cwd || process.cwd();
  const root = poolRootOf(workCwd);
  if (!root) {
    await transport.sendText(action.chatId, "当前工作区下没有 知识库/需求池，无法建任务。");
    return;
  }
  const created = createPlannedTask(root, {
    desc: intent.desc,
    pool: intent.pool,
    requester: action.operatorOpenId,
    requesterName: await resolveUserName(action.operatorOpenId ?? "", loadConfig()),
    now: new Date(),
  });
  if (!created.ok || !created.id) {
    await transport.sendText(action.chatId, `建任务失败：${created.error ?? "未知原因"}`);
    return;
  }
  const lines = [`已建任务 ${created.id}（${intent.pool}${intent.collection ? `，任务集：${intent.collection}` : ""}）`];
  if (intent.collection) {
    const assigned = await applyCollectionAssignment({
      transport,
      cwd: workCwd,
      taskRef: created.id,
      collection: intent.collection,
      operatorOpenId: action.operatorOpenId,
      // 群聊里点的卡片不拉全体成员：私聊默认拉全公司（用户就是在这个场景下要求的）
      includeEveryone: nlValue?.session !== "group",
    });
    lines.push(...assigned.lines);
  } else if (intent.version.trim()) {
    lines.push("版本号已并入任务集：请改成选一个任务集再提交（不选集也可以先建任务，之后再归集）。");
  } else if (intent.wantGroup) {
    lines.push("要拉群得先选一个任务集再提交。");
  }
  await transport.sendText(action.chatId, lines.join("\n"));
  debugLog("feishu.pool.nl_new", {
    id: created.id,
    pool: intent.pool,
    wantGroup: intent.wantGroup,
    session: nlValue?.session,
  });
}
