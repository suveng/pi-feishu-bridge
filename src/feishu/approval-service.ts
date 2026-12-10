/**
 * 审批闭环的业务编排层：审批卡发送/原地刷新、按钮回调（含安全校验）、
 * 状态事件推送 + 轮询兜底、缺配置/缺权限时主动发引导卡/授权卡。
 *
 * 分工：
 * - approval-ops.ts    API 操作 + fail-closed 安全校验（纯函数，可单测）
 * - approval-cards.ts  卡片长相与按钮 value
 * - 本文件             编排：谁点了什么 → 校验 → 调 API → 回卡片/toast → 跟踪状态
 *
 * 状态推送口径：
 * - 首选 approvals/:code/subscribe（tenant token）+ WS v1 事件 `approval_instance`；
 * - 订阅成功后仍保留 60s 一次的安全轮询（事件可能丢/断连），订阅失败退回 5s 轮询；
 * - 新版 instances/subscription + status_changed_v4 事件仅 user token，不用（见 README）。
 *
 * 跟踪表在内存里：daemon 重启后旧审批卡不再自动刷新，但 feishu_learn_approval_status
 * 工具仍可按实例号续查（权威口径不变）。
 */
import { debugLog } from "./debug.ts";
import {
  buildApprovalCard,
  buildApprovalListCard,
  buildApprovalScopeCard,
  buildApprovalSetupCard,
  parseApprovalActionValue,
  type ApprovalActionValue,
} from "./approval-cards.ts";
import {
  ApprovalApiError,
  approveTask,
  cancelInstance,
  classifyApprovalFailure,
  extractApprovalError,
  fetchInstanceDetail,
  isApprovalInitiator,
  listPendingTasks,
  pendingApproverOpenIds,
  PENDING_QUERY_MAX_PAGES,
  PENDING_QUERY_PAGE_SIZE,
  rejectTask,
  resolveApproverTask,
  subscribeApproval,
} from "./approval-ops.ts";
import { mapInstanceStatus, type LearnApprovalApi, type LearnApprovalStatus } from "./learn-approval.ts";
import type { FeishuCardAction, LearnApprovalConfig } from "./types.ts";

/** 只依赖 transport 的这几个能力，便于单测注入 fake */
export type ApprovalTransport = {
  requestApi(args: { url: string; method: string; params?: unknown; data?: unknown }): Promise<any>;
  createCard(chatId: string, card: object): Promise<string | undefined>;
  updateCard(messageId: string, card: object): Promise<unknown>;
  sendText(chatId: string, text: string): Promise<void>;
};

export type ApprovalServiceDeps = {
  getTransport: () => ApprovalTransport | undefined;
  getConfig: () => { learnApproval?: LearnApprovalConfig; appId?: string } | undefined;
  /** config.pi.json 路径（引导卡展示用） */
  configPath: string;
  now?: () => number;
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
};

type TrackedApproval = {
  code: string;
  chatId: string;
  messageId?: string;
  applicantOpenId: string;
  bodyPreview?: string;
  status: LearnApprovalStatus;
  nextPollAt: number;
};

/** 轮询兜底 tick 间隔 */
const TICK_MS = 5_000;
/** 订阅成功后的安全轮询间隔（事件丢了也能在 1 分钟内补上） */
const SAFETY_POLL_MS = 60_000;
/** 订阅失败时的退回轮询间隔默认值（可被 learnApproval.pollIntervalSec 覆盖） */
const FALLBACK_POLL_MS = 5_000;

const TERMINAL_NOTE: Record<string, string> = {
  APPROVED: "✅ 审批已通过：模型续查（feishu_learn_approval_status）确认后才会落地改动。",
  REJECTED: "❌ 审批被拒绝：不会落地任何改动。",
  CANCELED: "🗑 审批已撤回：不会落地任何改动。",
};

export class FeishuApprovalService {
  private readonly deps: ApprovalServiceDeps;
  private readonly now: () => number;
  private readonly tracked = new Map<string, TrackedApproval>();
  private subscription: "unknown" | "ok" | "failed" = "unknown";
  private timer: unknown;

  constructor(deps: ApprovalServiceDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
  }

  private api(): LearnApprovalApi | undefined {
    const transport = this.deps.getTransport();
    if (!transport) return undefined;
    return { request: (args) => transport.requestApi(args) };
  }

  private approvalCode(): string | undefined {
    return this.deps.getConfig()?.learnApproval?.approvalCode?.trim() || undefined;
  }

  private fallbackPollMs(): number {
    return (this.deps.getConfig()?.learnApproval?.pollIntervalSec ?? FALLBACK_POLL_MS / 1000) * 1000;
  }

