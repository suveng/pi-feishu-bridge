/**
 * /setup 引导向导的纯逻辑层：阶段定义、状态形状、命令解析、控制台深链、
 * 创建审批定义的最小 payload（调研报告 §1.4 / §5 / §8）。
 *
 * 诚实口径（报告 §7 / §9，向导 UX 必须遵守）：
 * - 扫码 registerApp 建的应用被开放平台归为「机器人助手等其他渠道」：
 *   开权限 / 发版 / 设 token 都**没有 API 可代办**，必须人类在控制台点；
 *   向导绝不承诺「全自动」，人类步骤给精确深链 + 只读完成探针。
 * - Path A（agent 建定义）官方告诫：API 建的定义**无法停用、删除**，
 *   必须先出风险确认卡、用户显式确认后才 POST（见 setup-wizard-service）。
 * - settings.revert_option=1 ↔「允许撤销审批中的申请」是**推断映射**，
 *   GET 定义不返回 settings、无法只读探测；cancel 仍被拒时走控制台兜底（§2.3）。
 *
 * 本文件不碰网络 / 文件 / 会话，全部可单测。
 */

/** 向导阶段（报告 §8）：0 前置 → 1 开权限 → 2 发版 → 3 建定义 → 4 写配置 → 5 订阅+复检 → 6 可选加固 */
export type SetupWizardPhase = 0 | 1 | 2 | 3 | 4 | 5 | 6;

export const WIZARD_PHASE_TITLES: Record<SetupWizardPhase, string> = {
  0: "前置检查",
  1: "开通权限",
  2: "发布版本",
  3: "创建审批定义",
  4: "写入配置",
  5: "订阅事件 + 复检",
  6: "可选安全加固",
};

/** 各阶段执行者：human 步骤必须探针通过才前进；agent 步骤到达即自动执行 */
export const WIZARD_PHASE_ACTOR: Record<SetupWizardPhase, "agent" | "human"> = {
  0: "agent",
  1: "human",
  2: "human",
  3: "human",
  4: "agent",
  5: "agent",
  6: "human",
};

export type SetupWizardState = {
  version: 1;
  /** 向导发起人（owner）：启动向导的私聊用户。所有命令/按钮只认他（fail-closed） */
  ownerOpenId: string;
  /** 启动时的私聊会话（展示/审计用） */
  chatId: string;
  phase: SetupWizardPhase;
  completed: boolean;
  /** Path A 风险确认卡已出示、等待显式确认；confirm-create 只在 true 时受理 */
  createRequested: boolean;
  path?: "A" | "B";
  approvalCode?: string;
  /**
   * B5：Path A 创建 POST 网络超时/无业务码失败（结果未知）的落盘标记（发生时刻 ms）。
   * 服务端可能已创建定义（API 建的删不掉）而响应没回来：置位后阻断一切自动重试，
   * 直到 owner 去审批后台确认后 /setup code 交 code（收编），或重新走
   * /setup create → confirm-create 显式确认全新创建。拿到 code / 显式重建成功后清除。
   */
  createUncertainAt?: number;
  tokenSkipped?: boolean;
  createdAt: number;
  updatedAt: number;
};

/** 逐字段校验：文件可能被手改过，形状不对整份丢弃（宁可重新开始，不带坏状态跑写操作） */
export function normalizeWizardState(raw: unknown): SetupWizardState | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const s = raw as Partial<SetupWizardState>;
  const ownerOpenId = typeof s.ownerOpenId === "string" ? s.ownerOpenId.trim() : "";
  if (!ownerOpenId) return undefined;
  if (typeof s.chatId !== "string" || !s.chatId.trim()) return undefined;
  const phase = s.phase;
  if (typeof phase !== "number" || !Number.isInteger(phase) || phase < 0 || phase > 6) return undefined;
  const createdAt = typeof s.createdAt === "number" && Number.isFinite(s.createdAt) ? s.createdAt : Date.now();
  return {
    version: 1,
    ownerOpenId,
    chatId: s.chatId,
    phase: phase as SetupWizardPhase,
    completed: s.completed === true,
    createRequested: s.createRequested === true,
    path: s.path === "A" || s.path === "B" ? s.path : undefined,
    approvalCode: typeof s.approvalCode === "string" && s.approvalCode.trim() ? s.approvalCode.trim() : undefined,
    createUncertainAt:
      typeof s.createUncertainAt === "number" && Number.isFinite(s.createUncertainAt) && s.createUncertainAt > 0
        ? s.createUncertainAt
        : undefined,
    tokenSkipped: s.tokenSkipped === true ? true : undefined,
    createdAt,
    updatedAt: typeof s.updatedAt === "number" && Number.isFinite(s.updatedAt) ? s.updatedAt : createdAt,
  };
}

