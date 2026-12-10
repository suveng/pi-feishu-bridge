/**
 * 审批闭环的 API 操作层（tenant_access_token，全部走既有 LearnApprovalApi.request）。
 *
 * 身份口径（2026-12 查证 open.feishu.cn 官方文档，SDK 1.74）：
 * - 新版 tasks/pass、tasks/refuse、instances/remind、instances/recall、instances/detail、
 *   instances/subscription 只收 user_access_token（要新 OAuth 流程）——本模块**不用**它们。
 * - 旧版等价接口收 tenant_access_token + user_id（代谁操作）：
 *   tasks/approve、tasks/reject、instances/cancel、approvals/:code/subscribe、tasks/query。
 *   详见 README「审批闭环」一节的对照表与文档链接。
 *
 * 安全关键：resolveApproverTask / isApprovalInitiator 是**fail-closed**的——
 * 拿不到详情、匹配不到 open_id、任务不是 PENDING，一律返回「不可操作」，
 * 绝不退回「随便挑一个任务」或「按 user_id 猜」。改动这两个函数必须跑必红自检。
 */
import type { LearnApprovalApi } from "./learn-approval.ts";

/** 审批 API 业务失败（code != 0）统一抛这个，保留 code 供授权卡/撤回提示分类 */
export class ApprovalApiError extends Error {
  readonly code?: number;
  constructor(message: string, code?: number) {
    super(message);
    this.name = "ApprovalApiError";
    this.code = code;
  }
}

export type ApprovalErrorInfo = { code?: number; msg: string };

/**
 * 从「SDK 返回的 {code,msg}」或「抛出的 axios/普通错误」里提取业务错误信息。
 * SDK 对 HTTP 200 的业务失败直接返回响应体；HTTP 4xx 会抛错且 body 在 error.response.data。
 */
export function extractApprovalError(x: unknown): ApprovalErrorInfo {
  if (x && typeof x === "object") {
    const anyX = x as any;
    const resp = anyX.response?.data;
    if (resp && typeof resp === "object" && ("code" in resp || "msg" in resp)) {
      return {
        code: typeof resp.code === "number" ? resp.code : undefined,
        msg: String(resp.msg ?? ""),
      };
    }
    if ("code" in anyX || "msg" in anyX) {
      return {
        code: typeof anyX.code === "number" ? anyX.code : undefined,
        msg: String(anyX.msg ?? anyX.message ?? ""),
      };
    }
    if (anyX instanceof Error) return { msg: anyX.message };
  }
  return { msg: String(x ?? "") };
}

export type ApprovalFailureKind =
  | { kind: "scope"; scopes: string[]; msg: string }
  | { kind: "revoke"; msg: string }
  | { kind: "other"; msg: string };

/**
 * 业务失败分类：
 * - scope：缺 API 权限（99991672 或 Access denied/permission 文案），尽量从 msg 里抠出权限名；
 * - revoke：撤回被拒（撤销规则未开），提示管理员开「允许撤销审批中的申请」；
 * - other：其余。
 */
export function classifyApprovalFailure(info: ApprovalErrorInfo): ApprovalFailureKind {
  const msg = info.msg || "未知错误";
  if (info.code === 99991672 || /access denied|permission|scope|权限/i.test(msg)) {
    const scopes = new Set<string>();
    const bracket = msg.match(/\[([^\]]+)\]/);
    if (bracket) {
      for (const part of bracket[1].split(/[,\s]+/)) {
        const s = part.trim().replace(/[.。]$/, "");
        if (/^[a-z_]+:[a-z_:]+$/i.test(s)) scopes.add(s);
      }
    }
    for (const m of msg.matchAll(/\bapproval:[a-z_:]+\b/gi)) scopes.add(m[0]);
    return { kind: "scope", scopes: [...scopes], msg };
  }
  if (/撤销|撤回|revoke|recall/i.test(msg)) return { kind: "revoke", msg };
  return { kind: "other", msg };
}

/* ---------------- 安全校验（fail-closed，改动必跑必红自检） ---------------- */

export type ApprovalTaskLike = { id?: string; open_id?: string; user_id?: string; status?: string };

/**
 * 在实例详情的 task_list 里找「点击者本人且仍 PENDING」的审批任务。
 * 只认 open_id 精确匹配（回调里的 operator 就是 open_id）；
 * 详情缺失 / task_list 缺失 / 没有 open_id / 任务已处理 → 一律 undefined（不可操作）。
 */
