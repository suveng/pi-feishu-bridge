/**
 * /setup 引导向导的卡片：每个人类步骤一张卡（精确深链 + 要 toggle 什么 + 「我弄好了」按钮），
 * Path A 风险确认单独一张卡（官方告诫逐条明示，确认按钮是 danger 色）。
 *
 * 按钮 value.action 以 `pi_feishu_setup_wizard_` 开头 —— 它是 `pi_feishu_setup_` 的子集，
 * card-actions.ts 既有的 isSetupActionValue 前缀分派直接命中，交给 FeishuSetupService
 * 再转 FeishuSetupWizardService，不需要动 card-actions.ts（该文件已到 500 行硬上限）。
 *
 * **安全不靠隐藏按钮**：所有按钮在服务端过 owner 门 + 私聊门（fail-closed，PR #9/#11 口径），
 * 卡片被转发到群、或被非发起人点击，一律拒绝，绝不触发配置写入 / 定义创建。
 * 卡片不放输入框（code / token 走命令），避开飞书表单 name/max_length 的服务端校验坑。
 */
import { sharedCardConfig } from "./cards.ts";
import type { SetupDoctorReport } from "./setup-doctor.ts";
import {
  APPROVAL_ADMIN_LIST_URL,
  PATH_A_CAVEATS,
  WIZARD_PHASE_TITLES,
  consoleAuthUrl,
  consoleEventSafeUrl,
  consoleVersionUrl,
  type SetupWizardState,
} from "./setup-wizard.ts";

export type SetupWizardActionValue =
  | { action: "pi_feishu_setup_wizard_done" }
  | { action: "pi_feishu_setup_wizard_create" }
  | { action: "pi_feishu_setup_wizard_confirm_create" }
  | { action: "pi_feishu_setup_wizard_skip_token" }
  | { action: "pi_feishu_setup_wizard_reset" };

const ACTION_PREFIX = "pi_feishu_setup_wizard_";
const KNOWN_ACTIONS = new Set([
  "pi_feishu_setup_wizard_done",
  "pi_feishu_setup_wizard_create",
  "pi_feishu_setup_wizard_confirm_create",
  "pi_feishu_setup_wizard_skip_token",
  "pi_feishu_setup_wizard_reset",
]);

export function isSetupWizardActionValue(value: unknown): boolean {
  return Boolean(
    value && typeof value === "object"
    && typeof (value as { action?: unknown }).action === "string"
    && ((value as { action: string }).action).startsWith(ACTION_PREFIX),
  );
}

export function parseSetupWizardActionValue(value: unknown): SetupWizardActionValue | undefined {
  if (!isSetupWizardActionValue(value)) return undefined;
  const action = String((value as { action: string }).action);
  if (!KNOWN_ACTIONS.has(action)) return undefined;
  return { action } as SetupWizardActionValue;
}

function button(label: string, value: SetupWizardActionValue, type: "primary" | "default" | "danger" = "default") {
  return { tag: "button", text: { tag: "plain_text", content: label }, type, value };
}

function linkButton(label: string, url: string) {
  return { tag: "button", text: { tag: "plain_text", content: label }, type: "primary", url };
}

const GATE_FOOTER = "向导命令与按钮仅**向导发起人**在**私聊**可用；卡片转发到群或被他人点击会被拒绝。";

function shell(title: string, template: string, elements: any[]) {
  return {
    config: sharedCardConfig(),
    header: { template, title: { tag: "plain_text", content: title } },
    elements,
  };
}

function md(content: string) {
  return { tag: "markdown", content };
}

function actions(...buttons: any[]) {
  return { tag: "action", actions: buttons };
}

export type SetupWizardCardContext = {
  appId?: string;
  configPath: string;
};

export type SetupWizardCardOptions = {
  /** 探针结果 / 错误回执 */
  note?: string;
  /** 阶段 5 的完整体检报告（摘要渲染） */
  doctor?: SetupDoctorReport;
};

