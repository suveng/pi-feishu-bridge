import http from "node:http";
import { debugLog } from "./debug.ts";
import type { FeishuCardAction, FeishuConfig } from "./types.ts";

export class FeishuCardActionWebhook {
  private server: http.Server | undefined;
  private readonly host: string;
  private readonly port: number;
  private readonly path: string;
  private readonly config: FeishuConfig;
  private readonly onCardAction: (action: FeishuCardAction) => Promise<object | undefined | void>;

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
    const dispatcher = new lark.CardActionHandler({ verificationToken, encryptKey, loggerLevel: lark.LoggerLevel.error }, async (data: any) => {
      // M1（PR #9 评审）：SDK 1.74 按 payload 形态路由校验——schema2.0/加密只走 encryptKey 的
      // sha256 检查（未配时直接放行，且从不比对 header.token）。只配 verificationToken 时，
      // 无签名的 schema2.0 回调会被 SDK 放过；这里补一道 header.token 比对
      //（RequestHandle.parse 已把 header.token 平铺到 data.token），不等/缺失一律拒绝。
      if (verificationToken && data && typeof data === "object" && "schema" in data) {
        const token = typeof data.token === "string" ? data.token : "";
        if (token !== verificationToken) {
          debugLog("feishu.card.webhook.token_mismatch", { hasToken: Boolean(token) });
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
      rawHandler(req, res);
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
