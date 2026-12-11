/**
 * 新工作区配置体检（setup doctor）：按顺序检查配置、API 可达性、权限授予、
 * 审批定义、斜杠指令注册、WS 连接健康，产出一份可渲染成单张汇总卡的报告。
 *
 * 设计口径（2026-12 查证 open.feishu.cn 官方文档）：
 * - 全部探针只用 tenant_access_token 的**只读**接口，不做任何写操作：
 *   · GET /bot/v3/info                        无需权限，探 API 可达 + 机器人能力；
 *   · GET /application/v6/scopes              无需权限，返回每个已申请权限的 grant_status；
 *   · GET /approval/v4/approvals/:code        approval:approval / approval:approval:readonly / approval:definition 任一；
 *   · GET /application/v7/app_slash_commands  application:app_slash_command:write（读列表 read/write 均可）。
 * - application v7 的 base/config/ability PATCH 与 publish 虽然收 tenant token
 *   （scope application:application:patch），但官方明确**不支持「机器人助手等其他渠道」
 *   创建的自建应用**（扫码 registerApp 建的应用正属此类），且改动要提交发布 + 审核才生效。
 *   所以体检只做只读诊断 + 引导手动步骤；唯一自动修复是重跑斜杠指令注册（幂等、已有能力）。
 * - 缺权限错误（99991672 / Access denied 文案）复用 approval-ops 的分类器抠出 scope 名，
 *   映射成「去授权」修复动作（开发者后台权限页 URL）。
 * - 「允许撤销审批中的申请」开关无法通过 tenant 只读接口探测：报告里如实写「无法探测」，
 *   撤回被拒时按审批卡的提示去审批后台开（不假装查过）。
 */
import { classifyApprovalFailure, extractApprovalError } from "./approval-ops.ts";
import { pickFormWidget } from "./learn-approval.ts";
import { FEISHU_SLASH_COMMANDS } from "./slash-commands.ts";
import { formatWsConnectionStatus, resolveInProcessStatus, type WsConnectionStatus } from "./ws-status.ts";
import type { FeishuConfig } from "./types.ts";

export type SetupCheckStatus = "ok" | "warn" | "fail";

/** 修复动作：config=写配置键；scope=去开发者后台开权限；auto=卡片按钮一键修；manual=引导手动步骤 */
export type SetupCheckFix =
  | { kind: "config"; key: string; example: string; detail: string }
  | { kind: "scope"; scopes: string[]; consoleUrl: string; detail: string }
  | { kind: "auto"; action: "fix-slash"; detail: string }
  | { kind: "manual"; detail: string; url?: string };

export type SetupCheck = {
  id: string;
  title: string;
  status: SetupCheckStatus;
  detail: string;
  fixes: SetupCheckFix[];
};

export type SetupDoctorReport = {
  checks: SetupCheck[];
  okCount: number;
  warnCount: number;
  failCount: number;
  appId?: string;
};

/** 只依赖这两个能力，便于单测注入 fake（与 approval-service 的口径一致） */
export type SetupDoctorApi = {
  request(args: { url: string; method: string; params?: unknown; data?: unknown }): Promise<any>;
};

export type SetupDoctorDeps = {
  /** 未启动时为 undefined：所有 API 探针直接记 fail，不抛错 */
  api?: SetupDoctorApi;
  config?: FeishuConfig;
  configPath: string;
  wsStatus?: WsConnectionStatus;
  wsRunning?: boolean;
};

/** 开发者后台权限页：当前控制台路由是 /auth（bundle 实测，旧路由 /permission 已废弃，调研报告 §5.3） */
export function permissionConsoleUrl(appId?: string): string {
  return appId ? `https://open.feishu.cn/app/${appId}/auth` : "https://open.feishu.cn/app";
}

const SLASH_API = "/open-apis/application/v7/app_slash_commands";
const MAX_PAGES = 10;

/** 把 API 失败统一转成修复动作：缺权限 → scope 修复；其余 → manual（带原始错误） */
function failureFixes(error: unknown, appId: string | undefined, fallbackScopes: string[], manualDetail: string): SetupCheckFix[] {
  const info = extractApprovalError(error);
  const kind = classifyApprovalFailure(info);
  if (kind.kind === "scope") {
    const scopes = kind.scopes.length ? kind.scopes : fallbackScopes;
    return [{
      kind: "scope",
      scopes,
      consoleUrl: permissionConsoleUrl(appId),
      // 抠不出 scope 名且探针没有兜底权限时，给通用核对指引，避免渲染空的「需要开通」列表
      detail: scopes.length
        ? `开通后需**发布应用版本**才生效。原始错误：${truncate(kind.msg)}`
        : `错误未点名具体权限：请到开发者后台「权限管理」页按所调接口的文档核对并开通所需权限，开通后需**发布应用版本**才生效。原始错误：${truncate(kind.msg)}`,
    }];
  }
  return [{ kind: "manual", detail: `${manualDetail}原始错误：${truncate(info.msg)}` }];
}