  /* ---------------- 建单后的跟踪与引导 ---------------- */

  /** 审批实例建出来后：发审批卡到发起会话、订阅事件、启动轮询兜底 */
  async trackCreated(input: { instanceCode: string; chatId: string; applicantOpenId: string; body?: string }): Promise<void> {
    const transport = this.deps.getTransport();
    if (!transport) return;
    const tracked: TrackedApproval = {
      code: input.instanceCode,
      chatId: input.chatId,
      applicantOpenId: input.applicantOpenId,
      bodyPreview: input.body,
      status: "PENDING",
      nextPollAt: 0,
    };
    this.tracked.set(tracked.code, tracked);
    try {
      tracked.messageId = await transport.createCard(input.chatId, this.cardFor(tracked));
    } catch (error) {
      debugLog("feishu.approval.card_send_failed", { code: tracked.code, error: String(error) });
    }
    const subscribed = await this.ensureSubscription(input.chatId, input.instanceCode);
    // 订阅成功：60s 安全网；失败：按 pollIntervalSec（默认 5s）轮询兜底
    tracked.nextPollAt = this.now() + (subscribed ? SAFETY_POLL_MS : this.fallbackPollMs());
    this.ensureTimer();
  }

  /** 建单失败：按原因发「配置引导卡」或「缺权限授权卡」，而不是只回一段文本 */
  async handleSubmitFailure(chatId: string, failure: { detail: string; code?: number }): Promise<void> {
    const transport = this.deps.getTransport();
    if (!transport) return;
    const kind = classifyApprovalFailure({ code: failure.code, msg: failure.detail });
    const card = kind.kind === "scope"
      ? buildApprovalScopeCard({
          scopes: kind.scopes.length ? kind.scopes : ["approval:approval"],
          reason: kind.msg,
          appId: this.deps.getConfig()?.appId,
        })
      : buildApprovalSetupCard({ reason: failure.detail, configPath: this.deps.configPath });
    try {
      await transport.createCard(chatId, card);
    } catch (error) {
      debugLog("feishu.approval.setup_card_failed", { error: String(error) });
    }
  }

  /** 订阅审批事件（一次成功即可）；失败时给触发会话发授权卡，轮询兜底顶上 */
  private async ensureSubscription(notifyChatId?: string, retryCode?: string): Promise<boolean> {
    if (this.subscription === "ok") return true;
    const api = this.api();
    const approvalCode = this.approvalCode();
    if (!api || !approvalCode) return false;
    try {
      await subscribeApproval(api, approvalCode);
      this.subscription = "ok";
      debugLog("feishu.approval.subscribed", { approvalCode });
      return true;
    } catch (error) {
      this.subscription = "failed";
      const info = error instanceof ApprovalApiError ? { code: error.code, msg: error.message } : extractApprovalError(error);
      debugLog("feishu.approval.subscribe_failed", { approvalCode, error: info.msg });
      const kind = classifyApprovalFailure(info);
      const transport = this.deps.getTransport();
      if (kind.kind === "scope" && transport && notifyChatId) {
        const card = buildApprovalScopeCard({
          scopes: kind.scopes.length ? kind.scopes : ["approval:approval", "approval:definition"],
          reason: kind.msg,
          appId: this.deps.getConfig()?.appId,
          retry: retryCode ? { action: "pi_feishu_appr_subscribe", code: retryCode } : undefined,
        });
        await transport.createCard(notifyChatId, card).catch(() => undefined);
      }
      return false;
    }
  }

  /* ---------------- 按钮回调 ---------------- */

