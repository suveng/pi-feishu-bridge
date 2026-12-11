/**
 * 会议机器人（/meeting）编排层：命令 → 安全门 → vc API → 卡片/状态。
 *
 * 安全口径（PR #9/#11/#13 的 fail-closed 门，改动必跑必红自检）：
 * - 仅私聊（msg.chatType !== "p2p" 一律拒绝）；发送者身份缺失一律拒绝；
 * - owner 门：会议状态属于发起入会的私聊用户（state.ownerOpenId），非 owner 拒绝；
 * - 绝不并发双入会：state 已存在 → 拒绝；在途锁 joinInFlight 同步检查+置位串行化；
 * - 所有 vc 调用失败 → classifyMeetingFailure → 指引卡（缺权限/灰度/会议侧），
 *   绝不假装成功、不静默重试。状态落盘（meeting.pi.json），重启后 leave/status 可恢复。
 *
 * 能力门（Phase-0）：入离会/会中消息处于灰度，本租户未开通 vc 权限；未开通时
 * 各命令回「去授权/申请开通」指引卡（这本身即「能用的部分」），开通后同一套命令真实生效。
 */
import { debugLog } from "./debug.ts";
import {
  MEETING_SCOPES,
  MEETING_USAGE,
  classifyMeetingFailure,
  isValidMeetingNo,
  parseMeetingCommand,
  type MeetingCommand,
  type MeetingState,
} from "./meeting.ts";
import {
  buildMeetingEventsCard,
  buildMeetingFailureCard,
  buildMeetingJoinCard,
  buildMeetingLeaveCard,
  buildMeetingMessageCard,
  buildMeetingStatusCard,
} from "./meeting-cards.ts";
import type { MeetingVcApi } from "./meeting-api.ts";
import type { MeetingStore } from "./meeting-store.ts";
import type { FeishuConfig, FeishuMessage } from "./types.ts";

/** 只依赖 transport 的回卡/回文本能力，便于单测注入 fake */
export type MeetingTransport = {
  replyCard(messageId: string, card: object): Promise<unknown>;
  replyText(messageId: string, text: string): Promise<unknown>;
};

export type MeetingServiceDeps = {
  getTransport: () => MeetingTransport | undefined;
  getConfig: () => FeishuConfig | undefined;
  getVcApi: () => MeetingVcApi | undefined;
  store: MeetingStore;
  now?: () => number;
};

/** 最近事件窗口（分钟）：/meeting events 用 start_time 取这段时间的事件 */
const EVENTS_WINDOW_MINUTES = 15;