function truncate(text: string, max = 300): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** 业务码非 0 的响应体也按错误处理（SDK 对 HTTP 200 的业务失败直接返回响应体） */
function assertApiOk(res: any, label: string): any {
  if (res && typeof res.code === "number" && res.code !== 0) {
    const err: any = new Error(`${label}：${String(res.msg ?? "未知错误")}`);
    err.code = res.code;
    throw err;
  }
  return res?.data ?? {};
}

async function callApi(api: SetupDoctorApi, label: string, args: { url: string; method: string; params?: unknown }): Promise<any> {
  return assertApiOk(await api.request(args), label);
}

/* ---------------- 各项检查 ---------------- */

function checkConfig(deps: SetupDoctorDeps): SetupCheck {
  const cfg = deps.config;
  if (!cfg?.appId || !cfg?.appSecret) {
    return {
      id: "config",
      title: "基础配置（appId / appSecret / domain）",
      status: "fail",
      detail: `未找到有效配置（${deps.configPath}）。`,
      fixes: [{
        kind: "config",
        key: "appId / appSecret / domain",
        example: `{ "appId": "cli_xxx", "appSecret": "xxx", "domain": "feishu" }`,
        detail: `在 Pi 终端运行 /feishu setup（推荐扫码自动创建），或手动把左例写进 ${deps.configPath}。domain 取 feishu（中国）或 lark（国际）。`,
      }],
    };
  }
  const domainOk = cfg.domain === "feishu" || cfg.domain === "lark";
  return {
    id: "config",
    title: "基础配置（appId / appSecret / domain）",
    status: domainOk ? "ok" : "warn",
    detail: domainOk
      ? `appId=${cfg.appId}，domain=${cfg.domain}，groupPolicy=${cfg.groupPolicy}。`
      : `domain=${cfg.domain} 不是 feishu/lark，按 feishu 处理；建议改正。`,
    fixes: domainOk ? [] : [{
      kind: "config",
      key: "domain",
      example: `{ "domain": "feishu" }`,
      detail: `写进 ${deps.configPath}。`,
    }],
  };
}

function checkLearnApprovalConfig(deps: SetupDoctorDeps): SetupCheck {
  const code = deps.config?.learnApproval?.approvalCode?.trim();
  if (code) {
    return { id: "learn-config", title: "进化审批配置（learnApproval.approvalCode）", status: "ok", detail: `approvalCode=${code}。`, fixes: [] };
  }
  return {
    id: "learn-config",
    title: "进化审批配置（learnApproval.approvalCode）",
    status: "warn",
    detail: "未配置。只有用 /learn 应用（进化审批）时才需要；不用可忽略。",
    fixes: [{
      kind: "config",
      key: "learnApproval.approvalCode",
      example: `{ "learnApproval": { "approvalCode": "<审批定义的 approval_code>" } }`,
      detail: `先在飞书审批管理后台建一个带「多行文本」控件的审批，再把 approval_code 写进 ${deps.configPath}。`,
    }],
  };
}

async function checkApiReachability(deps: SetupDoctorDeps): Promise<SetupCheck> {
  const title = "API 可达性 + 机器人能力（GET /bot/v3/info）";
  if (!deps.api) {
    return {
      id: "api", title, status: "fail",
      detail: "飞书连接未启动，无法调用 API。",
      fixes: [{ kind: "manual", detail: "在 Pi 终端运行 /feishu start（或 /feishu restart）后重新检查。" }],
    };
  }
  try {
    // 官方响应体里 bot 在**顶层**（{ code, msg, bot: {...} }，不在 data 下），
    // 与 transport.probeBotOpenId 同口径；保留 data 包裹兜底防网关形状差异。
    const res = await deps.api.request({ url: "/open-apis/bot/v3/info", method: "GET" });
    assertApiOk(res, "查询机器人信息失败");
    const name = res?.bot?.app_name ?? res?.data?.bot?.app_name;
    return { id: "api", title, status: "ok", detail: name ? `机器人「${name}」可达。` : "API 可达，机器人能力已开启。", fixes: [] };
  } catch (error) {
    return {
      id: "api", title, status: "fail",
      detail: "机器人信息接口调用失败。",
      fixes: failureFixes(error, deps.config?.appId, [], "确认应用已开启「机器人」能力（开发者后台 → 应用能力），网络可达 open.feishu.cn。"),
    };
  }
}