export function resolveApproverTask(detail: any, clickerOpenId: string): ApprovalTaskLike | undefined {
  const clicker = String(clickerOpenId ?? "").trim();
  if (!clicker) return undefined;
  const tasks = detail?.task_list;
  if (!Array.isArray(tasks)) return undefined;
  return tasks.find(
    (t: any) =>
      String(t?.open_id ?? "").trim() === clicker
      && String(t?.status ?? "").trim().toUpperCase() === "PENDING"
      && Boolean(String(t?.id ?? "").trim()),
  );
}

/** 点击者是否实例发起人（撤回/催办用）。详情缺失一律 false。 */
export function isApprovalInitiator(detail: any, openId: string): boolean {
  const id = String(openId ?? "").trim();
  if (!id) return false;
  const initiator = String(detail?.open_id ?? "").trim();
  return Boolean(initiator) && initiator === id;
}

/** 当前仍在等待的审批人 open_id 列表（催办私信用），去重、跳过空值 */
export function pendingApproverOpenIds(detail: any): string[] {
  const tasks = detail?.task_list;
  if (!Array.isArray(tasks)) return [];
  const ids = new Set<string>();
  for (const t of tasks) {
    if (String(t?.status ?? "").trim().toUpperCase() !== "PENDING") continue;
    const id = String(t?.open_id ?? "").trim();
    if (id) ids.add(id);
  }
  return [...ids];
}

/* ---------------- API 操作（tenant token + user_id 代操作） ---------------- */

/** 检查响应体 code；非 0 抛 ApprovalApiError（保留 code/msg） */
function assertOk(res: any, label: string): any {
  const code = typeof res?.code === "number" ? res.code : 0;
  if (code !== 0) {
    throw new ApprovalApiError(`${label}：${String(res?.msg ?? "未知错误")}`, code);
  }
  return res?.data ?? {};
}

async function call(api: LearnApprovalApi, label: string, args: { url: string; method: string; params?: unknown; data?: unknown }): Promise<any> {
  try {
    return assertOk(await api.request(args), label);
  } catch (error) {
    if (error instanceof ApprovalApiError) throw error;
    const info = extractApprovalError(error);
    throw new ApprovalApiError(`${label}：${info.msg}`, info.code);
  }
}

/** 获取单个审批实例详情（含 task_list 的审批人 open_id）——安全校验的数据源 */
export async function fetchInstanceDetail(api: LearnApprovalApi, instanceCode: string): Promise<any> {
  return call(api, "查询审批实例详情失败", {
    url: `/open-apis/approval/v4/instances/${encodeURIComponent(instanceCode)}`,
    method: "GET",
    params: { user_id_type: "open_id" },
  });
}

export type TaskDecisionArgs = {
  approvalCode: string;
  instanceCode: string;
  taskId: string;
  /** 操作人（审批人本人）的 open_id；tenant token 下以 user_id 代操作 */
  operatorOpenId: string;
  comment?: string;
};

/** 同意审批任务（旧版 tasks/approve，tenant token；新版 tasks/pass 仅 user token，不用） */
export async function approveTask(api: LearnApprovalApi, args: TaskDecisionArgs): Promise<void> {
  await call(api, "同意审批任务失败", {
    url: "/open-apis/approval/v4/tasks/approve",
    method: "POST",
    params: { user_id_type: "open_id" },
    data: {
      approval_code: args.approvalCode,
      instance_code: args.instanceCode,
      user_id: args.operatorOpenId,
      task_id: args.taskId,
      ...(args.comment ? { comment: args.comment } : {}),
    },
  });
}

/** 拒绝审批任务（旧版 tasks/reject，tenant token；新版 tasks/refuse 仅 user token，不用） */
export async function rejectTask(api: LearnApprovalApi, args: TaskDecisionArgs): Promise<void> {
  await call(api, "拒绝审批任务失败", {
    url: "/open-apis/approval/v4/tasks/reject",
    method: "POST",
    params: { user_id_type: "open_id" },
    data: {
      approval_code: args.approvalCode,
      instance_code: args.instanceCode,
      user_id: args.operatorOpenId,
      task_id: args.taskId,
      ...(args.comment ? { comment: args.comment } : {}),
    },
  });
}

/**
 * 撤回审批实例（旧版 instances/cancel，tenant token，user_id=发起人）。
 * 前提：审批后台该定义的「更多设置」勾选了「允许撤销审批中的申请」，否则接口报错。
 */
