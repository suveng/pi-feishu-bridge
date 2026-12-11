import { processAttachments } from "./attachment-processor.ts";
import type { FeishuImageInput } from "./attachments.ts";
import { buildDeliveryCard, buildModelCard, buildResumeCard, buildThinkingCard, buildWorkspaceCard } from "./cards.ts";
import type { ConversationRuntime } from "./runtime.ts";
import { claimFeishuMessage, markFeishuMessage } from "./dedupe-store.ts";
import { debugLog } from "./debug.ts";
import { guardNearDuplicate, isDuplicateContent } from "./dedupe-guard.ts";
import { dispatchPoolIntent } from "./pool-intent-dispatch.ts";
import { sendCollectionIntakeCard } from "./pool-intent-actions.ts";
import { loadConfig } from "./config.ts";
import { handleConfigCommand } from "./config-command.ts";
import { conversationKey, conversationLabel, buildPromptWithQuote, buildRequesterMarker, getCommandList, normalizeForDedupe, parseBotCommand, parseMessageInput, pruneRecentMap, stripRerunMarker, textSimilarity, NEAR_DUPLICATE_THRESHOLD } from "./messages.ts";
import { buildPrompt } from "./message-prompt.ts";
import { resolveUserName } from "./user-name.ts";
import { buildRequirementListReply } from "./requirement-list.ts";
import {
  findNeedBrief,
  poolRootOf,
  readPoolTasks,
  setNeedAnnouncedStage,
  setNeedAvatarStage,
  setNeedGroupChat,
  setNeedGroupError,
  readOwners,
} from "./requirement-pool.ts";
import { renderPoolPanel, renderTaskListPanel } from "./pool-panel-actions.ts";
import type { PoolPanelPage } from "./pool-panel-types.ts";
import { applyGroupStageAvatar, avatarCachePath } from "./group-stage.ts";
import {
  buildAnnouncementText,
  buildGroupName,
  createRequirementGroup,
  findMemberByName,
  resolveMemberDirectory,
  resolveVisibleMembers,
  sendGroupAnnouncement,
  addGroupMembers,
  renameGroup,
} from "./group-provision.ts";
import { ReplyCard, resolveCardTarget } from "./reply-card.ts";
import type { FeishuBridgeStore } from "./bridge-store.ts";
import type { FeishuScheduleService } from "./schedule-service.ts";
import type { FeishuApprovalService } from "./approval-service.ts";
import type { FeishuSetupService } from "./setup-service.ts";
import type { FeishuTransport } from "./transport.ts";
import { formatWsConnectionStatus } from "./ws-status.ts";
import type { FeishuMessage } from "./types.ts";

/** `/restart` 的宿主实现由 Pi 适配器注入（只有它知道 daemon 启动形状与扩展入口） */
export type RestartRequest = {
  trigger: { messageId: string; chatId: string };
  force?: boolean;
  hasActiveRun: boolean;
};

export type FeishuMessageHandlerHooks = {
  restart?: (request: RestartRequest) => Promise<{ ok: boolean; error?: string }>;
  /** 定时任务服务：/sched 命令交给它处理（卡片面板、新建、一句话建任务） */
  schedule?: FeishuScheduleService;
  /** 审批闭环服务：/approvals 命令查「待我审批」（卡片里直接同意/拒绝） */
  approvals?: FeishuApprovalService;
  /** 配置体检服务：/setup 命令跑体检并发汇总卡（仅私聊） */
  setup?: FeishuSetupService;
};

export class FeishuMessageHandler {
  private readonly seen = new Set<string>();
  private readonly recentContent = new Map<string, number>();
  /** 每个会话最近一次送进模型的正文，用于「同一句话重发」拦截 */
  private readonly recentPrompts = new Map<string, { text: string; at: number }>();
  private readonly conversations: ConversationRuntime;
  private readonly getTransport: () => FeishuTransport | undefined;
  private readonly bridgeStore?: FeishuBridgeStore;
  private readonly hooks: FeishuMessageHandlerHooks;

  constructor(
    conversations: ConversationRuntime,
    getTransport: () => FeishuTransport | undefined,
    bridgeStore?: FeishuBridgeStore,
    hooks?: FeishuMessageHandlerHooks,
  ) {
    this.conversations = conversations;
    this.getTransport = getTransport;
    this.bridgeStore = bridgeStore;
    this.hooks = hooks ?? {};
  }

  reset() {
    this.seen.clear();
    this.recentContent.clear();
    this.recentPrompts.clear();
  }

