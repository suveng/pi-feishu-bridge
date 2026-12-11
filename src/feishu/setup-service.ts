/**
 * 配置体检（/setup）的编排层：跑体检 → 发汇总卡；处理卡片按钮
 * （重新检查 / 一键注册斜杠指令）。
 *
 * 安全口径（与 PR #9 的「刷新列表」私聊门一致，fail-closed）：
 * - /setup 命令本身只在私聊派发（message-handler 里按 chatType 拦）；
 * - 卡片按钮不信任命令侧的门：卡片可能被转发到群，服务端再按
 *   im/v1/chats/:chat_id 的 chat_mode 校验一次，拿不到 / 接口失败 /
 *   业务码非 0 → unknown → 一律拒绝，绝不跑体检或写操作。
 * - 一键修复只重跑 syncSlashCommands（幂等注册，桥接既有能力）；
 *   不做 application v7 的 patch/publish（扫码建的应用不支持，且要审核，见 setup-doctor.ts）。
 */
import { debugLog } from "./debug.ts";
import { runSetupDoctor, type SetupDoctorReport } from "./setup-doctor.ts";
import { buildSetupDoctorCard, parseSetupActionValue } from "./setup-cards.ts";
import { isSetupWizardActionValue } from "./setup-wizard-cards.ts";
import type { FeishuSetupWizardService } from "./setup-wizard-service.ts";
import type { SetupWizardCommand } from "./setup-wizard.ts";
import { syncSlashCommands } from "./slash-commands.ts";
import type { FeishuCardAction, FeishuConfig, FeishuMessage } from "./types.ts";
import type { WsConnectionStatus } from "./ws-status.ts";

/** 只依赖 transport 的这几个能力，便于单测注入 fake */
export type SetupTransport = {
  requestApi(args: { url: string; method: string; params?: unknown; data?: unknown }): Promise<any>;
  getWsConnectionStatus?: () => WsConnectionStatus | undefined;
  isRunning?: () => boolean;
};

export type SetupServiceDeps = {
  getTransport: () => SetupTransport | undefined;
  getConfig: () => FeishuConfig | undefined;
  /** config.pi.json 路径（配置指引展示用） */
  configPath: string;
  /** 引导向导（/setup 子命令与 wizard 按钮）；不传则子命令回「未启用」提示 */
  wizard?: FeishuSetupWizardService;
};

export class FeishuSetupService {
  private readonly deps: SetupServiceDeps;

  constructor(deps: SetupServiceDeps) {
    this.deps = deps;
  }

  /** 跑一遍体检（transport 未启动时 API 探针记 fail，不抛错） */
  async runDoctor(): Promise<SetupDoctorReport> {
    const transport = this.deps.getTransport();
    return runSetupDoctor({
      api: transport ? { request: (args) => transport.requestApi(args) } : undefined,
      config: this.deps.getConfig(),
      configPath: this.deps.configPath,
      wsStatus: transport?.getWsConnectionStatus?.(),
      wsRunning: transport?.isRunning?.(),
    });
  }

  /** /setup 命令入口：裸 /setup 返回体检汇总卡；带子命令交给向导（私聊门在 message-handler 里） */
  async handleCommand(msg?: FeishuMessage, wizard?: SetupWizardCommand): Promise<object | string> {
    if (wizard) {
      if (!this.deps.wizard || !msg) return "配置向导未启用（当前运行方式没有挂载向导服务）。";
      return this.deps.wizard.handleCommand(msg, wizard);
    }
    const report = await this.runDoctor();
    debugLog("feishu.setup.doctor", { ok: report.okCount, warn: report.warnCount, fail: report.failCount });
    return buildSetupDoctorCard(report);
  }

  /** 卡片按钮：重新检查 / 一键注册斜杠指令 / 向导动作。返回新卡片（原地刷新）或 {toast}。 */
  async handleAction(action: FeishuCardAction): Promise<object | void> {
    // 向导按钮（pi_feishu_setup_wizard_ 前缀是 pi_feishu_setup_ 的子集）：
    // owner 门 + 私聊门都在向导服务里 fail-closed，不信任命令侧的门。
    if (isSetupWizardActionValue(action.value)) {
      if (!this.deps.wizard) return toast("error", "配置向导未启用。");
      return this.deps.wizard.handleAction(action);
    }
    const value = parseSetupActionValue(action.value);
    if (!value) return;
    // 私聊门（fail-closed）：会话类型确认不了也拒绝
    const chatKind = await this.chatKind(action.chatId);
    if (chatKind !== "p2p") {
      return toast(
        "error",
        chatKind === "group"
          ? "配置体检仅支持在与机器人的私聊中使用：请在私聊里发 /setup。"
          : "无法确认当前会话类型，已拒绝执行（仅支持私聊）。",
      );
    }
    try {
      if (value.action === "pi_feishu_setup_fix_slash") {
        const note = await this.fixSlashCommands();
        const report = await this.runDoctor();
        return buildSetupDoctorCard(report, { note });
      }
      const report = await this.runDoctor();
      return buildSetupDoctorCard(report);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      debugLog("feishu.setup.action_failed", { action: value.action, error: message });
      return toast("error", `体检执行出错：${message}`);
    }
  }

  /** 一键修复：重跑幂等的斜杠指令注册，返回可读回执 */
  private async fixSlashCommands(): Promise<string> {
    const transport = this.deps.getTransport();
    const config = this.deps.getConfig();
    if (!transport || !config) return "⚠️ 飞书连接未启动或未配置，无法注册指令。";
    const result = await syncSlashCommands({ request: (args: any) => transport.requestApi(args) }, config);
    if (!result.ok) {
      return `❌ 指令注册失败：${result.reason ?? "未知原因"}（缺权限时按下方「去授权」开通并发布版本后重试）。`;
    }
    const parts = [
      result.created.length ? `新建 ${result.created.length} 条` : "",
      result.updated.length ? `更新 ${result.updated.length} 条` : "",
      result.deleted.length ? `清退 ${result.deleted.length} 条` : "",
    ].filter(Boolean);
    debugLog("feishu.setup.fix_slash", { created: result.created, updated: result.updated, deleted: result.deleted });
    return parts.length
      ? `✅ 指令注册完成：${parts.join("，")}（客户端面板缓存约 3 分钟，稍等可见）。`
      : "✅ 指令已是最新，无需变更。";
  }

  /**
   * 按钮所在会话的类型（im/v1/chats/:chat_id 的 chat_mode）。
   * 拿不到 chatId / 接口失败 / 业务码非 0 → unknown（调用方按非私聊拒绝）。
   */
  private async chatKind(chatId?: string): Promise<"p2p" | "group" | "unknown"> {
    const id = String(chatId ?? "").trim();
    const transport = this.deps.getTransport();
    if (!id || !transport) return "unknown";
    try {
      const res = await transport.requestApi({
        url: `/open-apis/im/v1/chats/${encodeURIComponent(id)}`,
        method: "GET",
      });
      if (typeof res?.code === "number" && res.code !== 0) return "unknown";
      return res?.data?.chat_mode === "p2p" ? "p2p" : "group";
    } catch (error) {
      debugLog("feishu.setup.chat_info_failed", { chatId: id, error: String(error) });
      return "unknown";
    }
  }
}

function toast(type: "error" | "success" | "info", content: string): object {
  return { toast: { type, content } };
}
