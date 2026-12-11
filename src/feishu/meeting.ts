/**
 * 会议机器人（/meeting）的纯逻辑层：命令解析、状态规范化、失败分类、深链与常量。
 *
 * 能力边界（Phase-0 核验，见 docs/meeting-bot-phase0.md）：
 * - 入会/离会/会中消息处于飞书「灰度/内测」，需应用身份权限 vc:meeting.bot.join:write
 *   （消息另需 vc:meeting.message:write）；本租户实测尚未开通（99991672）。
 * - 事件订阅（vc.bot.*_v1）已暂缓对三方增量开放、realtime WS 文档未公开 →
 *   MVP 一律「主动入会 + 接口轮询」，不建在订阅/WS 上。
 * 本文件不碰网络/落盘，全部可单测；编排见 meeting-service.ts。
 */

/** 会议相关应用身份权限（去授权深链点名用） */
export const MEETING_SCOPES = {
  /** 加入、离开会议（兼作应用身份查活跃会议/事件） */
  join: "vc:meeting.bot.join:write",
  /** 发送会中消息和表情 */
  message: "vc:meeting.message:write",
  /** 获取会议信息（用户身份查活跃会议/事件） */
  event: "vc:meeting.meetingevent:read",
} as const;

/** 灰度/内测早鸟群（lark-cli 官方指引；20017/ErrNotInGray 时加入申请开通） */
export const MEETING_EARLY_BIRD_URL = "https://go.larkoffice.com/join-chat/2f4nb0e1-fe00-4f67-bed7-25beaf533fbd";
/** 飞书技术支持（确认灰度可用范围） */
export const MEETING_SUPPORT_URL = "https://applink.feishu.cn/TLJpeNdW";
/** 智能体入会使用指南 */
export const MEETING_GUIDE_URL = "https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/vc-v1/bot/user-guide/agent-meeting-user-guide";

/** 命令解析结果（判别字段 kind，与 messages.ts 的 BotCommand 风格一致） */
export type MeetingCommand =
  | { kind: "usage" }
  | { kind: "join"; meetingNo: string; password?: string }
  | { kind: "leave" }
  | { kind: "say"; text: string }
  | { kind: "status" }
  | { kind: "events" };

/**
 * 解析 /meeting 子命令。未知/缺参回 usage（不静默吞）。
 * join 缺会议号时回 { kind:"join", meetingNo:"" }，由 service 给格式指引。
 */
export function parseMeetingCommand(raw: string): MeetingCommand {
  const args = (raw ?? "").trim();
  if (!args) return { kind: "usage" };
  const normalized = args.replace(/\s+/g, " ");
  const lower = normalized.toLowerCase();
  if (["help", "-h", "--help", "帮助", "?"].includes(lower)) return { kind: "usage" };
  if (["leave", "退出", "离会", "离开"].includes(lower)) return { kind: "leave" };
  if (["status", "状态"].includes(lower)) return { kind: "status" };
  if (["events", "事件"].includes(lower)) return { kind: "events" };

  // join <会议号> [密码]（兼容中文「入会/加入」）
  const joinMatch = normalized.match(/^(?:join|入会|加入)\s+(\S+)(?:\s+(\S+))?$/i);
  if (joinMatch) {
    const password = joinMatch[2]?.trim();
    return { kind: "join", meetingNo: joinMatch[1].trim(), ...(password ? { password } : {}) };
  }
  if (/^(?:join|入会|加入)\b/i.test(normalized)) return { kind: "join", meetingNo: "" };

  // say <文本>（保留原文空白/换行，兼容中文「说/发言」）
  const sayMatch = args.match(/^(?:say|说|发言)\s+([\s\S]+)$/i);
  if (sayMatch) return { kind: "say", text: sayMatch[1].trim() };
  if (/^(?:say|说|发言)\b/i.test(args)) return { kind: "say", text: "" };

  return { kind: "usage" };
}

/** 会议号格式：6~12 位数字（官方通常 9 位）；service 入会前校验 */
export function isValidMeetingNo(no: string): boolean {
  return /^\d{6,12}$/.test((no ?? "").trim());
}

/** bot 会议状态（落盘 meeting.pi.json，重启可恢复；owner=发起入会的私聊用户） */
export type MeetingState = {
  version: 1;
  ownerOpenId: string;
  /** 发起入会的私聊会话（通知落点） */
  chatId: string;
  /** 长会议 ID（离会/发消息/查事件用，不是 9 位会议号） */
  meetingId: string;
  /** 9 位会议号（展示用） */
  meetingNo: string;
  topic?: string;
  joinedAt: number;
  updatedAt: number;
};

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * 逐字段校验：文件可能被手改/损坏，形状不对整份丢弃（fail-closed），
 * 绝不带坏状态去离会/发消息（与 setup-wizard / schedule-store 同口径）。
 */
export function normalizeMeetingState(raw: unknown): MeetingState | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const s = raw as Partial<MeetingState>;
  if (typeof s.ownerOpenId !== "string" || !s.ownerOpenId.trim()) return undefined;
  if (typeof s.meetingId !== "string" || !s.meetingId.trim()) return undefined;
  if (typeof s.meetingNo !== "string" || !s.meetingNo.trim()) return undefined;
  if (typeof s.chatId !== "string" || !s.chatId.trim()) return undefined;
  const joinedAt = isFiniteNumber(s.joinedAt) ? s.joinedAt : Date.now();
  return {
    version: 1,
    ownerOpenId: s.ownerOpenId.trim(),
    chatId: s.chatId.trim(),
    meetingId: s.meetingId.trim(),
    meetingNo: s.meetingNo.trim(),
    topic: typeof s.topic === "string" && s.topic.trim() ? s.topic : undefined,
    joinedAt,
    updatedAt: isFiniteNumber(s.updatedAt) ? s.updatedAt : joinedAt,
  };
}