export async function cancelInstance(api: LearnApprovalApi, args: { approvalCode: string; instanceCode: string; initiatorOpenId: string }): Promise<void> {
  await call(api, "撤回审批实例失败", {
    url: "/open-apis/approval/v4/instances/cancel",
    method: "POST",
    params: { user_id_type: "open_id" },
    data: {
      approval_code: args.approvalCode,
      instance_code: args.instanceCode,
      user_id: args.initiatorOpenId,
    },
  });
}

/**
 * 订阅审批事件（approvals/:code/subscribe，tenant token）。
 * 订阅后该审批定义的实例状态变更会以 v1 事件 `approval_instance` 推到既有 WS 通道。
 * 同一应用只需成功调用一次；新版 instances/subscription 仅 user token，不用。
 */
export async function subscribeApproval(api: LearnApprovalApi, approvalCode: string): Promise<void> {
  await call(api, "订阅审批事件失败", {
    url: `/open-apis/approval/v4/approvals/${encodeURIComponent(approvalCode)}/subscribe`,
    method: "POST",
  });
}

export type PendingApprovalTask = {
  taskId: string;
  instanceCode: string;
  title: string;
  definitionName?: string;
  initiatorNames?: string[];
};

/**
 * tasks/query 分页参数（字段名已对照 SDK 1.74 类型与官方文档「查询用户的任务列表」）：
 * 请求 page_size/page_token，响应 data.has_more/data.page_token（has_more=true 才返回新 token）。
 * 上限取 10 页 × 50 条 = 500 条：/approvals 是交互式命令，顺序翻页 ≤10 次 HTTP 延迟可控；
 * 500 条远超个人待办的正常规模。到上限**不静默截断**——truncated=true，卡片必须明示列表可能不完整。
 */
export const PENDING_QUERY_PAGE_SIZE = 50;
export const PENDING_QUERY_MAX_PAGES = 10;

export type PendingTaskListResult = {
  tasks: PendingApprovalTask[];
  /** true = 扫描到分页上限仍有更多（或 has_more=true 却拿不到新 page_token），列表可能不完整 */
  truncated: boolean;
};

/**
 * 查询某用户的待办审批（tasks/query topic=1，tenant token + user_id 参数）。
 * 按 page_token 顺序翻页直到 has_more=false（上限见 PENDING_QUERY_MAX_PAGES）：
 * tasks/query 返回的是该用户**全部定义**的待办，只取第一页会让本定义的任务被别的定义挤出页而漏列。
 *
 * definitionCode：只保留该审批定义下的任务。列表卡的同意/拒绝按钮走
 * tasks/approve|reject，approval_code 固定用配置里的进化审批定义——别的定义的实例
 * 列出来也点不动（飞书会拒绝），所以列表必须按同一口径过滤。
 * fail-closed：传了 definitionCode 时，响应里缺 definition_code 的任务一律丢弃（不猜归属）。
 * 不传则不过滤（兼容纯查询场景）。
 */
export async function listPendingTasks(api: LearnApprovalApi, userOpenId: string, definitionCode?: string): Promise<PendingTaskListResult> {
  const raw: any[] = [];
  let pageToken: string | undefined;
  let truncated = false;
  for (let page = 0; page < PENDING_QUERY_MAX_PAGES; page++) {
    const data = await call(api, "查询待办审批失败", {
      url: "/open-apis/approval/v4/tasks/query",
      method: "GET",
      params: {
        user_id: userOpenId,
        topic: "1",
        user_id_type: "open_id",
        page_size: PENDING_QUERY_PAGE_SIZE,
        ...(pageToken ? { page_token: pageToken } : {}),
      },
    });
    if (Array.isArray(data?.tasks)) raw.push(...data.tasks);
    if (data?.has_more !== true) break;
    const next = String(data?.page_token ?? "").trim();
    // has_more=true 却没有新 token（或 token 原地踏步）：翻不动了，停下并明示不完整，不静默、不死循环
    if (!next || next === pageToken || page === PENDING_QUERY_MAX_PAGES - 1) {
      truncated = true;
      break;
    }
    pageToken = next;
  }
  const filterCode = String(definitionCode ?? "").trim();
  const tasks = raw
    .filter((t: any) => !filterCode || String(t?.definition_code ?? "").trim() === filterCode)
    .map((t: any): PendingApprovalTask => ({
      taskId: String(t?.task_id ?? ""),
      instanceCode: String(t?.process_id ?? ""),
      title: String(t?.title ?? "(无标题)"),
      definitionName: t?.definition_name ? String(t.definition_name) : undefined,
      initiatorNames: Array.isArray(t?.initiator_names) ? t.initiator_names.map(String) : undefined,
    }))
    .filter((t: PendingApprovalTask) => t.instanceCode);
  return { tasks, truncated };
}