/* ---------------- 命令解析（支持命令配置：与卡片按钮完全等价） ---------------- */

export type SetupWizardCommand =
  | { kind: "wizard" }
  | { kind: "done" }
  | { kind: "code"; code: string }
  /** 请求 Path A：只出示风险确认卡，不建定义 */
  | { kind: "create" }
  /** Path A 显式确认：只在 createRequested=true 时受理 */
  | { kind: "confirm-create" }
  | { kind: "skip-token" }
  | { kind: "token"; verificationToken: string; encryptKey?: string }
  | { kind: "reset" }
  /** 未知子命令 / 缺参数：回用法说明，不静默吞掉 */
  | { kind: "usage" };

/** 解析 `/setup ` 之后的部分；裸 `/setup` 仍是体检（messages.ts 负责分流） */
export function parseSetupWizardCommand(rest: string): SetupWizardCommand {
  const parts = rest.trim().split(/\s+/).filter(Boolean);
  const head = (parts[0] ?? "").toLowerCase();
  switch (head) {
    case "wizard":
      return { kind: "wizard" };
    case "done":
      return { kind: "done" };
    case "create":
      return { kind: "create" };
    case "confirm-create":
      return { kind: "confirm-create" };
    case "skip-token":
      return { kind: "skip-token" };
    case "reset":
      return { kind: "reset" };
    case "code": {
      const code = (parts[1] ?? "").trim();
      return code ? { kind: "code", code } : { kind: "usage" };
    }
    case "token": {
      const verificationToken = (parts[1] ?? "").trim();
      if (!verificationToken) return { kind: "usage" };
      const encryptKey = (parts[2] ?? "").trim();
      return { kind: "token", verificationToken, ...(encryptKey ? { encryptKey } : {}) };
    }
    default:
      return { kind: "usage" };
  }
}

export const SETUP_WIZARD_USAGE = [
  "🧭 /setup 引导向导（仅私聊、仅向导发起人可操作，卡片按钮等价）：",
  "/setup — 只读体检（原有功能，不变）",
  "/setup wizard — 开始 / 恢复向导，显示当前步骤",
  "/setup done — 复检当前人类步骤，探针通过才前进",
  "/setup create — 请求 Path A（Agent 建定义），先出示风险确认",
  "/setup confirm-create — 显式确认后才真正创建（API 建的定义删不掉）",
  "/setup code <approval_code> — Path B：控制台建好后把 code 交给 Agent",
  "/setup token <verificationToken> [encryptKey] — 可选加固（写入后需重启 daemon）",
  "/setup skip-token — 跳过可选加固，完成向导",
  "/setup reset — 清空向导状态，重新开始",
].join("\n");

/* ---------------- 控制台深链（报告 §5，bundle 实测：权限页路由是 /auth 不是 /permission） ---------------- */

/** 权限管理页；带 scope 时预填搜索框（?q=&type=scope&token_type=tenant，报告 §6 实测） */
export function consoleAuthUrl(appId?: string, scope?: string): string {
  if (!appId) return "https://open.feishu.cn/app";
  const base = `https://open.feishu.cn/app/${appId}/auth`;
  return scope ? `${base}?q=${encodeURIComponent(scope)}&type=scope&token_type=tenant` : base;
}

/** 版本管理与发布页（无预填参数，发版必须人类点，报告 §6） */
export function consoleVersionUrl(appId?: string): string {
  return appId ? `https://open.feishu.cn/app/${appId}/version` : "https://open.feishu.cn/app";
}

/** 事件与回调 > 加密策略（?tab=safe 直达，报告 §6 实测） */
export function consoleEventSafeUrl(appId?: string): string {
  return appId ? `https://open.feishu.cn/app/${appId}/event?tab=safe` : "https://open.feishu.cn/app";
}

/** 审批管理后台（开发者模式列表，官方文档精确 URL）；编辑页 path 未验证，只给列表 + 文字引导 */
export const APPROVAL_ADMIN_LIST_URL = "https://www.feishu.cn/approval/admin/approvalList?devMode=on";

/* ---------------- B5：创建结果未知（ambiguous timeout）判定 ---------------- */