/** 失败分类（决定回哪种指引卡） */
export type MeetingFailureKind =
  | "scope"          // 缺应用身份权限 → 去授权深链
  | "gray"           // 灰度/内测白名单未开 → 早鸟群/技术支持申请
  | "meeting-side"   // 会议侧未开「AI 总结/允许智能体加入」→ 主持人开关指引
  | "password"       // 会议需要/密码错误
  | "not-in-meeting" // bot/用户不在会
  | "not-found"      // 会议不存在/已结束
  | "locked"         // 会议锁定
  | "not-started"    // 会议尚未开始
  | "busy"           // bot 正忙/已在其他通话
  | "other";

export type MeetingFailure = { kind: MeetingFailureKind; scopes: string[]; msg: string; code?: number };

/** 从错误 msg 里抠出 scope 名（方括号列表 / vc: 前缀），与 approval-ops 同套路 */
function extractScopes(msg: string): string[] {
  const scopes = new Set<string>();
  const bracket = msg.match(/\[([^\]]+)\]/);
  if (bracket) {
    for (const part of bracket[1].split(/[,\s]+/)) {
      const s = part.trim().replace(/[.。]$/, "");
      if (/^[a-z_]+:[a-z_.:]+$/i.test(s)) scopes.add(s);
    }
  }
  for (const m of msg.matchAll(/\bvc:[a-z_.]+:[a-z_]+\b/gi)) scopes.add(m[0]);
  return [...scopes];
}

/**
 * 业务失败分类：msg 文案优先（同一 code 在不同接口含义不同，如 121009），
 * 99991672/20017 两个无歧义码兜底。分类只影响「回哪张指引卡」，绝不改变 fail-closed。
 */
export function classifyMeetingFailure(info: { code?: number; msg?: string }): MeetingFailure {
  const code = info.code;
  const msg = String(info.msg ?? "");
  const scopes = extractScopes(msg);
  const base = { scopes, msg, code };

  if (code === 99991672 || /access denied|missing required scope|missing_scopes|尚未开通|应用尚未开通/i.test(msg)) {
    return { kind: "scope", ...base };
  }
  if (code === 20017 || /ErrNotInGray|not in gray|灰度|内测|early.?bird/i.test(msg)) {
    return { kind: "gray", ...base };
  }
  if (/temporarily unable|AI Summary|允许智能体|Allow agents to join/i.test(msg)) {
    return { kind: "meeting-side", ...base };
  }
  if (/need password|wrong password|password try exceed|会议密码|密码错误/i.test(msg)) {
    return { kind: "password", ...base };
  }
  // 「no permission to join」是会议级入会权限（主持人调整），不是应用 scope
  if (/no permission to join/i.test(msg)) return { kind: "other", ...base };
  if (/no permission|权限/i.test(msg)) return { kind: "scope", ...base };
  if (/not in the meeting|不在会议/i.test(msg)) return { kind: "not-in-meeting", ...base };
  if (/meeting not exist|未找到对应会议|data not exist|会议不存在/i.test(msg)) return { kind: "not-found", ...base };
  if (/meeting locked|会议已锁定/i.test(msg)) return { kind: "locked", ...base };
  if (/not started|尚未开始/i.test(msg)) return { kind: "not-started", ...base };
  if (/callee is busy|正忙|其他通话/i.test(msg)) return { kind: "busy", ...base };
  return { kind: "other", ...base };
}

/**
 * 开发者后台权限页深链（与 setup-wizard.consoleAuthUrl 同格式，报告 §6 实测）：
 * /app/{appId}/auth?q={scope}&type=scope&token_type=tenant
 */
export function meetingAuthUrl(appId?: string, scope?: string): string {
  if (!appId) return "https://open.feishu.cn/app";
  const base = `https://open.feishu.cn/app/${appId}/auth`;
  return scope ? `${base}?q=${encodeURIComponent(scope)}&type=scope&token_type=tenant` : base;
}

/** /meeting 用法（裸命令/未知子命令回这个） */
export const MEETING_USAGE = [
  "【会议机器人 /meeting】仅私聊、仅发起人（owner）可用",
  "/meeting join <会议号> [密码] — 让机器人加入会议（会议号通常 9 位数字）",
  "/meeting leave — 机器人离开当前会议",
  "/meeting say <文本> — 以机器人身份在会中发一条文本消息",
  "/meeting status — 查看机器人会议状态 + 你的活跃会议",
  "/meeting events — 查看最近会议事件（入离会/发言/聊天/共享）",
  "",
  "前提：应用需开通 vc:meeting.bot.join:write（入离会）与 vc:meeting.message:write（会中消息），",
  "且该能力处于灰度/内测；会议侧需主持人开启「AI 总结」+「允许智能体加入会议」。",
  "未开通时各命令会回「去授权 / 申请开通」指引卡，不会假装成功。详见 docs/meeting-bot-phase0.md。",
].join("\n");