function errMsg(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class FeishuMeetingService {
  private readonly deps: MeetingServiceDeps;
  private readonly now: () => number;
  /** 入会在途锁：同步检查+置位，串行化并发 join（双击/连发绝不双入会） */
  private joinInFlight = false;

  constructor(deps: MeetingServiceDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
  }

  /** 处理 /meeting 及子命令；返回 true 表示已消费这条消息（不再交给 LLM） */
  async handleCommand(msg: FeishuMessage, rawArgs: string): Promise<boolean> {
    const transport = this.deps.getTransport();
    if (!transport) return true;

    // 私聊门（fail-closed）：会议操作影响真实参会人，群聊一律拒绝
    if (msg.chatType !== "p2p") {
      await transport.replyText(msg.messageId, "/meeting 仅支持在与机器人的私聊中使用（会议操作影响真实参会人，不外泄到群）。");
      return true;
    }
    const sender = String(msg.senderOpenId ?? "").trim();
    if (!sender) {
      await transport.replyText(msg.messageId, "无法确认发送者身份，已拒绝执行（fail-closed）。");
      return true;
    }

    const cmd = parseMeetingCommand(rawArgs);
    const state = this.deps.store.get();
    // owner 门（fail-closed）：已有会议状态时仅发起人可操作
    if (state && state.ownerOpenId !== sender) {
      await transport.replyText(msg.messageId, "该会议会话仅发起人（owner）可操作：你的身份与发起人不一致，已拒绝。");
      return true;
    }

    try {
      switch (cmd.kind) {
        case "join": return await this.join(msg, sender, cmd, state);
        case "leave": return await this.leave(msg, state);
        case "say": return await this.say(msg, cmd, state);
        case "status": return await this.status(msg, sender, state);
        case "events": return await this.events(msg, state);
        default:
          await transport.replyText(msg.messageId, MEETING_USAGE);
          return true;
      }
    } catch (error) {
      debugLog("feishu.meeting.command_failed", { kind: cmd.kind, error: errMsg(error) });
      await transport.replyText(msg.messageId, `❌ 会议操作出错：${errMsg(error)}`);
      return true;
    }
  }

  /* ---------------- 子命令 ---------------- */

  private async join(msg: FeishuMessage, sender: string, cmd: Extract<MeetingCommand, { kind: "join" }>, state?: MeetingState): Promise<boolean> {
    const transport = this.deps.getTransport()!;
    if (state) {
      await transport.replyText(msg.messageId, `机器人已在会议中（会议号 ${state.meetingNo}）。请先 /meeting leave 再入会，绝不并发双入会。`);
      return true;
    }
    if (!isValidMeetingNo(cmd.meetingNo)) {
      await transport.replyText(msg.messageId, "会议号格式不正确：请提供 6~12 位数字会议号（通常 9 位），例如 /meeting join 123456789。");
      return true;
    }
    // 在途锁：同步检查+置位（与 state 检查之间无 await），并发双 join 只放行一个
    if (this.joinInFlight) {
      await transport.replyText(msg.messageId, "正在入会中，请勿重复发送 /meeting join。");
      return true;
    }
    this.joinInFlight = true;
    try {
      const vc = this.deps.getVcApi();
      if (!vc) {
        await transport.replyText(msg.messageId, "飞书连接未启动或未配置，无法入会。请先 /feishu setup 并启动桥接。");
        return true;
      }
      const res = await vc.join({
        join_type: 1,
        join_identify: { meeting_no: cmd.meetingNo },
        ...(cmd.password ? { password: cmd.password } : {}),
      });
      const meetingId = res.data?.meeting?.id;
      if ((res.code ?? 0) !== 0 || !meetingId) {
        await this.replyFailure(msg, res, "join", [MEETING_SCOPES.join]);
        return true;
      }
      const meeting = res.data!.meeting!;
      const saved = this.deps.store.save({
        version: 1,
        ownerOpenId: sender,
        chatId: msg.chatId,
        meetingId,
        meetingNo: meeting.meeting_no ?? cmd.meetingNo,
        topic: meeting.topic,
        joinedAt: this.now(),
        updatedAt: this.now(),
      });
      debugLog("feishu.meeting.joined", { meetingId, meetingNo: saved.meetingNo, owner: sender });
      await transport.replyCard(msg.messageId, buildMeetingJoinCard(saved));
      return true;
    } finally {
      this.joinInFlight = false;
    }
  }

  private async leave(msg: FeishuMessage, state?: MeetingState): Promise<boolean> {
    const transport = this.deps.getTransport()!;
    if (!state) {
      await transport.replyText(msg.messageId, "机器人当前不在会议中，无需离会。");
      return true;
    }
    const vc = this.deps.getVcApi();
    if (!vc) {
      await transport.replyText(msg.messageId, "飞书连接未启动或未配置，无法离会。");
      return true;
    }
    const res = await vc.leave({ meeting_id: state.meetingId });
    if ((res.code ?? 0) !== 0) {
      const failure = classifyMeetingFailure(res);
      // bot 已不在会（如会议已结束）：清理本地状态，按已离会回执，不残留僵尸状态
      if (failure.kind === "not-in-meeting") {
        this.deps.store.clear();
        await transport.replyCard(msg.messageId, buildMeetingLeaveCard(state, "机器人已不在会议中（可能会议已结束），本地状态已清理。"));
        return true;
      }
      await this.replyFailure(msg, res, "leave", [MEETING_SCOPES.join]);
      return true;
    }
    this.deps.store.clear();
    debugLog("feishu.meeting.left", { meetingId: state.meetingId });
    await transport.replyCard(msg.messageId, buildMeetingLeaveCard(state));
    return true;
  }

  private async say(msg: FeishuMessage, cmd: Extract<MeetingCommand, { kind: "say" }>, state?: MeetingState): Promise<boolean> {
    const transport = this.deps.getTransport()!;
    if (!state) {
      await transport.replyText(msg.messageId, "机器人不在会议中，请先 /meeting join <会议号> 再发言。");
      return true;
    }
    if (!cmd.text.trim()) {
      await transport.replyText(msg.messageId, "请提供要发送的内容：/meeting say <文本>。");
      return true;
    }
    const vc = this.deps.getVcApi();
    if (!vc) {
      await transport.replyText(msg.messageId, "飞书连接未启动或未配置，无法发送会中消息。");
      return true;
    }
    const res = await vc.message({ meeting_id: state.meetingId, msg_type: "text", content: cmd.text });
    if ((res.code ?? 0) !== 0) {
      await this.replyFailure(msg, res, "say", [MEETING_SCOPES.message, MEETING_SCOPES.join]);
      return true;
    }
    debugLog("feishu.meeting.message_sent", { meetingId: state.meetingId, uuid: res.data?.uuid });
    await transport.replyCard(msg.messageId, buildMeetingMessageCard(state, cmd.text, res.data?.uuid));
    return true;
  }

  private async status(msg: FeishuMessage, sender: string, state?: MeetingState): Promise<boolean> {
    const transport = this.deps.getTransport()!;
    const vc = this.deps.getVcApi();
    let activeMeetings: { meeting_no?: string; meeting_id?: string; meeting_title?: string }[] | undefined;
    let activeError: ReturnType<typeof classifyMeetingFailure> | undefined;
    if (vc) {
      const res = await vc.userActiveMeeting({ user_id: sender, user_id_type: "open_id" });
      if ((res.code ?? 0) === 0) activeMeetings = res.data?.meetings ?? [];
      else activeError = classifyMeetingFailure(res);
    }
    await transport.replyCard(msg.messageId, buildMeetingStatusCard({
      state,
      activeMeetings,
      activeError,
      appId: this.deps.getConfig()?.appId,
    }));
    return true;
  }

  private async events(msg: FeishuMessage, state?: MeetingState): Promise<boolean> {
    const transport = this.deps.getTransport()!;
    if (!state) {
      await transport.replyText(msg.messageId, "机器人不在会议中，请先 /meeting join <会议号> 再查事件。");
      return true;
    }
    const vc = this.deps.getVcApi();
    if (!vc) {
      await transport.replyText(msg.messageId, "飞书连接未启动或未配置，无法查询会议事件。");
      return true;
    }
    const startTime = String(Math.floor((this.now() - EVENTS_WINDOW_MINUTES * 60_000) / 1000));
    const res = await vc.events({ meeting_id: state.meetingId, start_time: startTime, page_size: 50 });
    if ((res.code ?? 0) !== 0) {
      await this.replyFailure(msg, res, "events", [MEETING_SCOPES.join, MEETING_SCOPES.event]);
      return true;
    }
    const events = res.data?.events ?? [];
    debugLog("feishu.meeting.events", { meetingId: state.meetingId, count: events.length });
    await transport.replyCard(msg.messageId, buildMeetingEventsCard(events, state, EVENTS_WINDOW_MINUTES));
    return true;
  }

  /** 统一失败回执：分类 → 指引卡（fail-closed，绝不假装成功） */
  private async replyFailure(msg: FeishuMessage, res: { code?: number; msg?: string }, operation: string, fallbackScopes: string[]): Promise<void> {
    const transport = this.deps.getTransport()!;
    const failure = classifyMeetingFailure(res);
    debugLog("feishu.meeting.failed", { operation, kind: failure.kind, code: res.code });
    await transport.replyCard(msg.messageId, buildMeetingFailureCard(failure, {
      appId: this.deps.getConfig()?.appId,
      operation,
      fallbackScopes,
    }));
  }
}