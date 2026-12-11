/**
 * 参数表单提交处理（从 card-actions.ts 抽出）。
 *
 * 为什么单独一个文件：card-actions.ts 已到 500 行硬上限，而这一段的逻辑量与分支（关版本异步、
 * 撤销带群播报、面板内刷新 / 独立卡回文本）都很重，留在大文件里再加任何功能都得先拆。
 * 行为与原实现逐行一致，只是搬了位置。
 *
 * 两条路径共用同一套「表单值 → 等价命令文本」还原逻辑，区别只在结果去哪：
 * 独立卡回文本（原行为）；面板内表单（value.panel === true）把结果刷回面板卡片，不再另发消息。
 */
import { debugLog } from "./debug.ts";
import { loadConfig } from "./config.ts";
import { buildArgFormCommand, isArgFormKind, type ArgFormKind } from "./arg-forms.ts";
import { renderPoolPanel } from "./pool-panel-actions.ts";
import { pageOfForm } from "./pool-panel-types.ts";
import { collectionMembers, parsePoolCommand, poolRootOf, runPoolCommand } from "./requirement-pool.ts";
import {
  applyCollectionAssignment,
  applyCollectionDelete,
  applyCollectionMerge,
  applyCollectionRename,
} from "./collection-provision.ts";
import { completeCollectionWithNotice, completeVersionWithNotice } from "./release-complete.ts";
import { buildProdReleaseCard } from "./prod-release-card.ts";
import { buildProdReleasePlan } from "./prod-release-plan.ts";
import { undoTaskWithNotice } from "./undo-notice.ts";
import { resolveUserName } from "./user-name.ts";
import type { FeishuTransport } from "./transport.ts";
import type { FeishuCardAction } from "./types.ts";

/** 表单回调值（arg-forms 写在按钮 behaviors[].value（面板 2.0 卡）或顶层 value（1.0 独立卡）上） */
export type ArgFormActionValue = {
  op?: string;
  form?: string;
  panel?: boolean;
  cwd?: string;
};

/** 取出并校验「这是参数表单提交」的回调值；不是就返回 undefined */
export function readArgFormActionValue(
  value: unknown,
  /** 被点按钮的 name：2.0 面板卡若把 behaviors 的回传值也丢掉，靠它认回表单类型 */
  buttonName?: string,
): (ArgFormActionValue & { form: string }) | undefined {
  const argFormValue = value as ArgFormActionValue | undefined;
  if (argFormValue?.op === "arg-form" && typeof argFormValue.form === "string") {
    return argFormValue as ArgFormActionValue & { form: string };
  }
  // 第二道防线（2026-12-10）：2.0 面板卡表单提交曾经因为顶层 value 被飞书整块丢弃，
  // 整次提交静默消失。arg-forms 现在把表单类型编进按钮 name（arg_form_submit_panel_<kind>），
  // value 缺失时按 name 认回，仍按面板模式处理（cwd 留给 submitArgForm 回退 daemon 工作区）。
  if (typeof buttonName === "string") {
    const hit = /^arg_form_submit_panel_(.+)$/.exec(buttonName);
    if (hit && isArgFormKind(hit[1])) {
      return { op: "arg-form", form: hit[1], panel: true } as ArgFormActionValue & { form: string };
    }
  }
  return undefined;
}

/**
 * 执行一次参数表单提交。
 *
 * @param action 原始卡片回调（要拿 operatorOpenId 解析提需求人）
 * @param transport 已确认存在的传输层
 * @param formKind 已校验过的表单类型
 * @param argFormValue 回调里的 op/form/panel/cwd
 */