/**
 * POST /approval/v4/approvals 失败是否「结果未知」：拿不到业务码（网络超时/连接中断/
 * 响应形状异常）说明请求可能已被服务端处理而响应没回来——定义可能已创建（删不掉）。
 * 有业务码（code 为数字，如 99991672 缺权限）是服务端明确拒绝，未创建，可按原指引重试。
 * 官方没有 tenant token 的「按名查定义列表」API（审批概述方法列表只有 create + 按 code get；
 * search_launchable 仅 user_access_token），无法自动对账，只能 fail-closed 交给 owner 确认。
 */
export function isAmbiguousCreateFailure(info: { code?: number }): boolean {
  return typeof info.code !== "number";
}

/* ---------------- 权限探针口径（与 setup-doctor 的 anyOf 组一致） ---------------- */

export const WIZARD_APPROVAL_SCOPES = [
  "approval:approval",
  "approval:instance",
  "approval:task",
  "approval:definition",
  "approval:approval:readonly",
];
export const WIZARD_CHAT_SCOPES = ["im:chat", "im:chat:read", "im:chat:readonly"];

/** GET /application/v6/scopes 响应 → 已授予（grant_status===1）的 scope 集合 */
export function grantedScopesFrom(data: any): Set<string> {
  const scopes = Array.isArray(data?.scopes) ? data.scopes : [];
  return new Set(
    scopes
      .filter((s: any) => s?.grant_status === 1)
      .map((s: any) => String(s?.scope_name ?? ""))
      .filter(Boolean),
  );
}

/** 向导必需的两组权限是否缺失（组内任一已授予即算有） */
export function missingWizardScopes(granted: Set<string>): { approval: boolean; chat: boolean } {
  return {
    approval: !WIZARD_APPROVAL_SCOPES.some((s) => granted.has(s)),
    chat: !WIZARD_CHAT_SCOPES.some((s) => granted.has(s)),
  };
}

/* ---------------- Path A 最小创建 payload（报告 §1.4，官方文档核对） ---------------- */

/**
 * 创建「Pi 进化审批」定义的最小 payload：
 * - 一个 textarea 控件（learn-approval 按 id 现读现填，id 无需预测）；
 * - 审批人 = owner 本人（Personal + open_id，查询参数 user_id_type=open_id）；
 * - settings.revert_option=1（撤销前置，推断映射见文件头注）；
 * - config.can_update_*=true（owner 日后可在控制台改表单/流程/撤销，报告 §1.2 第 3 条）；
 * - i18n key 以 @i18n@ 开头且 ≥9 字符，真实文案在 i18n_resources。
 */
export function buildApprovalCreatePayload(ownerOpenId: string) {
  return {
    approval_name: "@i18n@approval_name",
    viewers: [{ viewer_type: "TENANT" }],
    form: {
      form_content: JSON.stringify([
        { id: "widget_body", type: "textarea", name: "@i18n@widget_body", required: true },
      ]),
    },
    node_list: [
      { id: "START" },
      {
        id: "node_owner",
        name: "@i18n@node_name",
        node_type: "OR",
        approver: [{ type: "Personal", user_id: ownerOpenId }],
      },
      { id: "END" },
    ],
    settings: {
      revert_option: 1,
      revert_interval: 0,
      reject_option: 0,
      quick_approval_option: 1,
    },
    config: {
      can_update_viewer: true,
      can_update_form: true,
      can_update_process: true,
      can_update_revert: true,
    },
    i18n_resources: [
      {
        locale: "zh-CN",
        is_default: true,
        texts: [
          { key: "@i18n@approval_name", value: "Pi 进化审批" },
          { key: "@i18n@widget_body", value: "进化候选点清单" },
          { key: "@i18n@node_name", value: "Owner 审批" },
        ],
      },
    ],
  };
}

/** Path A 风险确认卡必须出示的官方告诫（报告 §1.2 / §9，逐条明示） */
export const PATH_A_CAVEATS = [
  "⚠️ **官方告诫**：通过 API 创建的审批定义，**无法从审批管理后台或以 API 方式停用、删除**，请谨慎调用。",
  "⚠️ 官方不推荐企业自建应用用此 API 建定义，倾向在审批管理后台创建（Path B 可删可改）。",
  "✅ 已把 `can_update_*` 全部置 true：你日后仍可在控制台改表单 / 流程 / 撤销设置。",
  "ℹ️ 创建时会设 `revert_option=1`（允许撤销审批中的申请，推断映射）；若日后撤回仍被拒，去审批后台「更多设置」勾选兜底。",
].join("\n");