/**
 * /setup 引导向导的编排层：阶段状态机 + 只读探针 + agent 自动步骤 + 安全门。
 *
 * 阶段（调研报告 §8）：0 前置 → 1 开权限(人类) → 2 发版(人类) → 3 建定义(分支) →
 * 4 写 config(agent) → 5 订阅+复检(agent) → 6 可选加固(人类，默认跳过)。
 * 人类步骤必须探针通过才前进（probe-gated）；agent 步骤到达即自动执行；
 * 状态落盘（setup-wizard.pi.json），daemon 重启后 /setup wizard 原地恢复。
 *
 * 安全口径（PR #9/#11 的 fail-closed 门，改动必跑必红自检）：
 * - 命令：仅私聊 + 仅向导发起人（owner=启动向导的私聊用户）；身份缺失一律拒绝；
 * - 按钮：owner 精确匹配 + im/v1/chats/:chat_id 的 chat_mode 服务端复核，
 *   拿不到 / 接口失败 / 业务码非 0 → unknown → 拒绝，绝不触发探针后的写操作；
 * - Path A 创建是**两段显式动作**：/setup create（或按钮）只出示风险确认卡并置
 *   createRequested=true；/setup confirm-create 只在 createRequested=true 时受理，
 *   绝不因「到达阶段 3」就隐式创建（API 建的定义删不掉，官方告诫）。
 * - B5：创建 POST 网络超时/无业务码 = 结果未知（可能已创建）：落盘 createUncertainAt，
 *   阻断一切自动重试，出「结果未知」卡（审批后台深链）；owner 要么 /setup code 收编
 *   既有定义，要么重新走两段显式确认全新创建。绝不静默重 POST。
 *
 * 诚实口径：开权限/发版对扫码应用无 API，必须人类点；发版探针用只读审批接口
 * 区分「权限未生效(99991672/Access denied)」与「已过鉴权(实例不存在属预期)」，
 * 网络/未知错误一律不前进（fail-closed）。撤销开关无法只读探测（报告 §2.2）。
 */
import { debugLog } from "./debug.ts";
import { ApprovalApiError, classifyApprovalFailure, extractApprovalError, subscribeApproval } from "./approval-ops.ts";
import { TEXT_WIDGET_TYPES, pickFormWidget } from "./learn-approval.ts";
import { getRuntimeSource, readJson, writeJson } from "./config.ts";
import { runSetupDoctor, type SetupDoctorReport } from "./setup-doctor.ts";
import {
  buildSetupWizardCard,
  buildSetupWizardConfirmCard,
  buildSetupWizardUncertainCard,
  isSetupWizardActionValue,
  parseSetupWizardActionValue,
} from "./setup-wizard-cards.ts";
import {
  SETUP_WIZARD_USAGE,
  buildApprovalCreatePayload,
  grantedScopesFrom,
  isAmbiguousCreateFailure,
  missingWizardScopes,
  type SetupWizardCommand,
  type SetupWizardState,
} from "./setup-wizard.ts";
import type { SetupWizardStore } from "./setup-wizard-store.ts";
import type { FeishuCardAction, FeishuConfig, FeishuMessage } from "./types.ts";
import type { WsConnectionStatus } from "./ws-status.ts";

/** 只依赖 transport 的这几个能力，便于单测注入 fake（与 setup-service 口径一致） */
export type SetupWizardTransport = {
  requestApi(args: { url: string; method: string; params?: unknown; data?: unknown }): Promise<any>;
  getWsConnectionStatus?: () => WsConnectionStatus | undefined;
  isRunning?: () => boolean;
};

export type SetupWizardServiceDeps = {
  getTransport: () => SetupWizardTransport | undefined;
  getConfig: () => FeishuConfig | undefined;
  configPath: string;
  store: SetupWizardStore;
};

type Probe = { ok: boolean; detail: string };
type CommandContext = { senderOpenId: string; chatId: string };
type StepResult = { state: SetupWizardState; note?: string; doctor?: SetupDoctorReport };
/** 门结果：reason 非空 = 拒绝（fail-closed）；否则 state 可用（命令侧首启时可为空） */
type GateResult = { state?: SetupWizardState; reason?: string };

/**
 * 发版探针用的假实例号：GET 是只读接口，权限未生效时返回 99991672/Access denied，
 * 生效后返回「实例不存在」类业务错误——据此区分，比 online_version_id 更贴近
 * 「现在能不能调审批 API」（旧版本已发布但新权限未随新版生效的场景也能拦住）。
 */