function doctorSummary(report: SetupDoctorReport): string {
  const fails = report.checks.filter((c) => c.status === "fail").map((c) => c.title);
  const warns = report.checks.filter((c) => c.status === "warn").map((c) => c.title);
  const lines = [`**复检**：✅ ${report.okCount} 通过｜⚠️ ${report.warnCount} 提醒｜❌ ${report.failCount} 待修`];
  if (fails.length) lines.push(`待修：${fails.join("、")}`);
  if (warns.length) lines.push(`提醒：${warns.join("、")}`);
  return lines.join("\n");
}

/** 当前步骤卡：人类步骤给深链 + 「我弄好了」；agent 步骤卡住时给重试入口。 */
export function buildSetupWizardCard(state: SetupWizardState, ctx: SetupWizardCardContext, opts?: SetupWizardCardOptions): object {
  if (state.completed) return buildCompletedCard(state, ctx, opts);
  const title = `🧭 配置向导 · ${WIZARD_PHASE_TITLES[state.phase]}（${state.phase}/6）`;
  const elements: any[] = [];
  if (opts?.note) elements.push(md(opts.note));

  switch (state.phase) {
    case 0:
      elements.push(md([
        "**前置检查未通过**：需要有效的 appId / appSecret 配置且桥接已连接。",
        `在 Pi 终端运行 \`/feishu setup\`（推荐扫码自动创建），或手动写进 \`${ctx.configPath}\`；然后 \`/feishu start\`。`,
      ].join("\n")));
      elements.push(actions(button("我弄好了", { action: "pi_feishu_setup_wizard_done" }, "primary")));
      break;
    case 1:
      elements.push(md([
        "**这一步必须你手动点**（扫码创建的应用没有开权限的 API，向导不承诺全自动）：",
        "1. 打开下方链接（已预填搜索），找到 `approval:approval` 点「开通」——覆盖建定义/建单/查询/同意/拒绝/撤回/订阅；",
        "2. 同页再搜 `im:chat` 并开通——卡片按钮的私聊门要查会话类型，缺它按钮会 fail-closed 拒绝。",
        "开通后**先别急**：下一步发布版本后才生效。",
      ].join("\n")));
      elements.push(actions(
        linkButton("开通 approval:approval", consoleAuthUrl(ctx.appId, "approval:approval")),
        linkButton("开通 im:chat", consoleAuthUrl(ctx.appId, "im:chat")),
      ));
      elements.push(actions(button("我弄好了", { action: "pi_feishu_setup_wizard_done" }, "primary")));
      elements.push(md("等价命令：`/setup done`（复检权限授予状态，通过才前进）。"));
      break;
    case 2:
      elements.push(md([
        "**这一步必须你手动点**（扫码应用没有发版 API）：",
        "打开版本页 → **创建版本** → **提交发布**（自建应用通常免审或快速过审）。",
        "刚开的权限要随新版本发布才生效；「我弄好了」会用只读探针确认权限已生效。",
      ].join("\n")));
      elements.push(actions(linkButton("打开发布页", consoleVersionUrl(ctx.appId))));
      elements.push(actions(button("我弄好了", { action: "pi_feishu_setup_wizard_done" }, "primary")));
      elements.push(md("等价命令：`/setup done`。"));
      break;
    case 3:
      if (state.path === "A" && state.approvalCode) {
        elements.push(md(`ℹ️ 已通过 API 创建过定义 \`${state.approvalCode}\`：**不会重复创建**（API 建的定义删不掉）。「我弄好了」或再次确认都只复检该定义；探针通过后自动写配置。`));
      }
      elements.push(md([
        "创建「Pi 进化审批」定义，两条路径任选：",
        "**Path A（Agent 代办，快）**：点下方按钮后先出示**风险确认卡**——API 建的定义**无法停用、删除**（官方告诫），显式确认后 Agent 才创建（textarea 控件 + 审批人=你 + 撤销开关）。",
        "**Path B（控制台建，官方推荐、可删改）**：打开审批管理后台（开发者模式）→ 创建审批 → 表单加一个**多行文本**控件 → 审批人设为你自己 → 「更多设置」勾选**允许撤销审批中的申请** → 保存启用；然后点该定义的**编辑**，从地址栏 `definitionCode=` 取 code，发送 `/setup code <approval_code>` 交给 Agent。",
      ].join("\n")));
      elements.push(actions(
        button("让 Agent 创建（Path A）", { action: "pi_feishu_setup_wizard_create" }),
        linkButton("审批管理后台（Path B）", APPROVAL_ADMIN_LIST_URL),
      ));
      elements.push(actions(button("我弄好了", { action: "pi_feishu_setup_wizard_done" }, "primary")));
      elements.push(md("等价命令：`/setup create`（请求 Path A）｜`/setup code <approval_code>`（Path B 交 code）。「我弄好了」只在你已把 approvalCode 写进配置时才前进。"));
      break;
    case 4:
      elements.push(md([
        `**Agent 步骤**：把 \`learnApproval.approvalCode\` 合并写进 \`${ctx.configPath}\`（保留其余键）。`,
        "写入后**无需重启**：下一次 /learn 调用即生效。卡在这里通常是写入失败，点重试。",
      ].join("\n")));
      elements.push(actions(button("重试", { action: "pi_feishu_setup_wizard_done" }, "primary")));
      elements.push(md("等价命令：`/setup done`。"));
      break;
    case 5:
      elements.push(md("**Agent 步骤**：订阅审批事件（幂等）+ 跑完整 /setup 复检，全绿才进入最后一步。"));
      if (opts?.doctor) elements.push(md(doctorSummary(opts.doctor)));
      elements.push(actions(button("重试", { action: "pi_feishu_setup_wizard_done" }, "primary")));
      elements.push(md("等价命令：`/setup done`；完整体检报告随时可发 `/setup`。"));
      break;
    case 6:
      elements.push(md([
        "**可选安全加固，默认建议跳过**：核心审批流程走 WS 长连接，**不需要** verificationToken / encryptKey；它们只给可选的 webhook 备用通道做签名校验。",
        "要配的话：打开加密策略页（?tab=safe 直达）复制 Verification Token / Encrypt Key，发送 `/setup token <verificationToken> [encryptKey]`。",
        "⚠️ 这两个键写入后**需要重启 daemon**（`/restart`）才生效——webhook 用的是启动时快照，与 approvalCode 不同。",
      ].join("\n")));
      elements.push(actions(linkButton("打开加密策略页", consoleEventSafeUrl(ctx.appId))));
      elements.push(actions(
        button("跳过此步，完成向导", { action: "pi_feishu_setup_wizard_skip_token" }, "primary"),
        button("我弄好了", { action: "pi_feishu_setup_wizard_done" }),
      ));
      elements.push(md("等价命令：`/setup skip-token`；已自行写好后 `/setup done` 复检。"));
      break;
  }
  elements.push({ tag: "hr" });
  elements.push(md(GATE_FOOTER));
  const template = state.phase === 0 ? "red" : "wathet";
  return shell(title, template, elements);
}

