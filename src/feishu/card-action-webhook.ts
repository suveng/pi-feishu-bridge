import http from "node:http";
import crypto from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { debugLog } from "./debug.ts";
import type { FeishuCardAction, FeishuConfig } from "./types.ts";

/** B4：重放新鲜度窗口默认 5 分钟（合法签名报文超过窗口即拒） */
export const DEFAULT_CARD_ACTION_REPLAY_WINDOW_MS = 5 * 60 * 1000;
/** B4：允许的小幅时钟偏差（回调时间戳略晚于本机时钟时容忍，默认 60 秒） */
export const DEFAULT_CARD_ACTION_CLOCK_SKEW_MS = 60 * 1000;

/**
 * 把不同数量级的时间戳归一成毫秒。字段口径（对照 SDK RequestHandle + 官方文档）：
 * - schema2.0 `header.create_time`：官方文档明确是**微秒级**字符串（如 "1603977298000000"，
 *   https://open.feishu.cn/document/feishu-cards/card-callback-communication）；
 *   SDK parse 后 header 平铺到 data.create_time。历史上也有毫秒口径，按数量级兼容。
 * - 旧版平铺回调：body 里**没有**时间戳字段（旧版回调结构文档只有 open_id/action 等），
 *   时间戳在 HTTP 头 `x-lark-request-timestamp`（秒级，sha1 签名的拼接项，
 *   SDK checkIsCardEventValidated 的旧版分支用它）。
 * 数量级判定（当前纪元 ~1.7e12 ms）：≥1e14 微秒（16 位）、≥1e11 毫秒（13 位）、
 * ≥1e8 秒（10 位）；再小不是合法纪元时间戳，返回 undefined。
 */
export function normalizeTimestampMs(raw: unknown): number | undefined {
  const n = typeof raw === "number"
    ? raw
    : typeof raw === "string" && raw.trim() !== ""
      ? Number(raw.trim())
      : NaN;
  if (!Number.isFinite(n) || n <= 0) return undefined;
  if (n >= 1e14) return Math.floor(n / 1000); // 微秒
  if (n >= 1e11) return Math.floor(n); // 毫秒
  if (n >= 1e8) return Math.floor(n * 1000); // 秒
  return undefined;
}

/** 新鲜度判定结果（扁平形状：本仓 tsconfig strict=false，可辨识联合的窄化不可靠） */
export type FreshnessVerdict = {
  ok: boolean;
  timestampMs?: number;
  reason?: "missing-timestamp" | "stale" | "future";
  detail?: string;
};

/**
 * B4 新鲜度判定（纯函数，可单测）。SDK 1.77 的 RequestHandle 仍只验签名/令牌、
 * 不验时间戳新鲜度，这里在包装层补上：
 * - schema2.0：取平铺后的 data.create_time（兼容未 parse 的 header.create_time）；
 * - 旧版平铺：取 HTTP 头 x-lark-request-timestamp（经 AsyncLocalStorage 传入）；
 * - requireTimestamp=true（配置了校验凭据的 schema2.0）时缺时间戳 fail-closed；
 * - 超过 windowMs 的旧报文、超出 skewMs 的未来报文一律拒绝。
 */
export function checkCardActionFreshness(opts: {
  data: any;
  headers?: Record<string, unknown>;
  nowMs: number;
  windowMs: number;
  skewMs: number;
  requireTimestamp: boolean;
}): FreshnessVerdict {
  const isSchema2 = Boolean(opts.data) && typeof opts.data === "object" && "schema" in opts.data;
  const rawTs = isSchema2
    ? (opts.data.create_time ?? opts.data.header?.create_time)
    : opts.headers?.["x-lark-request-timestamp"];
  const timestampMs = normalizeTimestampMs(rawTs);
  if (timestampMs === undefined) {
    if (opts.requireTimestamp) {
      return { ok: false, reason: "missing-timestamp", detail: "schema2.0 回调缺 header.create_time（配置了校验凭据时 fail-closed）" };
    }
    // 无凭据的未校验模式 / 只配 encryptKey 的无签名旧版平铺（PR #9 已知局限）：
    // 没有时间戳来源，保持既有行为，不做新鲜度判定。
    return { ok: true };
  }
  const ageMs = opts.nowMs - timestampMs;
  if (ageMs > opts.windowMs) {
    return { ok: false, reason: "stale", detail: `回调时间戳已过期 ${Math.round(ageMs / 1000)}s（窗口 ${Math.round(opts.windowMs / 1000)}s），疑似重放` };
  }
  if (-ageMs > opts.skewMs) {
    return { ok: false, reason: "future", detail: `回调时间戳超前本机时钟 ${Math.round(-ageMs / 1000)}s（容忍 ${Math.round(opts.skewMs / 1000)}s）` };
  }
  return { ok: true, timestampMs };
}

