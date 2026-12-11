/**
 * /search 的 OAuth 授权链路（SDK-first）与本地回调服务器。
 *
 * 授权页：https://accounts.feishu.cn/open-apis/authen/v1/authorize
 *   （client_id / response_type=code / redirect_uri / scope / state；官方「获取授权码」文档）
 * 换 token / 刷新：走 SDK client.accessToken.retrieveByAuthorizationCode / refresh
 *   （令牌端点 https://accounts.feishu.cn/oauth/v3/token，client_id+client_secret 在请求体，
 *    官方 v3 文档的示例正是 authorize(v1) + token(v3) 配对；见 transport.ts 的封装）。
 *
 * 回调托管评估（Phase 0 §3）：飞书要求 redirect_uri 在开发者后台「安全设置 > 重定向 URL」白名单内
 *   （精确匹配，最多 300 条；官方 Go 示例直接用 http://localhost:8080/callback，故 loopback 可用）。
 *   桥接已有的卡片回调 HTTP 服务器只在 cardActionMode=webhook 时启动；为不耦合卡片投递模式、
 *   也不改动既有卡片行为，这里用一个**独立的 loopback-only（绑 127.0.0.1）回调服务器**，
 *   端口按实例目录稳定派生（与卡片端口同一套 instanceWebhookPort，base 不同），ws/webhook 两种模式都可用。
 *   owner 浏览器与桥接同机 → http://localhost:<port>/oauth/callback。
 *
 * 安全：state 由 crypto 随机生成、单次消费 + 有效期（见 search-store）；回调只接受 loopback 来源；
 *   code / state / token 绝不写日志或回显到页面。
 */
import http from "node:http";
import { randomBytes } from "node:crypto";
import { debugLog } from "./debug.ts";
import { instanceWebhookPort } from "./instance.ts";
import type { Domain } from "./types.ts";

/** 搜索所需用户授权 scope：search:message（搜消息）+ offline_access（拿 refresh_token）。 */
export const SEARCH_SCOPES = ["search:message", "offline_access"] as const;
export const SEARCH_SCOPE_STRING = SEARCH_SCOPES.join(" ");

/** 授权请求 state 有效期：10 分钟（授权码本身 5 分钟有效，留足点击+跳转余量）。 */
export const PENDING_AUTH_TTL_MS = 10 * 60 * 1000;
/** 搜索分页会话有效期：30 分钟。 */
export const SEARCH_SESSION_TTL_MS = 30 * 60 * 1000;
/** access_token 提前刷新的安全余量：到期前 3 分钟就刷（与 SDK calibrateTime 同口径）。 */
export const ACCESS_TOKEN_REFRESH_MARGIN_MS = 3 * 60 * 1000;

const OAUTH_CALLBACK_PATH = "/oauth/callback";

function accountsHost(domain: Domain | undefined): string {
  return domain === "lark" ? "accounts.larksuite.com" : "accounts.feishu.cn";
}

/** applink 主机（飞书客户端应用链接）。 */
export function applinkHost(domain: Domain | undefined): string {
  return domain === "lark" ? "applink.larksuite.com" : "applink.feishu.cn";
}

/**
 * 所在会话的客户端深链：官方「打开聊天页面」applink（openChatId，飞书 ≥3.9.0）。
 * https://open.feishu.cn/document/uAjLw4CM/uYjL24iN/applink-protocol/supported-protocol/open-a-chat-page
 *
 * 评审 F4：**不做消息级定位**——客户端「复制消息链接」的
 * `client/message/link/open?token=` 中 token 是不透明加密值，无公开生成 API
 * （larksuite/cli#1031），塞原始 message_id 客户端无法解析；改用有官方文档的会话级深链，
 * 卡片文案同步软化（「打开所在会话」而非「打开这条消息」）。搜索命中的会话 owner 必然已在其中，
 * 满足该 applink「仅能打开已加入会话」的限制。
 */
export function chatLink(chatId: string, domain?: Domain): string {
  return `https://${applinkHost(domain)}/client/chat/open?openChatId=${encodeURIComponent(chatId)}`;
}

/** 控制台「安全设置」深链（重定向 URL 白名单在此配置）。 */
export function consoleSafeUrl(appId?: string): string {
  return appId ? `https://open.feishu.cn/app/${appId}/safe` : "https://open.feishu.cn/app";
}

/** 控制台「权限管理」深链（预填 scope 搜索，与 setup-wizard 同口径）。 */
export function consoleSearchScopeUrl(appId?: string): string {
  if (!appId) return "https://open.feishu.cn/app";
  return `https://open.feishu.cn/app/${appId}/auth?q=${encodeURIComponent("search:message")}&type=scope&token_type=user`;
}

/**
 * 构造授权页 URL（用 URL/URLSearchParams 标准库拼接，避免手拼编码错）。
 * scope 默认 search:message + offline_access；prompt=consent 让用户显式看到授权页。
 */
export function buildAuthorizeUrl(args: {
  appId: string;
  redirectUri: string;
  state: string;
  domain?: Domain;
  scope?: string;
}): string {
  const url = new URL(`https://${accountsHost(args.domain)}/open-apis/authen/v1/authorize`);
  url.searchParams.set("client_id", args.appId);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", args.redirectUri);
  url.searchParams.set("scope", args.scope ?? SEARCH_SCOPE_STRING);
  url.searchParams.set("state", args.state);
  url.searchParams.set("prompt", "consent");
  return url.toString();
}