/** Path A 风险确认卡：官方告诫逐条明示 + danger 确认按钮（与「请求创建」是两个显式动作）。 */
export function buildSetupWizardConfirmCard(state: SetupWizardState, ctx: SetupWizardCardContext, opts?: SetupWizardCardOptions): object {
  const elements: any[] = [];
  if (opts?.note) elements.push(md(opts.note));
  // B5：上次创建结果未知时，重新确认前必须把「可能已存在、再建就是第二个删不掉的定义」说透
  if (state.createUncertainAt) {
    elements.push(md([
      "🚨 **上次创建请求超时，结果未知**：服务端可能已经创建了定义（API 建的删不掉）。",
      `请先打开[审批管理后台（开发者模式）](${APPROVAL_ADMIN_LIST_URL})确认是否已有「Pi 进化审批」：`,
      "- **已存在** → 点编辑，从地址栏 `definitionCode=` 取 code，发 `/setup code <approval_code>` 收编，**不要再确认创建**；",
      "- **确认不存在** → 再点下方按钮显式确认全新创建（可能产生第二个删不掉的定义，风险自负）。",
    ].join("\n")));
  }
  elements.push(md(PATH_A_CAVEATS));
  elements.push(md([
    "确认后将创建：**Pi 进化审批**（一个多行文本控件，审批人=你本人，全企业可发起，撤销开关开启）。",
    "想改用 Path B（可删可改）：直接在控制台建好后发 `/setup code <approval_code>`。",
  ].join("\n")));
  elements.push(actions(button("确认创建（不可删除）", { action: "pi_feishu_setup_wizard_confirm_create" }, "danger")));
  elements.push(md("等价命令：`/setup confirm-create`（仅在接受过本风险告知后受理）。"));
  elements.push({ tag: "hr" });
  elements.push(md(GATE_FOOTER));
  return shell("⚠️ Path A 风险确认 · 配置向导", "orange", elements);
}

