/**
 * 审批闭环的飞书卡片：审批卡（同意/拒绝/催办/撤回）、配置引导卡、缺权限授权卡、待办列表卡。
 *
 * 卡片里所有按钮的 value.action 都以 `pi_feishu_appr_` 开头，
 * 由 card-actions.ts 统一分派到 FeishuApprovalService。
 *
 * 注意：按钮对所有人可见，**安全不靠隐藏按钮**——服务端在 handleAction 里
 * 用实例详情校验点击者是不是当前审批人/发起人（approval-ops.ts，fail-closed）。
 */
import { sharedCardConfig } from "./cards.ts";
import type { LearnApprovalStatus } from "./learn-approval.ts";

export type ApprovalActionValue =
  | { action: "pi_feishu_appr_pass"; code: string }
  | { action: "pi_feishu_appr_reject"; code: string }
  | { action: "pi_feishu_appr_cancel"; code: string }
  | { action: "pi_feishu_appr_remind"; code: string }
  | { action: "pi_feishu_appr_refresh"; code: string }
  | { action: "pi_feishu_appr_subscribe"; code: string }
  | { action: "pi_feishu_appr_list" };

const ACTION_PREFIX = "pi_feishu_appr_";
const CODE_ACTIONS = new Set([
  "pi_feishu_appr_pass",
  "pi_feishu_appr_reject",
  "pi_feishu_appr_cancel",
  "pi_feishu_appr_remind",
  "pi_feishu_appr_refresh",
  "pi_feishu_appr_subscribe",
]);

export function isApprovalActionValue(value: unknown): boolean {
  return Boolean(
    value && typeof value === "object"
    && typeof (value as { action?: unknown }).action === "string"
    && ((value as { action: string }).action).startsWith(ACTION_PREFIX),
  );
}

export function parseApprovalActionValue(value: unknown): ApprovalActionValue | undefined {
  if (!isApprovalActionValue(value)) return undefined;
  const v = value as Record<string, unknown>;
  const action = String(v.action);
  if (action === "pi_feishu_appr_list") return { action };
  if (!CODE_ACTIONS.has(action)) return undefined;
  const code = typeof v.code === "string" ? v.code.trim() : "";
  if (!code) return undefined;
  return { action, code } as ApprovalActionValue;
}

function button(label: string, value: ApprovalActionValue, type: "primary" | "default" | "danger" = "default") {
  return { tag: "button", text: { tag: "plain_text", content: label }, type, value };
}

function linkButton(label: string, url: string, type: "primary" | "default" = "primary") {
  return { tag: "button", text: { tag: "plain_text", content: label }, type, url };
}

const STATUS_LABEL: Record<LearnApprovalStatus, string> = {
  PENDING: "⏳ 审批中",
  APPROVED: "✅ 已通过",
  REJECTED: "❌ 已拒绝",
  CANCELED: "🗑 已撤回",
  TIMEOUT: "⌛ 等待超时（单子可能仍在审批中）",
};

const STATUS_TEMPLATE: Record<LearnApprovalStatus, string> = {
  PENDING: "wathet",
  APPROVED: "green",
  REJECTED: "red",
  CANCELED: "grey",
  TIMEOUT: "orange",
};

export type ApprovalCardOptions = {
  code: string;
  status: LearnApprovalStatus;
  /** 发起人展示名（拿不到就显示 open_id） */
  applicantLabel?: string;
  /** 候选点正文预览（截断展示） */
  bodyPreview?: string;
  /** 操作结果/错误提示 */
  note?: string;
};

/** 审批卡：PENDING 时给全套按钮；终态只留刷新。正文预览最多 300 字。 */
export function buildApprovalCard(opts: ApprovalCardOptions) {
  const elements: any[] = [];
  if (opts.note) elements.push({ tag: "markdown", content: opts.note });
  const lines = [
    `**实例**：\`${opts.code}\``,
    opts.applicantLabel ? `**发起人**：${opts.applicantLabel}` : undefined,
    `**状态**：${STATUS_LABEL[opts.status] ?? STATUS_LABEL.PENDING}`,
  ].filter(Boolean);
  elements.push({ tag: "markdown", content: lines.join("\n") });
  if (opts.bodyPreview) {
    const preview = opts.bodyPreview.length > 300 ? `${opts.bodyPreview.slice(0, 300)}…` : opts.bodyPreview;
    elements.push({ tag: "markdown", content: preview });
  }
  if (opts.status === "PENDING") {
    elements.push({
      tag: "action",
      actions: [
        button("同意", { action: "pi_feishu_appr_pass", code: opts.code }, "primary"),
        button("拒绝", { action: "pi_feishu_appr_reject", code: opts.code }, "danger"),
        button("催办", { action: "pi_feishu_appr_remind", code: opts.code }),
        button("撤回", { action: "pi_feishu_appr_cancel", code: opts.code }),
        button("刷新状态", { action: "pi_feishu_appr_refresh", code: opts.code }),
      ],
    });
    elements.push({
      tag: "markdown",
      content: "「同意 / 拒绝」仅该审批单的**当前审批人**可点；「催办 / 撤回」仅**发起人**可点。",
    });
  } else {
    elements.push({
      tag: "action",
      actions: [button("刷新状态", { action: "pi_feishu_appr_refresh", code: opts.code })],
    });
  }
  return {
    config: sharedCardConfig(),
    header: {
      template: STATUS_TEMPLATE[opts.status] ?? "wathet",
      title: { tag: "plain_text", content: "🧬 Pi 进化审批" },
    },
    elements,
  };
}