  async handle(msg: FeishuMessage) {
    const transport = this.getTransport();
    if (!transport) return;

    /**
     * 本轮结局，finally 里据此把「收到消息」时贴的表情收尾：
     * done → DONE，failed → CRY，ignored（去重命中 / 空消息）→ 直接摘掉。
     */
    let outcome: "done" | "failed" | "ignored" = "ignored";
    /** 本地包装 markFeishuMessage：顺手记下结局，避免每个出口各写一遍 */
    const mark = async (status: "replied" | "ignored" | "failed", error?: string) => {
      if (status === "replied") outcome = "done";
      else if (status === "failed") outcome = "failed";
      await markFeishuMessage(msg.messageId, status, error);
    };

    try {
      if (this.seen.has(msg.messageId)) return;
      if (!(await claimFeishuMessage(msg.messageId))) return;
      this.seen.add(msg.messageId);
      if (this.seen.size > 2000) this.seen.clear();

      const cfg = loadConfig();
      const parsed = parseMessageInput(msg, transport.getBotOpenId(), {
        parseInteractiveCards: cfg?.parseInteractiveCards !== false,
      });
      let text = parsed.text || "";
      const key = conversationKey(msg);
      this.bridgeStore?.bindConversation(key, msg);

      // 展开引用/回复的父消息（告警卡片场景）
      let quoted: { msgType: string; text: string } | null = null;
      if (cfg?.includeQuotedMessage !== false && (msg.parentId || msg.rootId)) {
        const q = await transport.getQuotedContext(
          msg,
          transport.getBotOpenId(),
          cfg?.quotedMessageMaxChars ?? 8000,
        );
        if (q?.text) {
          quoted = { msgType: q.msgType, text: q.text };
          for (const a of q.attachments || []) parsed.attachments.push(a);
        }
      }

      debugLog("feishu.handler.parsed", {
        messageId: msg.messageId,
        key,
        chatMode: msg.chatMode,
        threadId: msg.threadId || msg.rootId || msg.parentId,
        textLength: text.length,
        source: parsed.source,
        quoted: Boolean(quoted),
        attachments: parsed.attachments.map((item) => ({
          kind: item.kind,
          fileKey: item.fileKey,
          fileName: item.fileName,
        })),
      });

      if (!parsed.attachments.length) {
        if (!text && !quoted) {
          await mark("ignored");
          return;
        }
        if (text) {
          const handled = await this.handleCommand(msg, key, text);
          if (handled) {
            await mark("replied");
            return;
          }
        }
      }

      // 「重发 / /again」是显式要求重跑：剥掉前缀后照常开新一轮
      const withoutMarker = stripRerunMarker(text);
      const forceRerun = withoutMarker !== text;
      if (forceRerun) text = withoutMarker;

      if (!forceRerun && isDuplicateContent({ recentContent: this.recentContent, msg, key, text, attachments: parsed.attachments })) {
        await mark("ignored");
        return;
      }

      // 自然语言下单（2026-12-02）：「建任务到 1.3.6 任务集并拉群」这类整句不交给 LLM 猜，
      // 直接把池 / 任务集 / 版本预填进卡片让人确认。没命中就照旧走下面的大模型流程。
      if (!forceRerun && !parsed.attachments.length) {
        const intentHandled = await dispatchPoolIntent({ msg, key, text, cwd: this.conversations.getStatus(key).cwd, transport });
        if (intentHandled) {
          await mark("replied");
          return;
        }
      }

      if (!forceRerun && (await guardNearDuplicate({ recentPrompts: this.recentPrompts, replyText: (id: string, body: string) => transport.replyText(id, body), msg, key, text }))) {
        await mark("replied");
        return;
      }

      const model = await this.conversations.getSelectedModel(key);
      const modelSupportsImage = Boolean(model?.supportsImage);
      debugLog("feishu.handler.model", {
        messageId: msg.messageId,
        key,
        model: model ? `${model.provider}/${model.id}` : undefined,
        modelSupportsImage,
      });

      const processed = await processAttachments(msg, parsed.attachments, modelSupportsImage, transport);
      const { imageInputs, fileSections, downloadErrors, skippedImageCount } = processed;

      if (skippedImageCount > 0 && imageInputs.length === 0 && !fileSections.length && !text.trim()) {
        await transport.replyText(
          msg.messageId,
          "当前模型不支持图片解析。请先发送 /model 并切换到支持图片的模型后，再重发图片。",
        );
        await mark("replied");
        return;
      }

      if (downloadErrors.length && !imageInputs.length && !fileSections.length && !text.trim()) {
        await transport.replyText(msg.messageId, `没有可处理的内容：${downloadErrors.join("；")}`);
        await mark("replied");
        return;
      }

      // 提出人姓名（可选增强）：查不到（缺 contact 字段权限 / 超时 / 网络）就降级回 open_id，
      // 绝不阻塞消息处理，也不抛错（见 user-name.ts 的口径）。
      const senderName = await resolveUserName(msg.senderOpenId, cfg);
      const basePrompt = buildPrompt(msg, text, fileSections, imageInputs, skippedImageCount, modelSupportsImage, downloadErrors, senderName);
      const prompt = buildPromptWithQuote(basePrompt, quoted);
      // 单卡：全程 header；流式参数来自 config/env
      const useStreaming = cfg?.streamingReply !== false;
      // 发到哪里由 resolveCardTarget 统一决定：普通会话平铺，话题群才 reply
      const route = this.bridgeStore?.getRoute(key) ?? {
        chatId: msg.chatId,
        chatType: msg.chatType,
        lastMessageId: msg.messageId,
        threadMessageId: msg.threadId || msg.rootId || msg.parentId,
      };
      const card = new ReplyCard(key, resolveCardTarget(route), transport, {
        enabled: useStreaming,
        printFrequencyMs: cfg?.streamPrintFrequencyMs,
        printStep: cfg?.streamPrintStep,
        pushIntervalMs: cfg?.streamPushIntervalMs,
      });
      await card.start();

      await this.conversations.promptWithImages(
        key,
        prompt,
        imageInputs,
        async (reply) => {
          await card.completeWithAnswer(reply || "（无内容）");
        },
        card,
        useStreaming ? (delta) => card.append(delta) : undefined,
      );
      await mark("replied");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      debugLog("feishu.handler.error", { messageId: msg.messageId, error: message });
      await mark("failed", message);
      await this.getTransport()?.replyText(msg.messageId, `Pi error: ${message}`);
    } finally {
      // 任何出口都要收尾，否则「收到」表情会一直贴在消息上
      await transport.settleReaction(msg.messageId, outcome);
    }
  }