/** 需要核对授予状态的权限组：组内任一已授权即算通过 */
type ScopeRequirement = { id: string; label: string; anyOf: string[]; required: boolean; note?: string };

function scopeRequirements(deps: SetupDoctorDeps): ScopeRequirement[] {
  const reqs: ScopeRequirement[] = [
    { id: "slash", label: "斜杠指令面板", anyOf: ["application:app_slash_command:write"], required: true },
  ];
  if (deps.config?.groupPolicy === "open") {
    reqs.push({
      id: "group-msg", label: "群消息全量接收（groupPolicy=open 需要，敏感权限）",
      anyOf: ["im:message.group_msg"], required: true,
      note: "缺它时飞书只推送 @机器人 的群消息，非 @ 消息到不了桥接。",
    });
  }
  if (deps.config?.learnApproval?.approvalCode) {
    reqs.push({
      id: "approval", label: "进化审批（建单/查询/同意/拒绝/订阅）",
      anyOf: ["approval:approval", "approval:instance", "approval:task", "approval:definition", "approval:approval:readonly"],
      required: true,
      note: "精确组合建议 approval:instance + approval:task + approval:definition；approval:approval:readonly 是旧版宽权限（也能写）。",
    });
  }
  reqs.push({
    id: "chat-read", label: "会话类型校验（卡片按钮的私聊门）",
    anyOf: ["im:chat", "im:chat:read", "im:chat:readonly"], required: false,
    note: "缺它时「重新检查/刷新列表」等按钮会 fail-closed 拒绝（无法确认会话类型）。",
  });
  return reqs;
}

async function checkScopeGrants(deps: SetupDoctorDeps): Promise<SetupCheck> {
  const title = "权限授予状态（GET /application/v6/scopes）";
  if (!deps.api) {
    return { id: "scopes", title, status: "fail", detail: "飞书连接未启动，无法查询权限授予状态。", fixes: [] };
  }
  let granted: Set<string>;
  try {
    const data = await callApi(deps.api, "查询权限授予状态失败", { url: "/open-apis/application/v6/scopes", method: "GET" });
    const scopes = Array.isArray(data?.scopes) ? data.scopes : [];
    granted = new Set(scopes.filter((s: any) => s?.grant_status === 1).map((s: any) => String(s?.scope_name ?? "")));
  } catch (error) {
    return {
      id: "scopes", title, status: "warn",
      detail: "权限授予状态查询失败，无法逐项核对（下面的 API 探针仍会各自报错）。",
      fixes: failureFixes(error, deps.config?.appId, [], "确认应用已安装到租户（错误码 212100 = app not install）。"),
    };
  }
  const fixes: SetupCheckFix[] = [];
  const missingRequired: string[] = [];
  const missingOptional: string[] = [];
  for (const req of scopeRequirements(deps)) {
    if (req.anyOf.some((s) => granted.has(s))) continue;
    const scopes = req.anyOf;
    fixes.push({
      kind: "scope",
      scopes,
      consoleUrl: permissionConsoleUrl(deps.config?.appId),
      detail: `${req.label}：组内任一即可。${req.note ?? ""}开通后需**发布应用版本**生效。`,
    });
    (req.required ? missingRequired : missingOptional).push(req.label);
  }
  if (missingRequired.length) {
    return { id: "scopes", title, status: "fail", detail: `未授权：${missingRequired.join("、")}。`, fixes };
  }
  if (missingOptional.length) {
    return { id: "scopes", title, status: "warn", detail: `必需权限已授权；可选权限未授权：${missingOptional.join("、")}。`, fixes };
  }
  return { id: "scopes", title, status: "ok", detail: "所需权限均已授权。", fixes: [] };
}

