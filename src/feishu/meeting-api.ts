/**
 * 会议 vc API 的 SDK 适配层：用 @larksuiteoapi/node-sdk 的 typed vc.bot.* 方法
 * （不是 raw fetch / 通用 request），并把 SDK 抛出的 axios 错误统一归一成
 * { code, msg, data } 形状，供 meeting-service 做 fail-closed 分类。
 *
 * 自建 lark.Client（与 delivery.ts 同 precedent）：Client 只是带 token 管理的 HTTP
 * 客户端，不含 WS，第二个实例无副作用。按 appId+domain 缓存，配置热更时重建。
 * 单测注入 fake MeetingVcApi，不触网。
 */
import type { FeishuConfig } from "./types.ts";

export type VcResult<T> = { code?: number; msg?: string; data?: T };

export type VcMeeting = { id?: string; meeting_no?: string; topic?: string; start_time?: string };
export type VcActiveMeeting = { meeting_no?: string; meeting_id?: string; meeting_title?: string };

/** 只依赖这 5 个 vc.bot 能力，便于单测注入 fake */
export type MeetingVcApi = {
  join(data: { join_type: number; join_identify: { meeting_no: string }; password?: string }): Promise<VcResult<{ meeting?: VcMeeting; join_user?: { id?: string; user_type?: number } }>>;
  leave(data: { meeting_id: string }): Promise<VcResult<{ leave_user?: { id?: string; user_type?: number } }>>;
  message(data: { meeting_id: string; msg_type: string; content: string; uuid?: string }): Promise<VcResult<{ uuid?: string }>>;
  events(params: { meeting_id: string; page_token?: string; start_time?: string; page_size?: number }): Promise<VcResult<{ events?: any[]; has_more?: boolean; page_token?: string }>>;
  userActiveMeeting(params: { user_id: string; user_id_type: string }): Promise<VcResult<{ meetings?: VcActiveMeeting[] }>>;
};

/** 从 SDK/axios 错误里抠出业务 code/msg（与 approval-ops.extractApprovalError 同口径） */
export function extractVcError(error: unknown): { code?: number; msg?: string } {
  const anyE = error as any;
  const data = anyE?.response?.data ?? anyE?.data;
  if (data && typeof data === "object" && (typeof data.code === "number" || typeof data.msg === "string")) {
    return { code: typeof data.code === "number" ? data.code : undefined, msg: String(data.msg ?? "") };
  }
  return { msg: anyE?.message ? String(anyE.message) : String(error) };
}

/**
 * 用真实 SDK 建 MeetingVcApi。getConfig 缺 appId/appSecret 时方法回 { code:-1 }，
 * service 据此回「未配置」指引（getVcApi 在无配置时直接返回 undefined 更友好）。
 */
export function createSdkMeetingVcApi(getConfig: () => FeishuConfig | undefined): MeetingVcApi {
  let cached: { key: string; client: any } | undefined;
  const getClient = async (): Promise<any> => {
    const cfg = getConfig();
    if (!cfg?.appId || !cfg?.appSecret) throw new Error("飞书未配置，无法调用会议 API");
    const key = `${cfg.appId}:${cfg.domain}`;
    if (cached?.key === key) return cached.client;
    const lark = await import("@larksuiteoapi/node-sdk");
    const domain = cfg.domain === "lark" ? lark.Domain.Lark : lark.Domain.Feishu;
    const client = new lark.Client({
      appId: cfg.appId,
      appSecret: cfg.appSecret,
      appType: lark.AppType.SelfBuild,
      domain,
      loggerLevel: lark.LoggerLevel.error,
    });
    cached = { key, client };
    return client;
  };
  const wrap = async <T>(fn: () => Promise<any>): Promise<VcResult<T>> => {
    try {
      const res = await fn();
      return { code: typeof res?.code === "number" ? res.code : 0, msg: res?.msg, data: res?.data };
    } catch (error) {
      const { code, msg } = extractVcError(error);
      return { code: code ?? -1, msg };
    }
  };
  return {
    join: (data) => wrap(async () => (await getClient()).vc.bot.join({ data })),
    leave: (data) => wrap(async () => (await getClient()).vc.bot.leave({ data })),
    message: (data) => wrap(async () => (await getClient()).vc.bot.message({ data })),
    events: (params) => wrap(async () => (await getClient()).vc.bot.events({ params })),
    userActiveMeeting: (params) => wrap(async () => (await getClient()).vc.bot.userActiveMeeting({ params })),
  };
}