  /** 处理审批卡按钮；返回新卡片（原地刷新）或 {toast}（轻提示） */
  async handleAction(action: FeishuCardAction): Promise<object | void> {
    const value = parseApprovalActionValue(action.value);
    if (!value) return;
    const transport = this.deps.getTransport();
    const api = this.api();
    const approvalCode = this.approvalCode();
    if (!transport || !api) return;
    if (!approvalCode) {
      return buildApprovalSetupCard({ reason: "未配置 learnApproval.approvalCode。", configPath: this.deps.configPath });
    }
    try {
      if (value.action === "pi_feishu_appr_list") {
        // 与 /approvals 命令同一道门：待办列表是个人数据，卡片被转发到群里后
        // 点「刷新列表」也不能把列表服出来（fail-closed：会话类型确认不了也拒绝）。
        const chatKind = await this.listChatKind(action.chatId);
        if (chatKind !== "p2p") {
          return toast(
            "error",
            chatKind === "group"
              ? "待办列表是个人数据，仅支持在与机器人的私聊中使用：请在私聊里发 /approvals。"
              : "无法确认当前会话类型，已拒绝展示待办列表（仅支持私聊）。",
          );
        }
        return await this.pendingListCard(action.operatorOpenId);
      }
      if (value.action === "pi_feishu_appr_subscribe") {
        this.subscription = "unknown";
        const ok = await this.ensureSubscription(undefined, value.code);
        return await this.refreshCard(value.code, ok ? "✅ 已订阅审批事件，状态将自动推送。" : "⚠️ 订阅仍失败，继续用轮询兜底。");
      }
      if (value.action === "pi_feishu_appr_refresh") {
        return await this.refreshCard(value.code);
      }
      if (value.action === "pi_feishu_appr_pass" || value.action === "pi_feishu_appr_reject") {
        return await this.decide(api, approvalCode, value, action.operatorOpenId);
      }
      if (value.action === "pi_feishu_appr_cancel") {
        return await this.cancel(api, approvalCode, value.code, action.operatorOpenId);
      }
      if (value.action === "pi_feishu_appr_remind") {
        return await this.remind(api, value.code, action.operatorOpenId);
      }
    } catch (error) {
      const info = error instanceof ApprovalApiError ? { code: error.code, msg: error.message } : extractApprovalError(error);
      const kind = classifyApprovalFailure(info);
      if (kind.kind === "scope") {
        return buildApprovalScopeCard({
          scopes: kind.scopes,
          reason: kind.msg,
          appId: this.deps.getConfig()?.appId,
          retry: value,
        });
      }
      debugLog("feishu.approval.action_failed", { action: value.action, error: info.msg });
      if (!("code" in value)) return buildApprovalListCard({ tasks: [], note: `❌ 查询失败：${info.msg}` });
      return await this.refreshCard(value.code, `❌ 操作失败：${info.msg}`).catch(() => undefined);
    }
  }

  /**
   * 「刷新列表」按钮所在会话的类型（im/v1/chats/:chat_id 的 chat_mode）。
   * 拿不到 chatId / 接口失败 / 业务码非 0 → unknown（调用方按非私聊拒绝，fail-closed）。
   */
  private async listChatKind(chatId?: string): Promise<"p2p" | "group" | "unknown"> {
    const id = String(chatId ?? "").trim();
    const api = this.api();
    if (!id || !api) return "unknown";
    try {
      const res = await api.request({
        url: `/open-apis/im/v1/chats/${encodeURIComponent(id)}`,
        method: "GET",
      });
      if (typeof res?.code === "number" && res.code !== 0) return "unknown";
      return res?.data?.chat_mode === "p2p" ? "p2p" : "group";
    } catch (error) {
      debugLog("feishu.approval.list_chat_info_failed", { chatId: id, error: String(error) });
      return "unknown";
    }
  }

  /** 同意/拒绝：先查详情校验点击者是当前审批人（fail-closed），再代操作 */
  private async decide(api: LearnApprovalApi, approvalCode: string, value: ApprovalActionValue & { code: string }, operatorOpenId: string): Promise<object> {
    const detail = await fetchInstanceDetail(api, value.code);
    const task = resolveApproverTask(detail, operatorOpenId);
    if (!task) {
      return toast("error", "你不是该审批单的当前审批人（或任务已处理），无法同意/拒绝。");
    }
    if (mapInstanceStatus(detail?.status) !== "PENDING") {
      return toast("info", "该审批已结束，无需再操作。");
    }
    const args = { approvalCode, instanceCode: value.code, taskId: String(task.id), operatorOpenId };
    if (value.action === "pi_feishu_appr_pass") {
      await approveTask(api, args);
    } else {
      await rejectTask(api, args);
    }
    const passed = value.action === "pi_feishu_appr_pass";
    debugLog("feishu.approval.decided", { code: value.code, operatorOpenId, passed });
    // 操作成功后以服务端最新状态为准（多节点审批可能仍在途）
    const note = passed ? "✅ 已同意（以服务端最新状态为准）。" : "❌ 已拒绝。";
    const card = await this.refreshCard(value.code, note);
    await this.syncTracked(value.code);
    return card;
  }