async function checkApprovalDefinition(deps: SetupDoctorDeps): Promise<SetupCheck> {
  const title = "审批定义 + 表单控件（GET /approval/v4/approvals/:code）";
  const code = deps.config?.learnApproval?.approvalCode?.trim();
  if (!code) {
    return { id: "approval-def", title, status: "warn", detail: "未配置 approvalCode，跳过（不用进化审批可忽略）。", fixes: [] };
  }
  if (!deps.api) {
    return { id: "approval-def", title, status: "fail", detail: "飞书连接未启动，无法查询审批定义。", fixes: [] };
  }
  const revokeNote = "「允许撤销审批中的申请」开关无法通过 API 探测：撤回被拒时按审批卡提示在审批管理后台 → 该审批 → 更多设置里勾选。";
  try {
    const data = await callApi(deps.api, "查询审批定义失败", {
      url: `/open-apis/approval/v4/approvals/${encodeURIComponent(code)}`,
      method: "GET",
    });
    const widget = pickFormWidget(data);
    if (!widget) {
      return {
        id: "approval-def", title, status: "fail",
        detail: `审批定义可达，但表单里没有可填写的文本控件。${revokeNote}`,
        fixes: [{
          kind: "manual",
          detail: "在飞书审批管理后台给该审批加一个「多行文本」控件（审批人设为你自己），保存后重新检查。",
          url: "https://feishu.cn/approval/admin",
        }],
      };
    }
    return {
      id: "approval-def", title, status: "ok",
      detail: `定义可达，正文控件 ${widget.id}（${widget.type}）。${revokeNote}`,
      fixes: [],
    };
  } catch (error) {
    return {
      id: "approval-def", title, status: "fail",
      detail: `审批定义查询失败。${revokeNote}`,
      fixes: failureFixes(error, deps.config?.appId, ["approval:approval", "approval:definition"], "确认 approvalCode 正确、审批定义存在且应用可见。"),
    };
  }
}

async function checkSlashRegistration(deps: SetupDoctorDeps): Promise<SetupCheck> {
  const title = "斜杠指令注册（GET /application/v7/app_slash_commands）";
  if (!deps.api) {
    return { id: "slash", title, status: "fail", detail: "飞书连接未启动，无法查询指令注册状态。", fixes: [] };
  }
  const expected = FEISHU_SLASH_COMMANDS.map((s) => s.command);
  try {
    const found = new Set<string>();
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const params: Record<string, string> = { page_size: "100" };
      if (pageToken) params.page_token = pageToken;
      const res = await deps.api.request({ url: SLASH_API, method: "GET", params });
      const data = assertApiOk(res, "查询斜杠指令失败");
      for (const item of data?.items || []) {
        if (item?.command) found.add(String(item.command));
      }
      pageToken = data?.page_token;
      if (!data?.has_more || !pageToken) break;
    }
    const missing = expected.filter((c) => !found.has(c));
    if (!missing.length) {
      return { id: "slash", title, status: "ok", detail: `${expected.length} 条指令全部已注册。`, fixes: [] };
    }
    return {
      id: "slash", title, status: "fail",
      detail: `缺 ${missing.length} 条：${missing.slice(0, 8).join("、")}${missing.length > 8 ? "…" : ""}。`,
      fixes: [{
        kind: "auto",
        action: "fix-slash",
        detail: "重跑幂等注册（缺的创建、描述变了的更新），不需要去后台手动操作。",
      }],
    };
  } catch (error) {
    return {
      id: "slash", title, status: "fail",
      detail: "指令注册状态查询失败。",
      fixes: failureFixes(error, deps.config?.appId, ["application:app_slash_command:write"], "确认应用已发布（未发布的应用调不了该接口）。"),
    };
  }
}

function checkWsHealth(deps: SetupDoctorDeps): SetupCheck {
  const title = "WS 长连接健康";
  const state = resolveInProcessStatus(deps.wsStatus?.state, Boolean(deps.wsRunning));
  const line = formatWsConnectionStatus(deps.wsStatus);
  if (state === "connected") {
    return { id: "ws", title, status: "ok", detail: line, fixes: [] };
  }
  if (state === "connecting") {
    return { id: "ws", title, status: "warn", detail: `${line}。稍等片刻再重新检查。`, fixes: [] };
  }
  return {
    id: "ws", title, status: "fail",
    detail: `${line}。`,
    fixes: [{ kind: "manual", detail: "在 Pi 终端运行 /feishu restart（或 /feishu start）；反复失败看 /feishu debug 与 daemon.log。" }],
  };
}

/**
 * 跑一遍体检（顺序：配置 → API 可达 → 权限授予 → 审批定义 → 斜杠注册 → WS 健康）。
 * 单项失败不中断后续检查；所有异常都落到报告里，绝不向外抛。
 */
export async function runSetupDoctor(deps: SetupDoctorDeps): Promise<SetupDoctorReport> {
  const checks: SetupCheck[] = [];
  checks.push(checkConfig(deps));
  checks.push(checkLearnApprovalConfig(deps));
  checks.push(await checkApiReachability(deps));
  checks.push(await checkScopeGrants(deps));
  checks.push(await checkApprovalDefinition(deps));
  checks.push(await checkSlashRegistration(deps));
  checks.push(checkWsHealth(deps));
  return {
    checks,
    okCount: checks.filter((c) => c.status === "ok").length,
    warnCount: checks.filter((c) => c.status === "warn").length,
    failCount: checks.filter((c) => c.status === "fail").length,
    appId: deps.config?.appId,
  };
}