/**
 * B4 常量时间令牌比对：先比长度（timingSafeEqual 长度不等会抛错），
 * 等长再走 crypto.timingSafeEqual，避免逐字符 === 的时序侧信道。
 */
export function timingSafeTokenEquals(received: string, expected: string): boolean {
  const a = Buffer.from(received, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export class FeishuCardActionWebhook {
  private server: http.Server | undefined;
  private readonly host: string;
  private readonly port: number;
  private readonly path: string;
  private readonly config: FeishuConfig;
  private readonly onCardAction: (action: FeishuCardAction) => Promise<object | undefined | void>;
  /**
   * B4：旧版平铺回调的时间戳只在 HTTP 头里，而 SDK parse 后的 data 不带 headers
   * （adaptDefault 把 headers 挂在原型上，parse 的展开只复制自有属性）。
   * 用 AsyncLocalStorage 把本次请求的 headers 带进 cardHandler 回调，不改 SDK。
   */
  private readonly requestContext = new AsyncLocalStorage<{ headers: http.IncomingHttpHeaders }>();

  constructor(
    config: FeishuConfig,
    onCardAction: (action: FeishuCardAction) => Promise<object | undefined | void>,
  ) {
    this.config = config;
    this.onCardAction = onCardAction;
    this.host = config.cardActionWebhookHost || "0.0.0.0";
    this.port = config.cardActionWebhookPort || 3001;
    this.path = config.cardActionWebhookPath || "/webhook/card";
  }

  isRunning() {
    return Boolean(this.server);
  }

  getEndpointLabel() {
    return `${this.host}:${this.port}${this.path}`;
  }

  async start() {
    if (this.server) return;
    const lark = await import("@larksuiteoapi/node-sdk");
    // 签名校验：verificationToken/encryptKey 来自开发者后台「事件与回调」。
    // 两者都没配时保持旧行为（不校验），但必须把风险说清楚：审批同意/拒绝也走这条通道。
    const verificationToken = this.config.verificationToken?.trim() || undefined;
    const encryptKey = this.config.encryptKey?.trim() || undefined;
    if (!verificationToken && !encryptKey) {
      console.error(
        "[feishu] ⚠️ 卡片回调 webhook 未配置 verificationToken/encryptKey：两种回调格式（旧版平铺 / schema2.0）都不做签名校验，"
        + `能访问 ${this.getEndpointLabel()} 的任何人都可伪造卡片动作（含审批同意/拒绝）。`
        + "建议在 config.pi.json 配置开发者后台「事件与回调」的这两项，或改用 cardActionMode=ws。",
      );
      debugLog("feishu.card.webhook.unverified", { endpoint: this.getEndpointLabel() });
    } else if (!verificationToken && encryptKey) {
      // 只配 encryptKey：schema2.0/加密回调有 SDK 的 sha256 签名校验；但旧版平铺格式
      // 只能由 verificationToken 的 sha1 校验，没有任何已配凭据能验它 —— 保持不校验（已知局限，
      // 拒绝会误伤加密后的旧版回调：SDK 解密后与平铺格式无法区分）。警告必须说清楚。
      console.error(
        "[feishu] ⚠️ 卡片回调 webhook 只配置了 encryptKey：schema2.0/加密回调有签名校验，"
        + "但旧版平铺格式的回调仍不做校验（已知局限）。建议补配 verificationToken 覆盖两种格式。",
      );
      debugLog("feishu.card.webhook.partial_verify", { mode: "encryptKey-only", unprotected: "legacy-flat" });
    }
    // B4：新鲜度窗口/时钟偏差可配（正整数毫秒），缺省 5 分钟 / 60 秒
    const credentialsConfigured = Boolean(verificationToken || encryptKey);
    const windowMs = positiveMsOr(this.config.cardActionReplayWindowMs, DEFAULT_CARD_ACTION_REPLAY_WINDOW_MS);
    const skewMs = positiveMsOr(this.config.cardActionClockSkewMs, DEFAULT_CARD_ACTION_CLOCK_SKEW_MS);
    const dispatcher = new lark.CardActionHandler({ verificationToken, encryptKey, loggerLevel: lark.LoggerLevel.error }, async (data: any) => {
      // M1（PR #9 评审）：SDK 1.77 按 payload 形态路由校验——schema2.0/加密只走 encryptKey 的
      // sha256 检查（未配时直接放行，且从不比对 header.token）。只配 verificationToken 时，
      // 无签名的 schema2.0 回调会被 SDK 放过；这里补一道 header.token 比对
      //（RequestHandle.parse 已把 header.token 平铺到 data.token），不等/缺失一律拒绝。
      // B4：比对改用常量时间 timingSafeEqual（先守长度差），避免时序侧信道。
      if (verificationToken && data && typeof data === "object" && "schema" in data) {
        const token = typeof data.token === "string" ? data.token : "";
        if (!timingSafeTokenEquals(token, verificationToken)) {
          debugLog("feishu.card.webhook.token_mismatch", { hasToken: Boolean(token) });
          return undefined;
        }
      }
      // B4：重放/新鲜度门——SDK 1.77 仍不验时间戳新鲜度，包装层补上。
      // 只在配置了校验凭据时强制：schema2.0 必须带 create_time（缺=fail-closed）；
      // 旧版平铺的时间戳来自签名请求头（配 verificationToken 时缺签名头已被 SDK 拒）；
      // 只配 encryptKey 的无签名旧版平铺保持 PR #9 的已知局限口径（不新增拒绝）。
      if (credentialsConfigured) {
        const isSchema2 = Boolean(data) && typeof data === "object" && "schema" in data;
        const verdict = checkCardActionFreshness({
          data,
          headers: this.requestContext.getStore()?.headers,
          nowMs: Date.now(),
          windowMs,
          skewMs,
          requireTimestamp: isSchema2,
        });
        if (!verdict.ok) {
          debugLog("feishu.card.webhook.replay_rejected", {
            reason: verdict.reason,
            detail: verdict.detail,
            schema2: isSchema2,
            windowMs,
            skewMs,
          });
          return undefined;
        }
      }
      let action;
      try {
        action = normalizeCardAction(data);
      } catch (normalizeError) {
        debugLog("feishu.card.webhook.normalize_failed", {
          error: normalizeError instanceof Error ? normalizeError.message : String(normalizeError),
          keys: Object.keys(data || {}),
        });
        return undefined;
      }
      debugLog("feishu.card.webhook.action", {
        messageId: action.messageId,
        hasValue: Boolean(action.value),
        value: action.value,
        hasFormValue: Boolean(action.formValue),
      });
      try {
        const result = await this.onCardAction(action);
        // Feishu/Lark requires the webhook response body to use the wrapped format:
        //   { "card": { "type": "raw", "data": { ... card JSON ... } } }
        // The Lark SDK's adaptDefault sends the return value as-is, so we wrap here.
        // 审批安全拒绝等场景只回 {toast}：与 WS 路径一致，直接透传不包 card。
        if (result && typeof result === "object" && "toast" in (result as Record<string, unknown>)) {
          return result;
        }
        if (result) {
          return { card: { type: "raw", data: result } };
        }
        return result;
      } catch (handlerError) {
        debugLog("feishu.card.webhook.handler_failed", {
          messageId: action.messageId,
          error: handlerError instanceof Error ? handlerError.message : String(handlerError),
        });
        return undefined;
      }
    });

    this.server = http.createServer();
    const rawHandler = lark.adaptDefault(this.path, dispatcher);
    this.server.on("request", (req, res) => {
      res.setHeader("Content-Type", "application/json");
      // B4：把请求头带进异步上下文，供 cardHandler 里的新鲜度门读取（旧版时间戳只在头里）
      this.requestContext.run({ headers: req.headers }, () => rawHandler(req, res));
    });

    await new Promise<void>((resolve, reject) => {
      const server = this.server!;
      const cleanup = () => {
        server.off("error", onError);
        server.off("listening", onListening);
      };
      const onError = (error: Error) => {
        cleanup();
        reject(error);
      };
      const onListening = () => {
        cleanup();
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(this.port, this.host);
    });

    debugLog("feishu.card.webhook.started", {
      host: this.host,
      port: this.port,
      path: this.path,
    });
  }

  async stop() {
    if (!this.server) return;
    const server = this.server;
    this.server = undefined;
    await new Promise<void>((resolve) => {
      try {
        server.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }
}

function positiveMsOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function normalizeCardAction(data: any): FeishuCardAction {
  // After Lark SDK's RequestHandle.parse() for v2 schema events,
  // the data is flattened and open_message_id lives under data.context.
  // Check both nested and flat locations to stay compatible with both
  // raw webhook payloads and SDK-parsed structures.
  const messageId = data?.context?.open_message_id || data?.open_message_id;
  const operatorOpenId = data?.operator?.open_id || data?.open_id;
  if (typeof messageId !== "string" || !messageId || typeof operatorOpenId !== "string" || !operatorOpenId) {
    throw new Error("invalid card action payload");
  }
  const chatId =
    typeof data?.context?.open_chat_id === "string"
      ? data.context.open_chat_id
      : typeof data?.open_chat_id === "string"
        ? data.open_chat_id
        : undefined;
  return {
    messageId,
    chatId,
    operatorOpenId,
    token: typeof data?.token === "string" ? data.token : undefined,
    value: data?.action?.value,
    // 表单提交时 value 可能整块丢失，name 是回认表单类型的第二道依据
    name: typeof data?.action?.name === "string" ? data.action.name : undefined,
    formValue: data?.action?.form_value,
  };
}