const PUBLISH_PROBE_INSTANCE = "PI_SETUP_WIZARD_PROBE";
/** 这些业务码说明请求根本没到审批业务层（token/安装问题），不能当「权限已生效」 */
const NON_EFFECTIVE_CODES = new Set([212100, 99991661, 99991663, 99991664, 99991668, 99991679]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function errMsg(error: unknown): string {
  if (error instanceof ApprovalApiError) return error.message;
  return extractApprovalError(error).msg || String(error);
}

export class FeishuSetupWizardService {
  private readonly deps: SetupWizardServiceDeps;
  /** Path A 在途锁：同步检查+置位，串行化并发确认（双击竞态下绝不双 POST，M1） */
  private createInFlight = false;

  constructor(deps: SetupWizardServiceDeps) {
    this.deps = deps;
  }

  /* ---------------- 入口：命令 / 卡片按钮 ---------------- */

  /** 命令入口（message-handler 已拦群聊；这里再复核一次，纵深防御）。返回卡片或纯文本。 */
  async handleCommand(msg: FeishuMessage, cmd: SetupWizardCommand): Promise<object | string> {
    const gate = this.gateCommand(msg);
    if (gate.reason) return gate.reason;
    const ctx: CommandContext = { senderOpenId: msg.senderOpenId.trim(), chatId: msg.chatId };
    try {
      return await this.dispatch(ctx, gate.state, cmd);
    } catch (error) {
      debugLog("feishu.setup_wizard.command_failed", { kind: cmd.kind, error: errMsg(error) });
      return `❌ 向导执行出错：${errMsg(error)}`;
    }
  }

  /** 卡片按钮入口：owner 门 + 私聊门（fail-closed）都在服务端，不信任命令侧的门。 */
  async handleAction(action: FeishuCardAction): Promise<object | void> {
    const value = parseSetupWizardActionValue(action.value);
    if (!value) {
      // 前缀命中但子命令未知：fail-closed，不静默
      if (isSetupWizardActionValue(action.value)) return toast("error", "未知的向导动作，已拒绝执行。");
      return;
    }
    const gate = await this.gateAction(action);
    if (gate.reason) return toast("error", gate.reason);
    const ctx: CommandContext = { senderOpenId: action.operatorOpenId.trim(), chatId: String(action.chatId ?? "") };
    const cmd = ACTION_TO_COMMAND[value.action];
    try {
      const result = await this.dispatch(ctx, gate.state, cmd);
      return typeof result === "string" ? toast("info", result) : result;
    } catch (error) {
      debugLog("feishu.setup_wizard.action_failed", { action: value.action, error: errMsg(error) });
      return toast("error", `向导执行出错：${errMsg(error)}`);
    }
  }

  /* ---------------- 安全门（fail-closed，改动必跑必红自检） ---------------- */

  private gateCommand(msg: FeishuMessage): GateResult {
    if (msg.chatType !== "p2p") {
      return { reason: "/setup 向导仅支持在与机器人的私聊中使用（配置与权限细节不外泄）。" };
    }
    const sender = String(msg.senderOpenId ?? "").trim();
    if (!sender) return { reason: "无法确认发送者身份，已拒绝执行（fail-closed）。" };
    const state = this.deps.store.get();
    if (state && state.ownerOpenId !== sender) {
      return { reason: "该向导仅发起人（owner）可操作：你的身份与向导发起人不一致，已拒绝。" };
    }
    return { state };
  }

  private async gateAction(action: FeishuCardAction): Promise<GateResult> {
    const state = this.deps.store.get();
    if (!state) return { reason: "向导未开始：请先在私聊里发 /setup wizard。" };
    const operator = String(action.operatorOpenId ?? "").trim();
    if (!operator) return { reason: "无法确认点击者身份，已拒绝执行（fail-closed）。" };
    if (operator !== state.ownerOpenId) {
      return { reason: "该向导仅发起人（owner）可操作：卡片被他人点击已拒绝。" };
    }
    const kind = await this.chatKind(action.chatId);
    if (kind !== "p2p") {
      return {
        reason: kind === "group"
          ? "向导仅私聊可用：卡片被转发到群后点击会被拒绝，请在私聊里发 /setup wizard。"
          : "无法确认当前会话类型，已拒绝执行（仅支持私聊，fail-closed）。",
      };
    }
    return { state };
  }

  /** 按钮所在会话类型（im/v1/chats/:chat_id 的 chat_mode）；拿不到/失败/业务码非0 → unknown */
  private async chatKind(chatId?: string): Promise<"p2p" | "group" | "unknown"> {
    const id = String(chatId ?? "").trim();
    const transport = this.deps.getTransport();
    if (!id || !transport) return "unknown";
    try {
      const res = await transport.requestApi({ url: `/open-apis/im/v1/chats/${encodeURIComponent(id)}`, method: "GET" });
      if (typeof res?.code === "number" && res.code !== 0) return "unknown";
      return res?.data?.chat_mode === "p2p" ? "p2p" : "group";
    } catch (error) {
      debugLog("feishu.setup_wizard.chat_info_failed", { chatId: id, error: String(error) });
      return "unknown";
    }
  }

  /* ---------------- 命令分派（卡片按钮映射到同一套，命令配置完全等价） ---------------- */

  private async dispatch(ctx: CommandContext, state: SetupWizardState | undefined, cmd: SetupWizardCommand): Promise<object | string> {
    if (cmd.kind === "usage") return SETUP_WIZARD_USAGE;
    if (cmd.kind === "reset") {
      this.deps.store.clear();
      return "🧹 向导状态已清空。发送 /setup wizard 重新开始。";
    }
    if (cmd.kind === "wizard") {
      let current = state;
      if (!current) {
        const now = Date.now();
        current = this.deps.store.save({
          version: 1,
          ownerOpenId: ctx.senderOpenId,
          chatId: ctx.chatId,
          phase: 0,
          completed: false,
          createRequested: false,
          createdAt: now,
          updatedAt: now,
        });
        debugLog("feishu.setup_wizard.started", { owner: ctx.senderOpenId });
      }
      if (current.completed || current.phase === 6) return this.render(current);
      const res = await this.assess(current);
      return this.render(res.state, res);
    }
    if (!state) return "向导未开始：请先发 /setup wizard。";
    switch (cmd.kind) {
      case "done":
        return this.done(state);
      case "create":
        return this.requestCreate(state);
      case "confirm-create":
        return this.confirmCreate(state);
      case "code":
        return this.handoffCode(state, cmd.code);
      case "skip-token":
        return this.skipToken(state);
      case "token":
        return this.writeToken(state, cmd.verificationToken, cmd.encryptKey);
      default:
        return SETUP_WIZARD_USAGE;
    }
  }

  /* ---------------- 阶段推进 ---------------- */

  /** 开始/恢复：从头跑只读探针定位当前前沿；agent 步骤（4/5）到达即自动执行。 */
  private async assess(state: SetupWizardState): Promise<StepResult> {
    const cfg = this.deps.getConfig();
    const transport = this.deps.getTransport();
    if (!cfg?.appId || !cfg?.appSecret || !transport) {
      return { state: this.save({ ...state, phase: 0 }), note: "前置检查未通过：缺 appId/appSecret 配置，或桥接未连接。" };
    }
    const scopes = await this.probeScopes();
    if (!scopes.ok) return { state: this.save({ ...state, phase: 1 }), note: scopes.detail };
    const pub = await this.probePublish();
    if (!pub.ok) return { state: this.save({ ...state, phase: 2 }), note: pub.detail };
    const cfgCode = cfg.learnApproval?.approvalCode?.trim();
    const code = state.approvalCode || cfgCode;
    if (!code) return { state: this.save({ ...state, phase: 3 }) };
    const def = await this.probeDefinition(code);
    if (!def.ok) {
      return {
        state: this.save({ ...state, phase: 3, approvalCode: code }),
        note: `已有 approvalCode=${code}，但定义探针未通过：${def.detail}`,
      };
    }
    const next = this.save({ ...state, approvalCode: code, phase: cfgCode === code ? 5 : 4 });
    return this.runAgentSteps(next);
  }

  /** /setup done：复检当前人类步骤，探针通过才前进；agent 步骤卡住时重试。 */
  private async done(state: SetupWizardState): Promise<object> {
    if (state.completed) return this.render(state);
    switch (state.phase) {
      case 0: {
        const res = await this.assess(state);
        return this.render(res.state, res);
      }
      case 1: {
        const probe = await this.probeScopes();
        if (!probe.ok) return this.render(state, { note: probe.detail });
        const next = this.save({ ...state, phase: 2 });
        return this.render(next, { note: `${probe.detail}\n进入下一步：发布版本。` });
      }
      case 2: {
        const probe = await this.probePublish();
        if (!probe.ok) return this.render(state, { note: probe.detail });
        const next = this.save({ ...state, phase: 3 });
        return this.render(next, { note: `${probe.detail}\n进入下一步：创建审批定义。` });
      }
      case 3: {
        // 「我弄好了」只在已有 approvalCode（state 或 config）且定义探针通过时才前进（probe-gated）。
        // F3：优先用 state.approvalCode——Path A 创建成功但探针瞬时失败时 config 还没有 code，
        // 忽略它会把用户推回确认按钮（加剧 M1）；这里只复检既有 code，绝不重跑创建。
        const cfgCode = this.deps.getConfig()?.learnApproval?.approvalCode?.trim();
        const code = state.approvalCode?.trim() || cfgCode;
        if (!code) {
          if (state.createUncertainAt) {
            return this.render(state, {
              note: "上次创建请求超时，结果未知：请先去审批后台确认——已有定义就 /setup code <approval_code> 收编；确认没建再 /setup create → /setup confirm-create 显式重试。",
            });
          }
          return this.render(state, {
            note: "还缺 approvalCode：选 Path A（/setup create → 显式确认）或 Path B（控制台建好后 /setup code <approval_code>）。",
          });
        }
        const def = await this.probeDefinition(code);
        if (!def.ok) return this.render(state, { note: `定义探针未通过，不前进：${def.detail}` });
        const next = this.save({ ...state, approvalCode: code, createRequested: false, phase: cfgCode === code ? 5 : 4 });
        const res = await this.runAgentSteps(next);
        return this.render(res.state, res);
      }
      case 4:
      case 5: {
        const res = await this.runAgentSteps(state);
        return this.render(res.state, res);
      }
      case 6: {
        const cfg = this.deps.getConfig();
        if (cfg?.verificationToken || cfg?.encryptKey) {
          const next = this.save({ ...state, completed: true, tokenSkipped: false });
          return this.render(next, { note: "✅ 检测到 token/encryptKey 已配置。⚠️ 改动需 /restart 重启 daemon 才生效。" });
        }
        return this.render(state, { note: "未检测到 verificationToken/encryptKey。要配置请发 /setup token <verificationToken> [encryptKey]；不需要就 /setup skip-token（推荐）。" });
      }
      default:
        return this.render(state);
    }
  }

  /** Path A 第一段：只出示风险确认卡（createRequested=true），绝不创建。
   *  已创建过（path=A 且有 code）时不再出「确认创建」卡——只复检既有定义（M1 防重）。 */
  private async requestCreate(state: SetupWizardState): Promise<object | string> {
    if (state.phase !== 3) {
      return this.render(state, { note: "当前不在「创建审批定义」步骤：先发 /setup wizard 看进度，按步骤来。" });
    }
    if (state.path === "A" && state.approvalCode) {
      return this.reprobeCreated(state);
    }
    const next = this.save({ ...state, createRequested: true });
    return this.render(next);
  }

  /** Path A 第二段：显式确认后才 POST 创建（官方告诫：API 建的定义删不掉）。 */
  private async confirmCreate(state: SetupWizardState): Promise<object | string> {
    // B5 阻断门（fail-closed）：上次创建结果未知且未经重新显式确认 → 绝不 POST。
    // 以最新落盘状态为准（重启恢复后同样拦住）。
    const latest = this.deps.store.get() ?? state;
    if (latest.createUncertainAt && !latest.createRequested) {
      return this.render(latest, {
        note: "⚠️ 上次创建请求超时，结果未知（可能已创建，API 建的定义删不掉）：已阻断自动重试。请先去审批后台确认，再 /setup code 收编或重新显式确认创建。",
      });
    }
    if (state.phase !== 3 || !state.createRequested) {
      // fail-closed：没经过风险告知（createRequested=false）绝不创建
      return "⚠️ 未受理：请先发 /setup create（或点卡片「让 Agent 创建」）阅读风险告知——API 创建的审批定义无法停用、删除——再显式确认。";
    }
    // M1 防重门①（在途锁）：同步检查+置位，并发双击的第二次确认在任何 await 前就被拦住
    if (this.createInFlight) {
      return this.render(state, { note: "⏳ 创建正在进行中，请勿重复确认（API 建的定义删不掉）。稍候发 /setup wizard 查看进度。" });
    }
    // 并发下 gate 时读到的 state 可能已过期：以最新落盘状态为准
    const fresh = this.deps.store.get() ?? state;
    // M1 防重门②：Path A 已创建过（有 code）绝不重复 POST——改为复检既有定义
    if (fresh.path === "A" && fresh.approvalCode) {
      return this.reprobeCreated(fresh);
    }
    if (fresh.phase !== 3 || !fresh.createRequested) {
      return "⚠️ 未受理：请先发 /setup create（或点卡片「让 Agent 创建」）阅读风险告知——API 创建的审批定义无法停用、删除——再显式确认。";
    }
    const api = this.api();
    if (!api) return this.render(fresh, { note: "飞书连接未启动，无法创建。/feishu start 后重试。" });
    this.createInFlight = true;
    try {
      const data = await this.call("创建审批定义失败", {
        url: "/open-apis/approval/v4/approvals",
        method: "POST",
        params: { user_id_type: "open_id" },
        data: buildApprovalCreatePayload(fresh.ownerOpenId),
      });
      const code = String(data?.approval_code ?? "").trim();
      if (!code) {
        // B5：响应到了却没有 approval_code——同样无法确认是否已创建，按结果未知处理，不鼓励盲目重试
        const next = this.save({ ...fresh, createRequested: false, createUncertainAt: Date.now() });
        debugLog("feishu.setup_wizard.create_uncertain", { reason: "missing-approval-code" });
        return this.render(next, { note: "❌ 创建响应缺 approval_code：无法确认服务端是否已创建，按「结果未知」处理（已阻断自动重试）。" });
      }
      // M1 核心：POST 拿到 code 后**立即**落盘 createRequested=false + code + path=A（探针之前）——
      // 探针瞬时失败后再确认/双击也绝不会二次 POST 造出第二个删不掉的定义；
      // B5：拿到 code 即结果已知，清除不确定标记
      let next = this.save({ ...fresh, approvalCode: code, path: "A", createRequested: false, createUncertainAt: undefined });
      const def = await this.probeDefinition(code);
      if (!def.ok) {
        return this.render(next, { note: `定义已创建（code=${code}），但完成探针未通过：${def.detail}\n**不会重复创建**；稍后 /setup done 或 /setup code ${code} 复检即可。` });
      }
      next = this.save({ ...next, phase: 4 });
      const res = await this.runAgentSteps(next);
      return this.render(res.state, { ...res, note: `✅ 已通过 API 创建审批定义：\`${code}\`（删不掉，请知悉）。\n${res.note ?? ""}` });
    } catch (error) {
      const info = error instanceof ApprovalApiError ? { code: error.code, msg: error.message } : extractApprovalError(error);
      // B5：无业务码（网络超时/连接中断等）= 结果未知：服务端可能已创建而响应没回来。
      // 落盘不确定标记 + 复位确认标记，阻断自动重试，交给 owner 去审批后台对账。
      if (isAmbiguousCreateFailure(info)) {
        const next = this.save({ ...fresh, createRequested: false, createUncertainAt: Date.now() });
        debugLog("feishu.setup_wizard.create_uncertain", { reason: "ambiguous-failure", error: info.msg });
        return this.render(next, { note: `🚨 创建请求网络异常（${info.msg}）：结果未知，服务端可能已创建定义。已阻断自动重试，请先去审批后台确认。` });
      }
      const kind = classifyApprovalFailure(info);
      const note = kind.kind === "scope"
        ? `❌ 创建被拒（缺权限/未生效）：${info.msg}\n请确认 approval:approval 已开通**且已发布新版本**（/setup wizard 重新定位步骤）。`
        : `❌ 创建失败：${info.msg}`;
      debugLog("feishu.setup_wizard.create_failed", { error: info.msg });
      return this.render(fresh, { note });
    } finally {
      this.createInFlight = false;
    }
  }

  /** M1：Path A 已创建过定义时的唯一后续动作——只复检既有 code，绝不重复 POST。 */
  private async reprobeCreated(state: SetupWizardState): Promise<object | string> {
    const code = state.approvalCode as string;
    const def = await this.probeDefinition(code);
    if (!def.ok) {
      const next = this.save({ ...state, createRequested: false });
      return this.render(next, {
        note: `已通过 API 创建过定义（code=${code}），**不会重复创建**（API 建的定义删不掉）。复检未通过：${def.detail}\n稍后 /setup done 重试。`,
      });
    }
    const next = this.save({ ...state, createRequested: false, phase: 4 });
    const res = await this.runAgentSteps(next);
    return this.render(res.state, { ...res, note: `定义 \`${code}\` 此前已创建，本次仅复检通过，**未重复创建**。\n${res.note ?? ""}` });
  }

  /** Path B：控制台建好后交 code；定义探针（textarea 控件）通过才写配置。 */
  private async handoffCode(state: SetupWizardState, code: string): Promise<object | string> {
    if (state.phase !== 3 && state.phase !== 4) {
      return this.render(state, { note: "当前不在「创建审批定义/写配置」步骤：先发 /setup wizard 看进度。" });
    }
    const def = await this.probeDefinition(code);
    if (!def.ok) {
      const next = this.save({ ...state, phase: 3 });
      return this.render(next, {
        note: `❌ 定义探针未通过，未写配置：${def.detail}\n请确认：表单里有**多行文本**控件、审批人是你自己、应用已发布且 approval 权限已生效。`,
      });
    }
    const next = this.save({ ...state, approvalCode: code, path: "B", createRequested: false, createUncertainAt: undefined, phase: 4 });
    const res = await this.runAgentSteps(next);
    return this.render(res.state, { ...res, note: `✅ 定义探针通过（\`${code}\`）。\n${res.note ?? ""}` });
  }

  private skipToken(state: SetupWizardState): object {
    if (state.completed) return this.render(state);
    if (state.phase !== 6) return this.render(state, { note: "还没到可选加固步骤：先发 /setup wizard 按步骤来。" });
    const next = this.save({ ...state, completed: true, tokenSkipped: true });
    return this.render(next, { note: "✅ 已跳过可选加固（核心流程走 WS，不需要 token/encryptKey）。" });
  }

  private writeToken(state: SetupWizardState, verificationToken: string, encryptKey?: string): object {
    if (state.phase !== 6 && !state.completed) {
      return this.render(state, { note: "还没到可选加固步骤：先发 /setup wizard 按步骤来。" });
    }
    const patch: Record<string, unknown> = { verificationToken };
    if (encryptKey) patch.encryptKey = encryptKey;
    const merged = this.mergeConfig(patch);
    if (!merged.ok) return this.render(state, { note: `❌ 写入失败：${merged.detail}` });
    const next = this.save({ ...state, completed: true, tokenSkipped: false });
    return this.render(next, { note: "✅ 已写入 verificationToken/encryptKey。⚠️ **需要 /restart 重启 daemon 才生效**（webhook 用启动时快照）。" });
  }

  /* ---------------- agent 自动步骤（4 写配置 → 5 订阅+复检） ---------------- */

  private async runAgentSteps(state: SetupWizardState): Promise<StepResult> {
    let note: string | undefined;
    let doctor: SetupDoctorReport | undefined;
    if (state.phase === 4) {
      const code = state.approvalCode;
      if (!code) {
        return { state: this.save({ ...state, phase: 3 }), note: "缺 approvalCode：请回到第 3 步选 Path A/B。" };
      }
      const merged = this.mergeConfig({ learnApproval: { approvalCode: code } });
      if (!merged.ok) return { state, note: `❌ 写配置失败：${merged.detail}` };
      const readBack = this.deps.getConfig()?.learnApproval?.approvalCode?.trim();
      if (readBack !== code) {
        return { state, note: `❌ 配置写入后回读不一致（读到 ${readBack ?? "空"}）：请检查 ${this.deps.configPath}。` };
      }
      state = this.save({ ...state, phase: 5 });
      note = "✅ approvalCode 已合并写入 config（保留其余键，**无需重启**，下一次 /learn 即生效）。";
      debugLog("feishu.setup_wizard.config_written", { code });
    }
    if (state.phase === 5) {
      const api = this.api();
      const code = state.approvalCode ?? this.deps.getConfig()?.learnApproval?.approvalCode?.trim();
      if (!api || !code) return { state, note: "飞书连接未启动或缺 approvalCode，无法订阅/复检。" };
      try {
        // 幂等：同一应用重复订阅无副作用（报告 §8 阶段 5）
        await subscribeApproval(api, code);
        debugLog("feishu.setup_wizard.subscribed", { code });
      } catch (error) {
        doctor = await this.runDoctor();
        return { state, note: `${note ? `${note}\n` : ""}❌ 订阅审批事件失败：${errMsg(error)}（缺权限时开通并发布版本后重试）。`, doctor };
      }
      doctor = await this.runDoctor();
      if (doctor.failCount > 0) {
        return { state, note: `${note ? `${note}\n` : ""}复检仍有待修项，留在本步骤（点「重试」或 /setup done）。`, doctor };
      }
      state = this.save({ ...state, phase: 6 });
      return { state, note: `${note ? `${note}\n` : ""}✅ 已订阅审批事件，复检全绿。最后一步是可选加固（默认建议跳过）。`, doctor };
    }
    return { state, note, doctor };
  }

  /* ---------------- 只读探针 ---------------- */

  private async probeScopes(): Promise<Probe> {
    try {
      const data = await this.call("查询权限授予状态失败", { url: "/open-apis/application/v6/scopes", method: "GET" });
      const missing = missingWizardScopes(grantedScopesFrom(data));
      if (!missing.approval && !missing.chat) {
        return { ok: true, detail: "✅ approval 与 im:chat 权限均已授予。" };
      }
      const names = [missing.approval ? "approval:approval" : undefined, missing.chat ? "im:chat" : undefined].filter(Boolean);
      return { ok: false, detail: `还缺权限：${names.join("、")}。点卡片链接去开通（已预填搜索），完成后点「我弄好了」。` };
    } catch (error) {
      return { ok: false, detail: `权限授予状态查询失败，暂不前进：${errMsg(error)}` };
    }
  }

  /**
   * 发版探针（只读）：调一个需要 approval 权限的 GET 接口——
   * - 缺权限/未生效（99991672 / Access denied）→ 未发版或新版本未生效，不前进；
   * - 其他业务错误（实例不存在属预期）→ 已过鉴权，权限生效，前进；
   * - token/安装类错误码、网络错误、未知形状 → 一律不前进（fail-closed）。
   */
  private async probePublish(): Promise<Probe> {
    const api = this.api();
    if (!api) return { ok: false, detail: "飞书连接未启动，无法确认发版状态。" };
    try {
      await this.call("向导探针请求失败", {
        url: `/open-apis/approval/v4/instances/${PUBLISH_PROBE_INSTANCE}`,
        method: "GET",
        params: { user_id_type: "open_id" },
      });
      return { ok: true, detail: "✅ 审批只读接口可达，权限已生效。" };
    } catch (error) {
      const info = error instanceof ApprovalApiError ? { code: error.code, msg: error.message } : extractApprovalError(error);
      const kind = classifyApprovalFailure(info);
      if (kind.kind === "scope") {
        return { ok: false, detail: `权限尚未生效：请在版本页**创建版本并提交发布**（刚开的权限要随新版本生效）。原始错误：${info.msg}` };
      }
      if (typeof info.code === "number" && info.code !== 0 && !NON_EFFECTIVE_CODES.has(info.code) && !/token|install|安装/i.test(info.msg)) {
        return { ok: true, detail: `✅ 权限鉴权已通过（探针实例不存在属预期：${info.msg}）。` };
      }
      return { ok: false, detail: `无法确认发版状态，暂不前进：${info.msg}` };
    }
  }

  private async probeDefinition(code: string): Promise<Probe> {
    try {
      const data = await this.call("查询审批定义失败", {
        url: `/open-apis/approval/v4/approvals/${encodeURIComponent(code)}`,
        method: "GET",
      });
      // F2：非 ACTIVE（INACTIVE/DELETED 等）的定义不可用；无 status 字段时不拦（容错旧响应）
      const status = String(data?.status ?? "").trim().toUpperCase();
      if (status && status !== "ACTIVE") {
        return { ok: false, detail: `定义状态为 ${status}（非 ACTIVE，未启用或已删除）：请在审批后台启用该定义后重试。` };
      }
      const widget = pickFormWidget(data);
      // F2：pickFormWidget 无文本控件时会回退第一个任意控件；这里按 learn-approval 的
      // TEXT_WIDGET_TYPES 严格校验，只认 textarea/input（与探针宣称一致）
      if (!widget || !TEXT_WIDGET_TYPES.includes(widget.type.toLowerCase())) {
        return { ok: false, detail: "定义可达，但表单里没有文本控件（需要「多行文本 textarea」或「单行文本 input」控件）。" };
      }
      return { ok: true, detail: `定义可达，正文控件 ${widget.id}（${widget.type}）。` };
    } catch (error) {
      return { ok: false, detail: errMsg(error) };
    }
  }

  /** 阶段 5 的完整复检：与 /setup 体检同一套探针 */
  private async runDoctor(): Promise<SetupDoctorReport> {
    const transport = this.deps.getTransport();
    return runSetupDoctor({
      api: transport ? { request: (args) => transport.requestApi(args) } : undefined,
      config: this.deps.getConfig(),
      configPath: this.deps.configPath,
      wsStatus: transport?.getWsConnectionStatus?.(),
      wsRunning: transport?.isRunning?.(),
    });
  }

  /* ---------------- 配置合并写入（保留其余键，chmod 600 走 writeJson） ---------------- */

  private mergeConfig(patch: Record<string, unknown>): { ok: boolean; detail: string } {
    const prefix = getRuntimeSource().envPrefix;
    if (process.env[`${prefix}_APP_ID`]?.trim() && process.env[`${prefix}_APP_SECRET`]?.trim()) {
      // env 分支的 loadBaseConfig 根本不读 config 文件：写了也不生效，绝不假装成功
      return {
        ok: false,
        detail: `当前是 env 配置模式（${prefix}_APP_ID/${prefix}_APP_SECRET），写 ${this.deps.configPath} 不会生效。请改用 config.pi.json，或设置 ${prefix}_LEARN_APPROVAL_CODE 后重启 daemon。`,
      };
    }
    try {
      const raw = readJson<Record<string, unknown>>(this.deps.configPath, {});
      const merged: Record<string, unknown> = { ...raw };
      for (const [key, value] of Object.entries(patch)) {
        const prev = merged[key];
        merged[key] = isPlainObject(prev) && isPlainObject(value) ? { ...prev, ...value } : value;
      }
      writeJson(this.deps.configPath, merged);
      return { ok: true, detail: `已写入 ${this.deps.configPath}` };
    } catch (error) {
      return { ok: false, detail: errMsg(error) };
    }
  }

  /* ---------------- 工具 ---------------- */

  private api(): { request(args: { url: string; method: string; params?: unknown; data?: unknown }): Promise<any> } | undefined {
    const transport = this.deps.getTransport();
    return transport ? { request: (args) => transport.requestApi(args) } : undefined;
  }

  private async call(label: string, args: { url: string; method: string; params?: unknown; data?: unknown }): Promise<any> {
    const api = this.api();
    if (!api) throw new ApprovalApiError(`${label}：飞书连接未启动`);
    try {
      const res = await api.request(args);
      const code = typeof res?.code === "number" ? res.code : 0;
      if (code !== 0) throw new ApprovalApiError(`${label}：${String(res?.msg ?? "未知错误")}`, code);
      return res?.data ?? {};
    } catch (error) {
      if (error instanceof ApprovalApiError) throw error;
      const info = extractApprovalError(error);
      throw new ApprovalApiError(`${label}：${info.msg}`, info.code);
    }
  }

  private save(state: SetupWizardState): SetupWizardState {
    return this.deps.store.save(state);
  }

  private render(state: SetupWizardState, opts?: { note?: string; doctor?: SetupDoctorReport }): object {
    const ctx = { appId: this.deps.getConfig()?.appId, configPath: this.deps.configPath };
    // B5：结果未知态优先渲染「结果未知」卡（重启恢复/任何入口都看得到提醒）；
    // 重新 /setup create 显式确认后（createRequested=true）才回到风险确认卡（带额外告诫）。
    if (!state.completed && state.phase === 3 && state.createUncertainAt && !state.approvalCode) {
      return state.createRequested
        ? buildSetupWizardConfirmCard(state, ctx, opts)
        : buildSetupWizardUncertainCard(state, ctx, opts);
    }
    if (!state.completed && state.phase === 3 && state.createRequested) {
      return buildSetupWizardConfirmCard(state, ctx, opts);
    }
    return buildSetupWizardCard(state, ctx, opts);
  }
}

const ACTION_TO_COMMAND: Record<string, SetupWizardCommand> = {
  pi_feishu_setup_wizard_done: { kind: "done" },
  pi_feishu_setup_wizard_create: { kind: "create" },
  pi_feishu_setup_wizard_confirm_create: { kind: "confirm-create" },
  pi_feishu_setup_wizard_skip_token: { kind: "skip-token" },
  pi_feishu_setup_wizard_reset: { kind: "reset" },
};

function toast(type: "error" | "success" | "info", content: string): object {
  return { toast: { type, content } };
}