/** 生成防 CSRF 的 state：32 字节随机 → base64url（不可猜测）。 */
export function generateState(): string {
  return randomBytes(32).toString("base64url");
}

/** 生成搜索分页会话 id。 */
export function generateSessionId(): string {
  return randomBytes(16).toString("base64url");
}

/**
 * 回调端口：按实例目录稳定派生（base=3002，与卡片回调 base=3001 区分）。
 * 显式 FEISHU_SEARCH_OAUTH_PORT 优先；与卡片端口理论碰撞时 +1 避让（仍在 3003-3099 区间）。
 */
export function searchOAuthPort(
  cardWebhookPort: number,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): number {
  const explicit = env.FEISHU_SEARCH_OAUTH_PORT?.trim();
  if (explicit) {
    const n = Number.parseInt(explicit, 10);
    if (Number.isFinite(n) && n > 0 && n < 65536) return n;
  }
  let port = instanceWebhookPort(3002, env, cwd);
  if (port === cardWebhookPort) port = port >= 3099 ? 3003 : port + 1;
  return port;
}

export type OAuthCallbackResult = { status: number; html: string };

/**
 * loopback-only OAuth 回调服务器。只处理 GET /oauth/callback；其余路径 404。
 * 绑 127.0.0.1（owner 浏览器同机），并再校验来源地址必须是 loopback（纵深防御）。
 * onCallback 由 search-service 提供：校验 state → 换 token → 落盘 → 回执卡片。
 */
export class SearchOAuthServer {
  private server: http.Server | undefined;
  private readonly host = "127.0.0.1";
  private readonly port: number;
  private readonly path = OAUTH_CALLBACK_PATH;
  private readonly onCallback: (query: URLSearchParams) => Promise<OAuthCallbackResult>;

  constructor(port: number, onCallback: (query: URLSearchParams) => Promise<OAuthCallbackResult>) {
    this.port = port;
    this.onCallback = onCallback;
  }

  isRunning(): boolean {
    return Boolean(this.server);
  }

  /** 重定向 URL（需与开发者后台白名单精确一致）。用 localhost 与官方示例口径一致。 */
  getCallbackUrl(): string {
    return `http://localhost:${this.port}${this.path}`;
  }

  get portUsed(): number {
    return this.port;
  }

  async start(): Promise<void> {
    if (this.server) return;
    const server = http.createServer((req, res) => {
      void this.handle(req, res);
    });
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        server.off("error", onError);
        server.off("listening", onListening);
      };
      const onError = (error: Error) => { cleanup(); reject(error); };
      const onListening = () => { cleanup(); resolve(); };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(this.port, this.host);
    });
    debugLog("feishu.search.oauth.server_started", { host: this.host, port: this.port, path: this.path });
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url || "/", `http://${this.host}:${this.port}`);
    if (req.method !== "GET" || url.pathname !== this.path) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("not found");
      return;
    }
    // 纵深防御：只接受 loopback 来源（服务器已绑 127.0.0.1，这里再核一道）。
    const remote = req.socket.remoteAddress || "";
    if (!isLoopback(remote)) {
      debugLog("feishu.search.oauth.non_loopback_rejected", { remote });
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("forbidden");
      return;
    }
    let result: OAuthCallbackResult;
    try {
      result = await this.onCallback(url.searchParams);
    } catch (error) {
      // 绝不把内部错误细节（可能含敏感上下文）回显到页面。
      debugLog("feishu.search.oauth.callback_failed", { error: error instanceof Error ? error.message : String(error) });
      result = { status: 500, html: page("授权处理失败", "回调处理出错，请回到飞书私聊重新发送 /search 获取新的授权链接。") };
    }
    res.writeHead(result.status, { "Content-Type": "text/html; charset=utf-8" });
    res.end(result.html);
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const server = this.server;
    this.server = undefined;
    await new Promise<void>((resolve) => {
      try { server.close(() => resolve()); } catch { resolve(); }
    });
    debugLog("feishu.search.oauth.server_stopped", { port: this.port });
  }
}

function isLoopback(remote: string): boolean {
  return remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
}

/** 极简回执页面（不含任何 code/state/token）。 */
export function page(title: string, message: string): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">`
    + `<meta name="viewport" content="width=device-width,initial-scale=1">`
    + `<title>${escapeHtml(title)}</title></head>`
    + `<body style="font-family:-apple-system,system-ui,sans-serif;background:#f5f6f7;margin:0;`
    + `display:flex;align-items:center;justify-content:center;height:100vh">`
    + `<div style="background:#fff;padding:32px 40px;border-radius:12px;box-shadow:0 2px 12px rgba(0,0,0,.08);`
    + `max-width:420px;text-align:center">`
    + `<h2 style="margin:0 0 12px">${escapeHtml(title)}</h2>`
    + `<p style="color:#555;line-height:1.6;margin:0">${escapeHtml(message)}</p>`
    + `</div></body></html>`;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string));
}