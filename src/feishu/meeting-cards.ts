/**
 * 会议机器人（/meeting）的卡片长相。全部是**静态卡**（只有深链 link 按钮，
 * 无回调 value 按钮）→ 不需要 card-actions.ts 分派（该文件已到 500 行硬上限）。
 * 失败指引卡按 classifyMeetingFailure 的 kind 分支：缺权限→去授权深链；
 * 灰度/会议侧未开→申请/开关指引。诚实口径：绝不假装成功。
 */
import { sharedCardConfig } from "./cards.ts";
import {
  MEETING_EARLY_BIRD_URL,
  MEETING_GUIDE_URL,
  MEETING_SCOPES,
  MEETING_SUPPORT_URL,
  meetingAuthUrl,
  type MeetingFailure,
  type MeetingState,
} from "./meeting.ts";
import type { VcActiveMeeting } from "./meeting-api.ts";

function linkButton(label: string, url: string) {
  return { tag: "button", text: { tag: "plain_text", content: label }, type: "primary", url };
}

function md(content: string) {
  return { tag: "markdown", content };
}

function card(template: string, title: string, elements: any[]) {
  return {
    config: sharedCardConfig(),
    header: { template, title: { tag: "plain_text", content: title } },
    elements,
  };
}

function meetingLine(state: MeetingState): string {
  const topic = state.topic ? `**${state.topic}**\n` : "";
  return `${topic}会议号：\`${state.meetingNo}\`｜会议 ID：\`${state.meetingId}\``;
}

/** 入会确认卡 */
export function buildMeetingJoinCard(state: MeetingState, note?: string) {
  const elements = [md(`✅ 机器人已加入会议。\n${meetingLine(state)}`)];
  if (note) elements.push(md(note));
  elements.push(md("会中发言：`/meeting say <文本>`｜看事件：`/meeting events`｜离会：`/meeting leave`"));
  return card("green", "🎥 已加入会议", elements);
}

/** 会中消息回执卡 */
export function buildMeetingMessageCard(state: MeetingState, text: string, uuid?: string) {
  const elements = [
    md(`💬 已在会中发送：\n> ${text.replace(/\n/g, "\n> ")}`),
    md(`会议号：\`${state.meetingNo}\`${uuid ? `｜消息标识：\`${uuid}\`` : ""}`),
  ];
  return card("blue", "💬 会中消息已发送", elements);
}

/** 离会确认卡 */
export function buildMeetingLeaveCard(state: MeetingState, note?: string) {
  const elements = [md(`👋 机器人已离开会议。\n${meetingLine(state)}`)];
  if (note) elements.push(md(note));
  return card("grey", "👋 已离开会议", elements);
}

export type MeetingStatusCardOpts = {
  state?: MeetingState;
  activeMeetings?: VcActiveMeeting[];
  activeError?: MeetingFailure;
  appId?: string;
};

/** 状态卡：bot 本地状态 + 用户活跃会议（查不到时降级，不整卡失败） */
export function buildMeetingStatusCard(opts: MeetingStatusCardOpts) {
  const elements: any[] = [];
  if (opts.state) {
    elements.push(md(`🟢 机器人**正在会议中**（发起人 owner 可操作）。\n${meetingLine(opts.state)}`));
  } else {
    elements.push(md("⚪ 机器人当前**不在任何会议中**。用 `/meeting join <会议号>` 入会。"));
  }
  elements.push({ tag: "hr" });
  if (opts.activeMeetings && opts.activeMeetings.length) {
    const lines = opts.activeMeetings.map((m) => `- ${m.meeting_title || "(无标题)"}｜会议号 \`${m.meeting_no ?? "?"}\`｜ID \`${m.meeting_id ?? "?"}\``);
    elements.push(md(`**你当前活跃的会议**（${opts.activeMeetings.length}）：\n${lines.join("\n")}`));
  } else if (opts.activeMeetings) {
    elements.push(md("**你当前活跃的会议**：无（或查询为空）。"));
  } else if (opts.activeError) {
    elements.push(md(`⚠️ 无法查询你的活跃会议（${opts.activeError.kind}）：${opts.activeError.msg || "未知错误"}\n仅显示机器人本地状态。`));
    if (opts.activeError.kind === "scope") {
      elements.push({ tag: "action", actions: [linkButton("去授权", meetingAuthUrl(opts.appId, MEETING_SCOPES.join))] });
    } else if (opts.activeError.kind === "gray") {
      elements.push({ tag: "action", actions: [linkButton("申请开通（早鸟群）", MEETING_EARLY_BIRD_URL)] });
    }
  }
  return card(opts.state ? "green" : "grey", "📊 会议状态", elements);
}