/**
 * B5：创建 POST 网络超时后的「结果未知」卡：阻断自动重试，给审批后台深链，
 * 让 owner 二选一：找到定义 → /setup code 交 code 收编；确认没建 → 重新走
 * /setup create → confirm-create 显式确认。本卡**不放**确认创建按钮（必须重新读风险告知）。
 */
export function buildSetupWizardUncertainCard(state: SetupWizardState, ctx: SetupWizardCardContext, opts?: SetupWizardCardOptions): object {
  const elements: any[] = [];
  if (opts?.note) elements.push(md(opts.note));
  elements.push(md([
    "🚨 **创建请求超时，结果未知**：POST 创建审批定义时网络超时/无响应，服务端**可能已经创建**了定义，也可能没有。",
    "官方没有 tenant token 的「按名查定义」API，无法自动对账；API 建的定义**无法停用、删除**，所以**已阻断自动重试**，绝不静默再 POST。",
    "请你去审批后台确认（开发者模式列表）：",
  ].join("\n")));
  elements.push(actions(linkButton("打开审批管理后台", APPROVAL_ADMIN_LIST_URL)));
  elements.push(md([
    "确认后二选一：",
    "1. **已有「Pi 进化审批」** → 点它的编辑，从地址栏 `definitionCode=` 取 code，发送 `/setup code <approval_code>` 收编既有定义（探针通过后自动写配置，不会重建）；",
    "2. **确认没有创建出来** → 发送 `/setup create` 重新阅读风险告知，再 `/setup confirm-create` 显式确认全新创建。",
    "状态已落盘，daemon 重启后本提醒仍在；收编或显式重建成功前不会自动重试。",
  ].join("\n")));
  elements.push({ tag: "hr" });
  elements.push(md(GATE_FOOTER));
  return shell("🚨 创建结果未知 · 配置向导", "red", elements);
}

function buildCompletedCard(state: SetupWizardState, ctx: SetupWizardCardContext, opts?: SetupWizardCardOptions): object {
  const elements: any[] = [];
  if (opts?.note) elements.push(md(opts.note));
  elements.push(md([
    "🎉 **进化审批配置完成**",
    state.approvalCode ? `审批定义：\`${state.approvalCode}\`（Path ${state.path ?? "?"}）` : undefined,
    state.tokenSkipped
      ? "可选加固：已跳过（核心流程走 WS，不需要 token/encryptKey）。"
      : "可选加固：已写入 verificationToken/encryptKey —— **需要 `/restart` 重启 daemon 才生效**。",
    "现在可以在会话里用 `/learn 应用` 发起进化审批了。",
  ].filter(Boolean).join("\n")));
  elements.push(actions(button("重新开始向导", { action: "pi_feishu_setup_wizard_reset" })));
  elements.push(md("等价命令：`/setup reset`（清空状态）；`/setup` 随时体检。"));
  elements.push({ tag: "hr" });
  elements.push(md(GATE_FOOTER));
  return shell("✅ 配置向导 · 完成", "green", elements);
}