export type ApprovalSetupCardOptions = {
  /** 为什么需要配置（未配置 approvalCode / 定义查不到 / 缺控件…） */
  reason: string;
  /** config.pi.json 的绝对路径（由调用方传入，卡片层不读配置） */
  configPath: string;
};

/**
 * 配置引导卡：approvalCode 未配置或审批定义不可达时发给 owner，
 * 代替「只抛一段_plain text_」。重新发起 /learn 应用 即为重试。
 */
export function buildApprovalSetupCard(opts: ApprovalSetupCardOptions) {
  return {
    config: sharedCardConfig(),
    header: { template: "orange", title: { tag: "plain_text", content: "🛠 进化审批需要先配置" } },
    elements: [
      { tag: "markdown", content: `**原因**：${opts.reason}` },
      {
        tag: "markdown",
        content: [
          "**配置步骤**：",
          "1. 打开飞书审批管理后台，创建一个审批（如「Pi 进化审批」），表单里放一个**多行文本**控件，审批人设为你自己；",
          `2. 把该审批的 approval_code 写进 \`${opts.configPath}\` 的 \`learnApproval.approvalCode\`；`,
          "3. 确认应用已开通权限：`approval:approval`（或 `approval:task` + `approval:instance` + `approval:definition`）；",
          "4. 重新发起 `/learn 应用` 即可重试。",
        ].join("\n"),
      },
      { tag: "action", actions: [linkButton("打开审批管理后台", "https://feishu.cn/approval/admin")] },
    ],
  };
}

export type ApprovalScopeCardOptions = {
  /** 从错误信息里抠出的权限名；可能为空（只展示原始错误） */
  scopes: string[];
  /** 原始错误信息（截断） */
  reason: string;
  appId?: string;
  /** 授权后点「重试」要重放的原按钮 value */
  retry?: ApprovalActionValue;
};

/** 缺权限授权卡：点名缺的 scope + 去授权链接 + 重试按钮（授权后原地重试）。 */
export function buildApprovalScopeCard(opts: ApprovalScopeCardOptions) {
  const reason = opts.reason.length > 300 ? `${opts.reason.slice(0, 300)}…` : opts.reason;
  const scopeText = opts.scopes.length
    ? opts.scopes.map((s) => `\`${s}\``).join("、")
    : "审批相关权限（见下方原始错误）";
  // 当前控制台权限页路由是 /auth（bundle 实测，旧 /permission 已废弃，调研报告 §5.3）
  const consoleUrl = opts.appId
    ? `https://open.feishu.cn/app/${opts.appId}/auth`
    : "https://open.feishu.cn/app";
  const actions: any[] = [linkButton("去授权", consoleUrl)];
  if (opts.retry) actions.push(button("已授权，重试", opts.retry));
  return {
    config: sharedCardConfig(),
    header: { template: "orange", title: { tag: "plain_text", content: "🔑 缺少 API 权限，请授权" } },
    elements: [
      { tag: "markdown", content: `**需要开通**：${scopeText}` },
      { tag: "markdown", content: `**原始错误**：${reason}` },
      {
        tag: "markdown",
        content: "点「去授权」在开发者后台开通上述权限并**发布应用版本**使其生效，然后点「已授权，重试」。",
      },
      { tag: "action", actions },
    ],
  };
}

export type ApprovalListCardOptions = {
  tasks: Array<{ instanceCode: string; title: string; definitionName?: string; initiatorNames?: string[] }>;
  note?: string;
};

/** 待办审批列表卡（tasks/query topic=1）：每行带同意/拒绝按钮，安全校验与审批卡一致。 */
export function buildApprovalListCard(opts: ApprovalListCardOptions) {
  const elements: any[] = [];
  if (opts.note) elements.push({ tag: "markdown", content: opts.note });
  if (!opts.tasks.length) {
    elements.push({ tag: "markdown", content: "当前没有待你审批的单子。" });
  }
  opts.tasks.slice(0, 10).forEach((t, i) => {
    elements.push({ tag: "hr" });
    elements.push({
      tag: "markdown",
      content: [
        `**${i + 1}. ${t.title}**`,
        `实例：\`${t.instanceCode}\`${t.definitionName ? `｜${t.definitionName}` : ""}`,
        t.initiatorNames?.length ? `发起人：${t.initiatorNames.join("、")}` : undefined,
      ].filter(Boolean).join("\n"),
    });
    elements.push({
      tag: "action",
      actions: [
        button("同意", { action: "pi_feishu_appr_pass", code: t.instanceCode }, "primary"),
        button("拒绝", { action: "pi_feishu_appr_reject", code: t.instanceCode }, "danger"),
      ],
    });
  });
  elements.push({ tag: "hr" });
  elements.push({ tag: "action", actions: [button("刷新列表", { action: "pi_feishu_appr_list" })] });
  return {
    config: sharedCardConfig(),
    header: { template: "wathet", title: { tag: "plain_text", content: `📋 待办审批（${opts.tasks.length}）` } },
    elements,
  };
}