/** 把一条会议事件压成一行摘要（按 activity_event_type / items 取关键字段） */
export function summarizeEvent(event: any): string {
  const p = event?.payload ?? {};
  const name = (u: any) => u?.user_name || u?.id || "某人";
  const time = event?.event_time ? new Date(Number(event.event_time) * 1000).toLocaleTimeString("zh-CN", { hour12: false }) : "";
  const prefix = time ? `[${time}] ` : "";
  const joined = p.participant_joined_items;
  if (Array.isArray(joined) && joined.length) return `${prefix}➕ ${joined.map((i: any) => name(i.participant)).join("、")} 加入会议`;
  const left = p.participant_left_items;
  if (Array.isArray(left) && left.length) return `${prefix}➖ ${left.map((i: any) => name(i.participant)).join("、")} 离开会议`;
  const transcript = p.transcript_received_items;
  if (Array.isArray(transcript) && transcript.length) {
    const t = transcript[0];
    return `${prefix}🎙 ${name(t.speaker)}：${(t.text ?? "").slice(0, 80)}`;
  }
  const chat = p.chat_received_items;
  if (Array.isArray(chat) && chat.length) {
    const c = chat[0];
    return `${prefix}💬 ${name(c.operator)}：${(c.content ?? "").slice(0, 80)}`;
  }
  const share = p.magic_share_started_items;
  if (Array.isArray(share) && share.length) return `${prefix}📤 ${name(share[0].operator)} 开始共享 ${share[0].share_doc?.title ?? ""}`;
  const shareEnd = p.magic_share_ended_items;
  if (Array.isArray(shareEnd) && shareEnd.length) return `${prefix}📥 ${name(shareEnd[0].operator)} 结束共享`;
  const type = p.activity_event_type || event?.event_type || "event";
  return `${prefix}${type}`;
}

/** 最近会议事件卡 */
export function buildMeetingEventsCard(events: any[], state: MeetingState, windowMinutes: number) {
  const elements: any[] = [md(`会议号：\`${state.meetingNo}\`｜最近 ${windowMinutes} 分钟事件（${events.length} 条）`)];
  if (!events.length) {
    elements.push(md("（这段时间内没有新事件。会议刚开始或无人发言/操作时为空属正常。）"));
  } else {
    const lines = events.slice(0, 30).map((e) => `- ${summarizeEvent(e)}`);
    elements.push(md(lines.join("\n")));
    if (events.length > 30) elements.push(md(`…另有 ${events.length - 30} 条未展示。`));
  }
  elements.push(md("刷新：再发 `/meeting events`｜离会：`/meeting leave`"));
  return card("blue", "📋 最近会议事件", elements);
}

const OPERATION_LABEL: Record<string, string> = {
  join: "入会", leave: "离会", say: "发送会中消息", events: "查询会议事件", status: "查询活跃会议",
};

export type MeetingFailureCardOpts = {
  appId?: string;
  operation: string;
  /** 错误未点名 scope 时的兜底（按操作给对应权限） */
  fallbackScopes?: string[];
};