  /** 撤回：仅发起人；撤销规则未开时把要开的管理员开关写进卡片 */
  private async cancel(api: LearnApprovalApi, approvalCode: string, code: string, operatorOpenId: string): Promise<object> {
    const detail = await fetchInstanceDetail(api, code);
    if (!isApprovalInitiator(detail, operatorOpenId)) {
      return toast("error", "只有发起人可以撤回该审批。");
    }
    try {
      await cancelInstance(api, { approvalCode, instanceCode: code, initiatorOpenId: operatorOpenId });
    } catch (error) {
      const info = error instanceof ApprovalApiError ? { code: error.code, msg: error.message } : extractApprovalError(error);
      const kind = classifyApprovalFailure(info);
      if (kind.kind === "revoke") {
        return await this.refreshCard(
          code,
          "❌ 撤回被拒：请管理员在**审批管理后台 → 该审批定义 → 更多设置**勾选「允许撤销审批中的申请」后重试。\n"
          + `原始错误：${info.msg}`,
        );
      }
      throw error;
    }
    const card = await this.refreshCard(code, "🗑 已撤回。");
    await this.syncTracked(code);
    return card;
  }

  /**
   * 催办：仅发起人。官方 instances/remind 仅 user token，这里用机器人私信
   * 当前 PENDING 的审批人代替（见 README 的替代口径）。
   */
  private async remind(api: LearnApprovalApi, code: string, operatorOpenId: string): Promise<object> {
    const detail = await fetchInstanceDetail(api, code);
    if (!isApprovalInitiator(detail, operatorOpenId)) {
      return toast("error", "只有发起人可以催办。");
    }
    const approvers = pendingApproverOpenIds(detail);
    if (!approvers.length) return toast("info", "当前没有待处理的审批人，无需催办。");
    let sent = 0;
    for (const openId of approvers) {
      try {
        await api.request({
          url: "/open-apis/im/v1/messages",
          method: "POST",
          params: { receive_id_type: "open_id" },
          data: {
            receive_id: openId,
            msg_type: "text",
            content: JSON.stringify({ text: `🔔 催办：你有一张 Pi 进化审批待处理（实例 ${code}），请在飞书「审批」里处理，或回到审批卡点「同意/拒绝」。` }),
          },
        });
        sent += 1;
      } catch (error) {
        debugLog("feishu.approval.remind_failed", { code, openId, error: String(error) });
      }
    }
    if (!sent) return toast("error", "催办私信发送失败，请稍后重试。");
    return toast("success", `已私信催办 ${sent} 位审批人。`);
  }

  /** 按服务端最新状态重建审批卡（note 可选） */
  private async refreshCard(code: string, note?: string): Promise<object> {
    const api = this.api();
    const tracked = this.tracked.get(code);
    let status: LearnApprovalStatus = tracked?.status ?? "PENDING";
    let detail: any;
    if (api) {
      try {
        detail = await fetchInstanceDetail(api, code);
        status = mapInstanceStatus(detail?.status);
      } catch (error) {
        debugLog("feishu.approval.refresh_failed", { code, error: String(error) });
      }
    }
    return buildApprovalCard({
      code,
      status,
      applicantLabel: tracked?.applicantOpenId || (detail?.open_id ? String(detail.open_id) : undefined),
      bodyPreview: tracked?.bodyPreview,
      note,
    });
  }

  /* ---------------- 状态推送 + 轮询兜底 ---------------- */

  /** WS v1 事件 approval_instance（RequestHandle.parse 后字段已平铺） */
  async handleInstanceEvent(data: any): Promise<void> {
    const code = String(data?.instance_code ?? "").trim();
    if (!code) return;
    const tracked = this.tracked.get(code);
    if (!tracked) return;
    const status = mapInstanceStatus(data?.status);
    debugLog("feishu.approval.event", { code, status });
    if (status === "PENDING") {
      tracked.nextPollAt = this.now() + SAFETY_POLL_MS;
      await this.pushCard(tracked);
      return;
    }
    await this.finalize(tracked, status);
  }

  /** 操作后把跟踪表状态同步到服务端（终态即收尾） */
  private async syncTracked(code: string): Promise<void> {
    const tracked = this.tracked.get(code);
    const api = this.api();
    if (!tracked || !api) return;
    try {
      const detail = await fetchInstanceDetail(api, code);
      const status = mapInstanceStatus(detail?.status);
      if (status !== "PENDING") await this.finalize(tracked, status);
      else tracked.status = status;
    } catch (error) {
      debugLog("feishu.approval.sync_failed", { code, error: String(error) });
    }
  }

  private ensureTimer(): void {
    if (this.timer !== undefined) return;
    const set = this.deps.setInterval ?? ((fn, ms) => setInterval(fn, ms));
    // 直接传 tick（返回 Promise）：单测手动触发时可 await 完整收尾；内部已逐实例 catch
    this.timer = set(() => this.tick(), TICK_MS);
  }

