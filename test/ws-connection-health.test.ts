/**
 * WS 连接健康度接线的用例（不联网：假 lark / 假 wsClient / 假 transport）。
 * 覆盖：
 * 1. WSClient 构造参数：四个生命周期回调 + 握手超时/存活看门狗默认值与配置覆盖；
 * 2. onError 终态失败后 isRunning() 不再假装「运行中」，onReady/onReconnected 恢复；
 * 3. getWsConnectionStatus() 透传 SDK 快照，未启动/异常时安全返回 undefined；
 * 4. /status 回复里带「连接」行（formatWsConnectionStatus + handler 集成）；
 * 5. config.pi.json / 环境变量对 wsHandshakeTimeoutMs / wsPingTimeoutSec 的解析与非法值兜底；
 * 6. 审查回归（M1/M2/L1）：状态栏判定顺序、stop 用 close({force}) 真关连接、
 *    onReady 清终态失败标记、connected/failed 态不展示 stale nextConnectTime。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatWsConnectionStatus, resolveInProcessStatus } from "../src/feishu/ws-status.ts";

// ROOT_DIR 在 config.ts 加载时定死：先把数据目录指到临时目录再动态 import，
// debugLog / 去重落盘都不碰真实工作区。
const dataDir = mkdtempSync(join(tmpdir(), "feishu-ws-health-"));
process.env.FEISHU_DATA_DIR = dataDir;
const { FeishuTransport } = await import("../src/feishu/transport.ts");
const { loadBaseConfig, setRuntimeSource, PI_SOURCE } = await import("../src/feishu/config.ts");
const { FeishuMessageHandler } = await import("../src/feishu/message-handler.ts");

test.after(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

const fakeLark = { LoggerLevel: { error: 1 } };

/** 避开真实网络初始化：只造 buildWsClientParams / isRunning / stop 需要的字段 */
function makeTransport(config: Record<string, unknown> = {}): any {
  const t = Object.create(FeishuTransport.prototype);
  t.config = { appId: "cli_test", appSecret: "secret", domain: "feishu", ...config };
  t.running = true;
  t.wsFailed = false;
  return t;
}