export async function submitArgForm(input: {
  action: FeishuCardAction;
  transport: FeishuTransport;
  formKind: ArgFormKind;
  argFormValue: ArgFormActionValue;
}): Promise<Record<string, unknown> | void> {
  const { action, transport, formKind, argFormValue } = input;
  // 卡片自带工作区根（arg-forms 写在 value.cwd 上）：不能拿 daemon 的 process.cwd()
  const formCwd = argFormValue.cwd || process.cwd();
  const panelMode = argFormValue.panel === true;
  const panelRoot = panelMode ? poolRootOf(formCwd) : undefined;
  const panelPage = pageOfForm(formKind);
  const commandText = buildArgFormCommand(formKind, action.formValue as Record<string, unknown> | undefined);
  const parsed = commandText ? parsePoolCommand(commandText) : undefined;
  if (!commandText || !parsed) {
    // 面板模式要把人留在表单里（输入清空是飞书卡片固有行为），不能只回一句文字
    if (panelRoot) {
      return renderPoolPanel(panelRoot, {
        formKind,
        cwd: formCwd,
        notice: { level: "error", content: "参数不完整，没有执行。重新填写后点「执行」；要换表单点下面的「← 返回」。" },
      });
    }
    await transport.sendText(action.chatId, "参数不完整，没有执行。请重新发命令再选一次。");
    return;
  }
  const requesterName = await resolveUserName(action.operatorOpenId ?? "", loadConfig());
  // 发版关闭要校验集内全部已发生产并播报到运营群：与文本命令走同一条异步路径。
  // 2026-12-09 起关闭对象是任务集（不再是「版本」这个独立对象）：
  // `version-close` 只为旧文本命令兼容保留，面板与表单只会提交 `version-complete`。
  if (parsed.kind === "version-complete" && !parsed.force) {
    // 2026-12-11 黄智样拍板：面板上的「发版并关闭任务集」= **真发生产，成功后关集**。
    // 点按钮只出确认卡（集内需求 / 归属端 / 发版顺序 / HEAD / 迁移 / 预估），再点「确认」才动手。
    // `--force` 的强制关闭仍走原路径（只归档、不发代码），因为那是「空集想关掉」的手工口子。
    const plan = buildProdReleasePlan({ cwd: formCwd, collection: parsed.version });
    debugLog("feishu.prod_release.plan_checked", {
      collection: parsed.version,
      ok: plan.ok,
      reasons: plan.reasons,
      targets: plan.targets.map((target) => target.key),
    });
    return buildProdReleaseCard({ plan, cwd: formCwd });
  }
  if (parsed.kind === "version-close" || parsed.kind === "version-complete") {
    const collection = parsed.version;
    const runClose = () =>
      parsed.kind === "version-complete"
        ? completeCollectionWithNotice({
            transport,
            cwd: formCwd,
            collection,
            operatorOpenId: action.operatorOpenId,
            operatorName: requesterName,
            force: parsed.force,
            forceReason: parsed.force ? "表单提交带 --force 关闭空任务集" : undefined,
          })
        : completeVersionWithNotice({
            transport,
            cwd: formCwd,
            version: collection,
            operatorOpenId: action.operatorOpenId,
            operatorName: requesterName,
          });
    // 面板模式：先把卡刷成「处理中」，跑完再回结果。
    // 关任务集要翻目录、可能翻页找播报群，等它完成会顶到飞书回调超时。
    // 面板卡与结果卡都是 schema 2.0：直接 patch 原地刷成结果，用户不用另找一条新消息。
    if (panelRoot) {
      void runClose()
        .then((text) =>
          transport.updateCard(
            action.messageId,
            renderPoolPanel(panelRoot, {
              page: panelPage,
              cwd: formCwd,
              view: { title: `任务集 ${collection} 关闭结果`, content: text },
            }),
          ),
        )
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          debugLog("feishu.release.arg_form_complete_failed", { collection, error: message });
          return transport.updateCard(
            action.messageId,
            renderPoolPanel(panelRoot, {
              page: panelPage,
              cwd: formCwd,
              notice: { level: "error", content: `关闭任务集 ${collection} 失败：${message}` },
            }),
          );
        });
      debugLog("feishu.release.arg_form_complete", { collection, panel: true });
      return renderPoolPanel(panelRoot, {
        page: panelPage,
        cwd: formCwd,
        notice: {
          level: "info",
          content: `正在关闭任务集 ${collection}，完成后结果会发在这一条卡片下面，并播报到运营群。`,
        },
      });
    }
    // 先回执再跑：慢的时候用户会以为按钮没生效。后台跑不 await：卡片回调同步返回。
    await transport.sendText(action.chatId, `正在处理任务集 ${collection} 的发版关闭，完成后会在这里回执并播报到运营群。`);
    void runClose()
      .then((text) => transport.sendText(action.chatId ?? "", text))
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        debugLog("feishu.release.arg_form_complete_failed", { collection, error: message });
        return transport.sendText(action.chatId ?? "", `关闭任务集 ${collection} 失败：${message}`);
      });
    debugLog("feishu.release.arg_form_complete", { collection });
    return;
  }
  // 归集 / 集改名 / 删集要建群、改群名、发群说明：runPoolCommand 是同步纯文本，这三条走异步编排层。
  // 与关版本同样「先回执再后台跑」：建群 2~5 秒，等它完成会顶到飞书回调超时。
  if (
    parsed.kind === "task-move" ||
    parsed.kind === "collection-rename" ||
    parsed.kind === "collection-delete" ||
    parsed.kind === "collection-merge"
  ) {
    const run = async (): Promise<string[]> => {
      const root = poolRootOf(formCwd);
      if (!root) return ["没找到需求池目录（工作区根下的 知识库/需求池）。"];
      if (parsed.kind === "task-move") {
        // v1 可能是序号：resolveTaskRefs 在编排里统一换需求ID，这里只传原值
        const assigned = await applyCollectionAssignment({
          transport,
          cwd: formCwd,
          taskRef: parsed.id,
          collection: parsed.collection,
          operatorOpenId: action.operatorOpenId,
        });
        return assigned.lines;
      }
      if (parsed.kind === "collection-rename") {
        // 快照取改名前的 collection/version：改名后新名会让同版本判定误判成 noop
        const renamed = await applyCollectionRename({
          transport,
          cwd: formCwd,
          from: parsed.from,
          to: parsed.to,
          tasks: collectionMembers(root, parsed.from),
          operatorOpenId: action.operatorOpenId,
        });
        return renamed.lines;
      }
      if (parsed.kind === "collection-merge") {
        const merged = await applyCollectionMerge({
          transport,
          cwd: formCwd,
          from: parsed.from,
          to: parsed.to,
        });
        return merged.lines;
      }
      const deleted = await applyCollectionDelete({
        transport,
        cwd: formCwd,
        name: parsed.collection,
        force: parsed.force,
        tasks: collectionMembers(root, parsed.collection),
      });
      return deleted.lines;
    };
    const busy =
      parsed.kind === "task-move"
        ? `正在把 ${parsed.id} 归到「${parsed.collection}」`
        : parsed.kind === "collection-rename"
          ? `正在把任务集「${parsed.from}」改名为「${parsed.to}」`
          : parsed.kind === "collection-merge"
            ? `正在把任务集「${parsed.from}」并入「${parsed.to}」`
            : `正在删除任务集「${parsed.collection}」`;
    const onError = (error: unknown): string[] => {
      const message = error instanceof Error ? error.message : String(error);
      debugLog("feishu.pool.arg_form_collection_failed", { form: formKind, error: message });
      return [`${busy} 失败：${message}`];
    };
    if (panelRoot) {
      void run()
        .catch(onError)
        .then((lines) =>
          transport.updateCard(
            action.messageId,
            renderPoolPanel(panelRoot, {
              page: panelPage,
              cwd: formCwd,
              view: { title: "执行结果", content: lines.join("\n") },
            }),
          ),
        )
        // 卡片可能已过期、open_id 可能失效：回执本身失败不能再让整条链抛成未处理拒绝（会带崩 daemon）
        .catch((error) => debugLog("feishu.pool.arg_form_collection_notify_failed", { error: String(error) }));
      debugLog("feishu.pool.arg_form_collection", { form: formKind, panel: true });
      return renderPoolPanel(panelRoot, {
        page: panelPage,
        cwd: formCwd,
        notice: { level: "info", content: `${busy}，完成后结果会发在这一条卡片下面。` },
      });
    }
    await transport.sendText(action.chatId, `${busy}，完成后会在这里回执。`);
    void run()
      .catch(onError)
      .then((lines) => transport.sendText(action.chatId ?? "", lines.join("\n")))
      .catch((error) => debugLog("feishu.pool.collection_notify_failed", { error: String(error) }));
    debugLog("feishu.pool.arg_form_collection", { form: formKind });
    return;
  }
  // 撤销要顺带处理群（头像回退 + 群内说明），走专用异步路径
  const reply =
    parsed.kind === "undo"
      ? await undoTaskWithNotice(transport, formCwd, parsed.ref)
      : runPoolCommand(formCwd, parsed, requesterName, action.operatorOpenId);
  if (panelRoot) {
    return renderPoolPanel(panelRoot, {
      page: panelPage,
      cwd: formCwd,
      view: { title: "执行结果", content: reply },
      notice: { level: "success", content: "已执行，操作清单点「任务 / 版本 / 任务集」随时回看。" },
    });
  }
  // 独立表单卡：表单里也可能触发「推进」这类需要建群的命令，这里只回文本，群由推进卡片那条路径创建
  await transport.sendText(action.chatId, reply);
  debugLog("feishu.pool.arg_form", { form: formKind, command: commandText });
  return;
}
