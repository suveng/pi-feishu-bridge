/**
 * WS 连接状态快照与展示格式化。
 * 形状与 @larksuiteoapi/node-sdk 的 WSConnectionStatus 结构一致（lockfile 已锁 1.74.0），
 * 独立定义让 message-handler / 状态栏不必引入 SDK 类型，也方便测试构造。
 */
export type WsConnectionState = "idle" | "connecting" | "connected" | "reconnecting" | "failed";

export type WsConnectionStatus = {
  state: WsConnectionState;
  /** 最近一次 tryConnect 的毫秒时间戳 */
  lastConnectTime?: number;
  /** 下一次计划重连的毫秒时间戳（仅在等待重连时有） */
  nextConnectTime?: number;
  /** 当前重连循环里的连续重连次数；连接成功后归零 */
  reconnectAttempts: number;
};

const STATE_LABELS: Record<WsConnectionState, string> = {
  idle: "空闲(idle)",
  connecting: "连接中(connecting)",
  connected: "已连接(connected)",
  reconnecting: "重连中(reconnecting)",
  failed: "连接失败(failed)",
};

function formatTime(ms: number): string {
  return new Date(ms).toLocaleTimeString("zh-CN", { hour12: false });
}

/** 把连接状态压成一行中文，供 /status 展示；未启动时返回「未启动」。 */
export function formatWsConnectionStatus(status: WsConnectionStatus | undefined): string {
  if (!status) return "未启动";
  const parts = [STATE_LABELS[status.state] ?? status.state];
  if (status.reconnectAttempts > 0) parts.push(`重连次数 ${status.reconnectAttempts}`);
  if (status.lastConnectTime) parts.push(`上次连接 ${formatTime(status.lastConnectTime)}`);
  if (status.nextConnectTime) parts.push(`下次重连 ${formatTime(status.nextConnectTime)}`);
  return parts.join("，");
}