function logLines(): Array<{ event: string; details?: Record<string, unknown> }> {
  try {
    return readFileSync(join(dataDir, "debug.pi.log"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

test("WSClient 构造参数：默认握手超时 15s、看门狗 90s，四个回调齐全", () => {
  const t = makeTransport();
  const params = t.buildWsClientParams(fakeLark, "https://open.feishu.cn");
  assert.equal(params.appId, "cli_test");
  assert.equal(params.appSecret, "secret");
  assert.equal(params.domain, "https://open.feishu.cn");
  assert.equal(params.loggerLevel, fakeLark.LoggerLevel.error);
  assert.equal(params.handshakeTimeoutMs, 15_000);
  assert.equal(params.wsConfig.pingTimeout, 90);
  for (const key of ["onReady", "onError", "onReconnecting", "onReconnected"]) {
    assert.equal(typeof params[key], "function", `${key} 必须是函数`);
  }
});

test("WSClient 构造参数：config 里的 wsHandshakeTimeoutMs / wsPingTimeoutSec 覆盖默认值", () => {
  const t = makeTransport({ wsHandshakeTimeoutMs: 5_000, wsPingTimeoutSec: 30 });
  const params = t.buildWsClientParams(fakeLark, "d");
  assert.equal(params.handshakeTimeoutMs, 5_000);
  assert.equal(params.wsConfig.pingTimeout, 30);
});

test("生命周期回调：事件落 debugLog，onError 后 isRunning=false，onReconnected 恢复", () => {
  const t = makeTransport();
  const params = t.buildWsClientParams(fakeLark, "d");

  params.onReady();
  assert.equal(t.isRunning(), true);
  assert.ok(logLines().some((l) => l.event === "feishu.ws.ready"));

  // 重连中是 transient：仍算运行中（消息发送走重试），只记日志
  params.onReconnecting();
  assert.equal(t.isRunning(), true);
  assert.ok(logLines().some((l) => l.event === "feishu.ws.reconnecting"));

  // 终态失败：isRunning 必须立刻反映断连，而不是静默 staying running
  params.onError(new Error("reconnect retries exhausted"));
  assert.equal(t.isRunning(), false);
  const errLine = logLines().find((l) => l.event === "feishu.ws.error");
  assert.ok(errLine, "onError 必须落 feishu.ws.error 日志");
  assert.match(String(errLine!.details?.error), /reconnect retries exhausted/);

  params.onReconnected();
  assert.equal(t.isRunning(), true);
  assert.ok(logLines().some((l) => l.event === "feishu.ws.reconnected"));
});

test("stop() 清掉终态失败标记，下次 start 不受上一轮失败影响", async () => {
  const t = makeTransport();
  const params = t.buildWsClientParams(fakeLark, "d");
  params.onError(new Error("boom"));
  assert.equal(t.isRunning(), false);
  await t.stop();
  assert.equal(t.running, false);
  assert.equal(t.wsFailed, false);
});

test("onError 之后 onReady 也能清掉终态失败标记（首连成功路径）", () => {
  const t = makeTransport();
  const params = t.buildWsClientParams(fakeLark, "d");
  params.onError(new Error("terminal"));
  assert.equal(t.isRunning(), false);
  params.onReady();
  assert.equal(t.isRunning(), true, "onReady 必须清 wsFailed，不能只靠 onReconnected");
});

test("stop() 用 close({force:true}) 真关 WSClient 并置空，不再返回旧 connected 快照", async () => {
  const t = makeTransport();
  const closes: unknown[] = [];
  t.wsClient = {
    close: (args: unknown) => { closes.push(args); },
    getConnectionStatus: () => ({ state: "connected", reconnectAttempts: 0 }),
  };
  assert.equal(t.getWsConnectionStatus()?.state, "connected");
  await t.stop();
  assert.deepEqual(closes, [{ force: true }], "SDK 没有 stop()，必须调 close({force:true})");
  assert.equal(t.wsClient, undefined);
  assert.equal(t.getWsConnectionStatus(), undefined, "stop 后不得再返回旧 client 的 connected 快照");
});

test("状态栏判定顺序：wsState 先于 isRunning，重连中不得谎报已连接（M1）", () => {
  // 重连/初连中 running=true && wsFailed=false，isRunning 恒 true：
  // 若先判 isRunning 会短路返回 connected，这两条断言必红。
  assert.equal(resolveInProcessStatus("reconnecting", true), "connecting");
  assert.equal(resolveInProcessStatus("connecting", true), "connecting");
  assert.equal(resolveInProcessStatus("failed", true), "disconnected");
  assert.equal(resolveInProcessStatus("connected", true), "connected");
  // 无 wsState 时回落 isRunning；两者都无结论时返回 undefined 交给网关锁
  assert.equal(resolveInProcessStatus(undefined, true), "connected");
  assert.equal(resolveInProcessStatus(undefined, false), undefined);
  assert.equal(resolveInProcessStatus("idle", false), undefined);
});

test("getWsConnectionStatus：透传 SDK 快照；未启动/抛错时返回 undefined", () => {
  const t = makeTransport();
  assert.equal(t.getWsConnectionStatus(), undefined);

  const snapshot = { state: "reconnecting", lastConnectTime: 1700000000000, nextConnectTime: 1700000030000, reconnectAttempts: 3 };
  t.wsClient = { getConnectionStatus: () => snapshot };
  assert.deepEqual(t.getWsConnectionStatus(), snapshot);

  t.wsClient = { getConnectionStatus: () => { throw new Error("sdk too old"); } };
  assert.equal(t.getWsConnectionStatus(), undefined);
});

test("formatWsConnectionStatus：状态中文化，重连次数/时间点按需展示", () => {
  assert.equal(formatWsConnectionStatus(undefined), "未启动");
  assert.match(formatWsConnectionStatus({ state: "connected", reconnectAttempts: 0 }), /已连接/);
  assert.match(formatWsConnectionStatus({ state: "failed", reconnectAttempts: 5 }), /连接失败/);
  const line = formatWsConnectionStatus({
    state: "reconnecting",
    reconnectAttempts: 3,
    lastConnectTime: 1700000000000,
    nextConnectTime: 1700000030000,
  });
  assert.match(line, /重连中/);
  assert.match(line, /重连次数 3/);
  assert.match(line, /上次连接/);
  assert.match(line, /下次重连/);
  // 正常连接不啰嗦：无重连、无计划重连时不带这些字段
  const clean = formatWsConnectionStatus({ state: "connected", reconnectAttempts: 0, lastConnectTime: 1700000000000 });
  assert.doesNotMatch(clean, /重连次数/);
  assert.doesNotMatch(clean, /下次重连/);
});

test("connected/failed 态带 stale nextConnectTime 时不展示「下次重连」（L1）", () => {
  // SDK 重连成功/重试耗尽后不清 nextConnectTime：只有 reconnecting 态才该渲染它
  const stale = 1700000030000;
  const connected = formatWsConnectionStatus({ state: "connected", reconnectAttempts: 0, lastConnectTime: 1700000000000, nextConnectTime: stale });
  assert.doesNotMatch(connected, /下次重连/);
  const failed = formatWsConnectionStatus({ state: "failed", reconnectAttempts: 5, nextConnectTime: stale });
  assert.doesNotMatch(failed, /下次重连/);
  const reconnecting = formatWsConnectionStatus({ state: "reconnecting", reconnectAttempts: 2, nextConnectTime: stale });
  assert.match(reconnecting, /下次重连/);
});

test("/status 回复带「连接」行（handler 集成，假 transport/会话）", async () => {
  const replies: string[] = [];
  const transport = {
    getBotOpenId: () => "ou_bot",
    replyText: async (_id: string, text: string) => { replies.push(text); },
    settleReaction: async () => undefined,
    getWsConnectionStatus: () => ({ state: "reconnecting", reconnectAttempts: 2, nextConnectTime: 1700000030000 }),
  };
  const conversations = {
    getStatus: () => ({ cwd: "/tmp/ws", hasActiveRun: false }),
    getContextStatus: async () => undefined,
    getActualModel: async () => "test-model",
    getThinkingStatus: async () => ({ available: false }),
  };
  const handler = new FeishuMessageHandler(conversations as any, () => transport as any);
  await handler.handle({
    messageId: "om_ws_status_1",
    chatId: "oc_test",
    chatType: "p2p",
    chatMode: "p2p",
    senderOpenId: "ou_user",
    msgType: "text",
    content: JSON.stringify({ text: "/status" }),
  } as any);
  assert.equal(replies.length, 1);
  assert.match(replies[0], /连接: 重连中/);
  assert.match(replies[0], /重连次数 2/);
});

test("/status 兼容没有 getWsConnectionStatus 的旧假 transport：显示「未启动」", async () => {
  const replies: string[] = [];
  const transport = {
    getBotOpenId: () => "ou_bot",
    replyText: async (_id: string, text: string) => { replies.push(text); },
    settleReaction: async () => undefined,
  };
  const conversations = {
    getStatus: () => ({ cwd: "/tmp/ws", hasActiveRun: false }),
    getContextStatus: async () => undefined,
    getActualModel: async () => "test-model",
    getThinkingStatus: async () => ({ available: false }),
  };
  const handler = new FeishuMessageHandler(conversations as any, () => transport as any);
  await handler.handle({
    messageId: "om_ws_status_2",
    chatId: "oc_test",
    chatType: "p2p",
    chatMode: "p2p",
    senderOpenId: "ou_user",
    msgType: "text",
    content: JSON.stringify({ text: "/status" }),
  } as any);
  assert.equal(replies.length, 1);
  assert.match(replies[0], /连接: 未启动/);
});

/** 在临时实例目录里写一份 config.pi.json，并让配置读取指向它 */
function withConfig(raw: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), "feishu-ws-cfg-"));
  const configPath = join(dir, "config.pi.json");
  writeFileSync(configPath, JSON.stringify({ appId: "cli_test", appSecret: "s", ...raw }));
  setRuntimeSource({ ...PI_SOURCE, configPath });
  try {
    return loadBaseConfig();
  } finally {
    setRuntimeSource(PI_SOURCE);
    rmSync(dir, { recursive: true, force: true });
  }
}

test("config.pi.json：wsHandshakeTimeoutMs / wsPingTimeoutSec 被读取", () => {
  const cfg = withConfig({ wsHandshakeTimeoutMs: 20_000, wsPingTimeoutSec: 45 });
  assert.equal(cfg?.wsHandshakeTimeoutMs, 20_000);
  assert.equal(cfg?.wsPingTimeoutSec, 45);
});

test("config.pi.json：非法值（0/负数/字符串）回落默认 15000/90", () => {
  const cfg = withConfig({ wsHandshakeTimeoutMs: 0, wsPingTimeoutSec: -5 });
  assert.equal(cfg?.wsHandshakeTimeoutMs, 15_000);
  assert.equal(cfg?.wsPingTimeoutSec, 90);
  const cfg2 = withConfig({ wsHandshakeTimeoutMs: "abc", wsPingTimeoutSec: "xyz" });
  assert.equal(cfg2?.wsHandshakeTimeoutMs, 15_000);
  assert.equal(cfg2?.wsPingTimeoutSec, 90);
});

test("环境变量 FEISHU_WS_HANDSHAKE_TIMEOUT_MS / FEISHU_WS_PING_TIMEOUT_SEC 覆盖默认", () => {
  const keys = ["FEISHU_APP_ID", "FEISHU_APP_SECRET", "FEISHU_WS_HANDSHAKE_TIMEOUT_MS", "FEISHU_WS_PING_TIMEOUT_SEC"] as const;
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  try {
    process.env.FEISHU_APP_ID = "cli_env";
    process.env.FEISHU_APP_SECRET = "s";
    process.env.FEISHU_WS_HANDSHAKE_TIMEOUT_MS = "8000";
    process.env.FEISHU_WS_PING_TIMEOUT_SEC = "120";
    const cfg = loadBaseConfig();
    assert.equal(cfg?.wsHandshakeTimeoutMs, 8_000);
    assert.equal(cfg?.wsPingTimeoutSec, 120);
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});