  /**
   * 自然语言建任务：命中「动作词 + 池/任务集/版本」的句子就发预填卡片。
   * 返回 true 表示已处理（调用方不再把这句交给 LLM）。
   * 没有需求池、解析不命中、发卡失败，一律返回 false 让原流程继续，绝不吞消息。
   */
  private async handleCommand(msg: FeishuMessage, key: string, text: string) {
    const command = parseBotCommand(text);
    if (!command) return false;

    const transport = this.getTransport();
    if (!transport) return true;

    if (command.name === "new") {
      await this.conversations.newConversation(key, async (reply) => {
        await transport.replyText(msg.messageId, reply);
      });
      return true;
    }

    if (command.name === "model") {
      const models = await this.conversations.getAvailableModels();
      if (!models.length) {
        await transport.replyText(msg.messageId, "当前没有可用模型。请先在 Pi 里完成模型登录或 API Key 配置。");
        return true;
      }
      const currentModel = await this.conversations.getSelectedModel(key);
      await transport.replyCard(msg.messageId, buildModelCard(key, models, currentModel));
      return true;
    }

    if (command.name === "thinking") {
      const [currentModel, thinking] = await Promise.all([
        this.conversations.getSelectedModel(key),
        this.conversations.getThinkingStatus(key),
      ]);
      await transport.replyCard(msg.messageId, buildThinkingCard(key, currentModel, thinking));
      return true;
    }

    if (command.name === "resume") {
      const page = await this.conversations.listResumeSessions(key, "current", 0);
      await transport.replyCard(msg.messageId, buildResumeCard(page));
      return true;
    }

    if (command.name === "rename") {
      if (!this.conversations.renameConversation) {
        await transport.replyText(msg.messageId, "当前运行时不支持重命名会话。");
        return true;
      }
      await this.conversations.renameConversation(key, command.title, async (reply) => {
        await transport.replyText(msg.messageId, reply);
      });
      return true;
    }

    if (command.name === "stop") {
      await this.conversations.stopConversation(key, async (reply) => {
        await transport.replyText(msg.messageId, reply);
      });
      return true;
    }

    if (command.name === "workspace") {
      if (!command.path && this.conversations.getWorkspaceSummary) {
        const summary = this.conversations.getWorkspaceSummary(key);
        await transport.replyCard(msg.messageId, buildWorkspaceCard(key, summary));
        return true;
      }
      await this.conversations.switchWorkspace(key, command.path, async (reply) => {
        await transport.replyText(msg.messageId, reply);
      });
      return true;
    }

    if (command.name === "status") {
      const st = this.conversations.getStatus(key);
      const ctx = await this.conversations.getContextStatus(key);
      const model = await this.conversations.getActualModel(key);
      const thinking = await this.conversations.getThinkingStatus(key);
      const formatTokens = (n: number) => {
        if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
        if (n >= 1_000) return `${(n / 1_000).toFixed(0)}k`;
        return `${n}`;
      };
      const ctxLine = ctx && ctx.tokens !== null && ctx.contextWindow
        ? `${(ctx.percent ?? 0).toFixed(1)}% / ${formatTokens(ctx.contextWindow)} (↑${formatTokens(ctx.tokens ?? 0)} tokens)`
        : "暂无数据（发送一条消息后才会显示）";
      const stateLine = st.hasActiveRun
        ? (st.activeStopped ? "⏹ 已停止" : "🟢 正在生成回复")
        : "⚪ 空闲";
      // WS 连接健康度：旧版假 transport 没有该方法，可选调用兼容
      const wsLine = formatWsConnectionStatus(transport.getWsConnectionStatus?.());
      await transport.replyText(
        msg.messageId,
        [
          "📊 当前状态",
          "",
          `状态: ${stateLine}`,
          `连接: ${wsLine}`,
          `目录: ${st.cwd}`,
          `模型: ${model}`,
          `thinking: ${thinking.available ? thinking.currentLevel || "(unknown)" : "(unavailable)"}`,
          `上下文: ${ctxLine}`,
        ].join("\n"),
      );
      return true;
    }

    if (command.name === "requirement-list") {
      // 需求池只在私聊可查：群聊里回清单会给全群刷屏，且清单里可能含未公开需求
      if (msg.chatType !== "p2p") {
        await transport.replyText(msg.messageId, "该命令仅在私聊可用。");
        return true;
      }
      // 需求池挂在会话当前工作区下，cwd 与 /status 同源
      const { cwd } = this.conversations.getStatus(key);
      await transport.replyText(msg.messageId, buildRequirementListReply(cwd, command.query));
      return true;
    }

    if (command.name === "stage-owners") {
      // 2026-12-03 起并入 /pool 面板「设置页」：选阶段 + 填姓名绑定，另有「解绑阶段 @ 人」。
      // 面板里不依赖 @ 语法，直接填姓名（后端去可见成员里反查 open_id），比群里 @ 更好用。
      const { cwd } = this.conversations.getStatus(key);
      const root = poolRootOf(cwd);
      if (!root) {
        await transport.replyText(msg.messageId, "当前工作区下没有 知识库/需求池，无法打开任务池面板。");
        return true;
      }
      await transport.createCard(
        msg.chatId,
        renderPoolPanel(root, {
          cwd,
          page: "settings",
          notice: {
            level: "info",
            content:
              "`/stage-owners` 已并入 /pool 面板的「设置」页：「阶段固定 @ 人」绑定、「解绑阶段 @ 人」解除，不用再记命令。",
          },
        }),
      );
      return true;
    }

    if (command.name === "requirement-pool") {
      const { cwd } = this.conversations.getStatus(key);
      const root = poolRootOf(cwd);
      if (!root) {
        await transport.replyText(msg.messageId, "当前工作区下没有 知识库/需求池，无法打开任务池面板。");
        return true;
      }

      // /pool：发按钮面板。统计现算，卡片本身不读盘；
      // 首屏直接把「全部任务」清单带出来（用户要求：打开面板不仅展开任务二级菜单，还要自动查全部任务）
      if (command.command.kind === "panel") {
        await transport.createCard(msg.chatId, renderTaskListPanel(root, { cwd }));
        return true;
      }

      // `/set [任务集]`：草稿直接入任务集（集选错会建错群，所以先弹预填卡确认）
      if (command.command.kind === "draft-set") {
        const hint = command.command.collection;
        await sendCollectionIntakeCard({ transport, chatId: msg.chatId, messageId: msg.messageId, cwd, chatType: msg.chatType, ...(hint ? { collectionHint: hint } : {}) });
        return true;
      }

      // 2026-12-03 起任务池只剩 /pool 一个入口：其余命令全部并入面板分页。
      // 旧命令不静默丢弃 —— 回一张面板卡（带「已并入」提示并跳到对应页），
      // 否则用户敲完命令一片安静，会以为机器人没听见。
      // 从原文里取回用户敲的命令名（只在提示里用，取不到就写成 /pool 自己）
      const typed = (/\/[A-Za-z][A-Za-z0-9-]*/.exec(msg.content ?? "") || ["/pool"])[0];
      const page: PoolPanelPage = command.command.kind.startsWith("version-")
        ? "versions"
        : command.command.kind.startsWith("collection-")
          ? "collections"
          : "tasks";
      debugLog("feishu.pool.legacy_command", { command: typed, kind: command.command.kind });
      await transport.createCard(
        msg.chatId,
        renderPoolPanel(root, {
          cwd,
          page,
          notice: {
            level: "info",
            content: `\`${typed}\` 已并入 /pool 面板：看清单、建任务、改说明、撤销推进、换池、归集、版本与任务集操作都在面板按钮里，不用再记命令。`,
          },
        }),
      );
      return true;
    }

    if (command.name === "delivery") {
      // 该配置是全局的（runtime-overrides.json），群聊里改会连带影响所有人，所以限私聊
      if (msg.chatType !== "p2p") {
        await transport.replyText(
          msg.messageId,
          "为避免群聊成员改到所有人的消息处理方式，/delivery 仅支持在与机器人的私聊中使用。",
        );
        return true;
      }
      await transport.replyCard(msg.messageId, buildDeliveryCard(loadConfig()?.messageDelivery));
      return true;
    }

    if (command.name === "restart") {
      // 重启会把当前连接掐断、所有会话的卡片收尾，群聊里手滑一次就影响全员
      if (msg.chatType !== "p2p") {
        await transport.replyText(
          msg.messageId,
          "为避免群聊成员重启服务影响所有人，/restart 仅支持在与机器人的私聊中使用。",
        );
        return true;
      }
      const restart = this.hooks.restart;
      if (!restart) {
        await transport.replyText(msg.messageId, "当前运行方式不支持在聊天里重启。请在 Pi 终端执行 `/feishu restart`。");
        return true;
      }
      const status = this.conversations.getStatus(key);
      if (status.hasActiveRun && command.force) {
        await this.conversations.stopConversation(key, async (reply) => {
          await transport.replyText(msg.messageId, reply);
        });
      }
      const result = await restart({
        trigger: { messageId: msg.messageId, chatId: msg.chatId },
        force: command.force,
        hasActiveRun: status.hasActiveRun && !command.force,
      });
      if (!result.ok) {
        await transport.replyText(msg.messageId, `❌ 无法重启：${result.error || "未知原因"}`);
      }
      return true;
    }

    if (command.name === "sched") {
      const schedule = this.hooks.schedule;
      if (!schedule) {
        await transport.replyText(msg.messageId, "定时任务未启用（当前运行方式没有挂载调度器）。");
        return true;
      }
      await schedule.handleCommand(msg, command.args);
      return true;
    }

    if (command.name === "approvals") {
      const approvals = this.hooks.approvals;
      if (!approvals) {
        await transport.replyText(msg.messageId, "审批闭环未启用（当前运行方式没有挂载审批服务）。");
        return true;
      }
      // 待办列表是个人数据：群聊里发会暴露给全群，只在私聊可用
      if (msg.chatType !== "p2p") {
        await transport.replyText(msg.messageId, "/approvals 仅支持在与机器人的私聊中使用（待办列表是个人数据）。");
        return true;
      }
      await transport.replyCard(msg.messageId, await approvals.pendingListCard(msg.senderOpenId));
      return true;
    }

    if (command.name === "setup") {
      const setup = this.hooks.setup;
      if (!setup) {
        await transport.replyText(msg.messageId, "配置体检未启用（当前运行方式没有挂载体检服务）。");
        return true;
      }
      // 体检报告含配置与权限细节，只在私聊可用（卡片按钮另有服务端私聊门，fail-closed）
      if (msg.chatType !== "p2p") {
        await transport.replyText(msg.messageId, "/setup 仅支持在与机器人的私聊中使用（体检报告含配置与权限细节）。");
        return true;
      }
      // 裸 /setup = 体检卡；/setup <子命令> = 引导向导（owner 门在向导服务里，fail-closed）
      const result = await setup.handleCommand(msg, command.wizard);
      if (typeof result === "string") await transport.replyText(msg.messageId, result);
      else await transport.replyCard(msg.messageId, result);
      return true;
    }

    if (command.name === "commands") {
      await transport.replyText(msg.messageId, `可用命令：\n${getCommandList()}`);
      return true;
    }

    if (command.name === "config") {
      await handleConfigCommand({ msg, transport, command });
      return true;
    }

    return false;
  }

}

// 兼容既有调用方（测试与部分卡片仍从本文件导入这两个函数）
export { buildPrompt } from "./message-prompt.ts";
export { provisionGroupsFor } from "./provision-groups.ts";