/** 失败指引卡：按 kind 给可行动的修复路径（去授权 / 申请开通 / 会议侧开关 / 原始错误） */
export function buildMeetingFailureCard(failure: MeetingFailure, opts: MeetingFailureCardOpts) {
  const op = OPERATION_LABEL[opts.operation] ?? opts.operation;
  const raw = failure.msg ? `**原始错误**：${failure.msg}${failure.code !== undefined ? `（code=${failure.code}）` : ""}` : "";

  if (failure.kind === "scope") {
    const scopes = failure.scopes.length ? failure.scopes : (opts.fallbackScopes ?? [MEETING_SCOPES.join]);
    const scopeText = scopes.map((s) => `\`${s}\``).join("、");
    const elements = [
      md(`**${op}**需要应用身份权限，当前未开通。`),
      md(`**需要开通**：${scopeText}`),
      { tag: "action", actions: [linkButton("去授权", meetingAuthUrl(opts.appId, scopes[0]))] },
      md("开通后需**创建并发布应用版本**才生效；数据范围选「按条件筛选：会议的归属者 包含 与应用的可用范围一致」。"),
    ];
    if (raw) elements.push(md(raw));
    return card("orange", "🔑 缺少会议权限，请授权", elements);
  }

  if (failure.kind === "gray") {
    const elements = [
      md(`**${op}**所用的「智能体入离会」能力处于飞书**灰度/内测**，当前应用/租户尚未进入白名单。`),
      md("开通路径：加入早鸟群确认内测权限，或联系飞书技术支持确认可用范围。"),
      { tag: "action", actions: [linkButton("申请开通（早鸟群）", MEETING_EARLY_BIRD_URL), linkButton("技术支持", MEETING_SUPPORT_URL)] },
      md(`即使开通权限，仍可能需灰度白名单（错误码 20017 / ErrNotInGray）。详见 [智能体入会使用指南](${MEETING_GUIDE_URL})。`),
    ];
    if (raw) elements.push(md(raw));
    return card("orange", "🚧 会议能力未开通（灰度/内测）", elements);
  }

  if (failure.kind === "meeting-side") {
    const elements = [
      md(`**${op}**被会议侧设置拦住：当前会议未允许智能体接入。`),
      md("请由**会议主持人**在会议中依次开启：\n1. 开启 **AI 总结**；\n2. 点 **安全** → 勾选 **允许智能体加入会议**。\n（该设置按会议生效；客户端需 ≥7.68。）"),
    ];
    if (raw) elements.push(md(raw));
    return card("orange", "⚠️ 会议未允许智能体加入", elements);
  }

  if (failure.kind === "password") {
    const elements = [md(`**${op}**需要会议密码：\`/meeting join <会议号> <密码>\`。请向会议组织者确认密码后重试。`)];
    if (raw) elements.push(md(raw));
    return card("orange", "🔒 会议需要密码", elements);
  }

  if (failure.kind === "not-in-meeting") {
    const elements = [md(`机器人/用户当前不在该会议中。先用 \`/meeting join <会议号>\` 入会，再执行${op}。`)];
    if (raw) elements.push(md(raw));
    return card("orange", "ℹ️ 不在会议中", elements);
  }

  const generic: Record<string, { title: string; tip: string }> = {
    "not-found": { title: "❓ 会议不存在或已结束", tip: "请核对会议号是否正确、未过期，且会议仍在进行中。" },
    locked: { title: "🔒 会议已锁定", tip: "请联系主持人解锁会议或允许机器人加入后重试。" },
    "not-started": { title: "⏳ 会议尚未开始", tip: "请等待会议开始后再入会，不要对同一会议号高频重试。" },
    busy: { title: "📵 机器人正忙", tip: "机器人可能已在其他通话中，请先 /meeting leave 再重试。" },
    other: { title: "❌ 会议操作失败", tip: `请查看原始错误并对照 [智能体入会使用指南](${MEETING_GUIDE_URL}) 排查。` },
  };
  const g = generic[failure.kind] ?? generic.other;
  const elements: any[] = [md(`**${op}**失败：${g.tip}`)];
  if (raw) elements.push(md(raw));
  elements.push({ tag: "action", actions: [linkButton("查看入会指南", MEETING_GUIDE_URL)] });
  return card(failure.kind === "other" ? "red" : "orange", g.title, elements);
}