  /** 轮询兜底：订阅成功 60s 一次安全网；订阅失败按 pollIntervalSec（默认 5s） */
  private async tick(): Promise<void> {
    const api = this.api();
    if (!api) return;
    const now = this.now();
    const interval = this.subscription === "ok" ? SAFETY_POLL_MS : this.fallbackPollMs();
    for (const tracked of [...this.tracked.values()]) {
      if (now < tracked.nextPollAt) continue;
      tracked.nextPollAt = now + interval;
      try {
        const detail = await fetchInstanceDetail(api, tracked.code);
        const status = mapInstanceStatus(detail?.status);
        if (status !== "PENDING") await this.finalize(tracked, status);
      } catch (error) {
        debugLog("feishu.approval.poll_failed", { code: tracked.code, error: String(error) });
      }
    }
    if (!this.tracked.size) this.stop();
  }

  private async pushCard(tracked: TrackedApproval): Promise<void> {
    const transport = this.deps.getTransport();
    if (!transport || !tracked.messageId) return;
    await transport.updateCard(tracked.messageId, this.cardFor(tracked)).catch((error) => {
      debugLog("feishu.approval.card_update_failed", { code: tracked.code, error: String(error) });
    });
  }

  private async finalize(tracked: TrackedApproval, status: LearnApprovalStatus): Promise<void> {
    if (!this.tracked.has(tracked.code)) return;
    this.tracked.delete(tracked.code);
    tracked.status = status;
    const transport = this.deps.getTransport();
    if (!transport) return;
    const note = TERMINAL_NOTE[status] ?? `审批状态：${status}`;
    if (tracked.messageId) {
      await transport.updateCard(tracked.messageId, this.cardFor(tracked, note)).catch(() => undefined);
    }
    await transport.sendText(tracked.chatId, `🧬 进化审批状态更新（实例 ${tracked.code}）：${note}`)
      .catch(() => undefined);
    debugLog("feishu.approval.finalized", { code: tracked.code, status });
  }

  private cardFor(tracked: TrackedApproval, note?: string) {
    return buildApprovalCard({
      code: tracked.code,
      status: tracked.status,
      applicantLabel: tracked.applicantOpenId,
      bodyPreview: tracked.bodyPreview,
      note,
    });
  }

  /**
   * 待办审批列表卡（/approvals 命令与列表按钮共用）；缺权限时同样发授权卡。
   * 只列配置的进化审批定义（learnApproval.approvalCode）下的待办：
   * 列表按钮的同意/拒绝固定用该 approval_code，别的定义的实例列出来也点不动。
   * 未配置 approvalCode 时发配置引导卡（与 handleAction 口径一致）。
   */
  async pendingListCard(openId: string): Promise<object> {
    const api = this.api();
    if (!api) return buildApprovalListCard({ tasks: [], note: "飞书连接未启动，无法查询。" });
    const approvalCode = this.approvalCode();
    if (!approvalCode) {
      return buildApprovalSetupCard({ reason: "未配置 learnApproval.approvalCode，无法确定进化审批定义。", configPath: this.deps.configPath });
    }
    try {
      const { tasks, truncated } = await listPendingTasks(api, openId, approvalCode);
      // 分页扫到上限仍有更多 → 明示可能漏列，绝不静默截断
      const note = truncated
        ? `仅列出当前配置的进化审批定义下的待办。⚠️ 待办总数超过扫描上限（${PENDING_QUERY_MAX_PAGES * PENDING_QUERY_PAGE_SIZE} 条），列表可能不完整；请先处理部分待办后点「刷新列表」。`
        : "仅列出当前配置的进化审批定义下的待办。";
      return buildApprovalListCard({ tasks, note });
    } catch (error) {
      const info = error instanceof ApprovalApiError ? { code: error.code, msg: error.message } : extractApprovalError(error);
      const kind = classifyApprovalFailure(info);
      if (kind.kind === "scope") {
        return buildApprovalScopeCard({
          scopes: kind.scopes.length ? kind.scopes : ["approval:approval:readonly"],
          reason: kind.msg,
          appId: this.deps.getConfig()?.appId,
          retry: { action: "pi_feishu_appr_list" },
        });
      }
      return buildApprovalListCard({ tasks: [], note: `❌ 查询失败：${info.msg}` });
    }
  }

  /** 停掉轮询（daemon 退出/单测收尾用） */
  stop(): void {
    if (this.timer === undefined) return;
    const clear = this.deps.clearInterval ?? ((handle) => clearInterval(handle as any));
    clear(this.timer);
    this.timer = undefined;
  }
}

function toast(type: "error" | "success" | "info", content: string): object {
  return { toast: { type, content } };
}