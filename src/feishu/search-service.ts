/**
 * /search 消息搜索的编排层：owner+私聊 fail-closed 门 + 用户令牌生命周期 + SDK 搜消息 + OAuth 回调。
 *
 * 身份模型：搜索用**发起人本人**的 user_access_token（只能搜到本人可见的消息）。令牌按 owner open_id
 * 落盘，绝不跨用户共享；分页/重新授权按钮服务端复核 owner 精确匹配 + im/v1/chats/:chat_id 的 chat_mode
 * 私聊门（拿不到/接口失败/业务码非0 → unknown → 拒绝），与 PR #9/#11/#13 的向导门同口径。
 *
 * 令牌生命周期：access_token 到期前 3 分钟自动用 refresh_token 刷新（SDK client.accessToken.refresh，
 * refresh_token 单次使用，刷新后立刻落盘新值）；刷新失败/无刷新凭证 → 删令牌 → 重新授权卡。
 *
 * OAuth 回调（loopback-only 服务器，见 search-oauth.ts）：state 单次消费 + 有效期，未知/过期一律拒绝，
 * 绝不换 token；code 经 SDK 换 token 后按 pending 绑定的 owner 落盘，回执卡发回原会话。
 * **code / state / access_token / refresh_token 的值绝不进日志或卡片。**
 */
import { debugLog } from "./debug.ts";
import { defaultCardActionWebhookPort } from "./config.ts";
import {
  buildSearchAuthCard,
  buildSearchAuthFailedCard,
  buildSearchAuthorizedCard,
  buildSearchErrorCard,
  buildSearchResultsCard,
  buildSearchScopeCard,
  isSearchActionValue,
  parseSearchActionValue,
  type SearchActionValue,
  type SearchHit,
} from "./search-cards.ts";
import {
  ACCESS_TOKEN_REFRESH_MARGIN_MS,
  PENDING_AUTH_TTL_MS,
  SEARCH_SESSION_TTL_MS,
  SearchOAuthServer,
  buildAuthorizeUrl,
  consoleSafeUrl,
  consoleSearchScopeUrl,
  generateSessionId,
  generateState,
  page,
  searchOAuthPort,
} from "./search-oauth.ts";
import type { SearchSession, SearchStore, SearchTokenRecord } from "./search-store.ts";
import type { FeishuCardAction, FeishuConfig, FeishuMessage } from "./types.ts";

/** 每页条数（卡片展示友好；API 上限 30）。 */
const PAGE_SIZE = 10;

export const SEARCH_USAGE = [
  "🔎 消息搜索：`/search <关键词>`（仅私聊、仅本人）。",
  "搜索你本人可见的消息，结果含片段、会话、时间与消息链接，可翻页。",
  "首次使用需完成一次用户授权（卡片会给授权链接与配置指引）。",
].join("\n");

type TokenResponse = {
  accessToken: string;
  refreshToken?: string;
  expiresIn?: number;
  refreshTokenExpiresIn?: number;
  scope?: string;
};

/** 只依赖 transport 的这几个能力，便于单测注入 fake（与 setup-wizard 口径一致）。 */
export type SearchTransport = {
  searchMessagesWithUserToken(args: { query: string; userAccessToken: string; pageSize?: number; pageToken?: string }): Promise<any>;
  exchangeOAuthCode(code: string, redirectUri: string): Promise<TokenResponse>;
  refreshUserToken(refreshToken: string): Promise<TokenResponse>;
  getChatName(chatId: string): Promise<string | undefined>;
  requestApi(args: { url: string; method: string; params?: unknown; data?: unknown }): Promise<any>;
  replyCard(messageId: string, card: object): Promise<string | undefined>;
  replyText(messageId: string, text: string): Promise<void>;
  createCard(chatId: string, card: object): Promise<string | undefined>;
  sendText(chatId: string, text: string): Promise<void>;
};

export type SearchServiceDeps = {
  getTransport: () => SearchTransport | undefined;
  getConfig: () => FeishuConfig | undefined;
  store: SearchStore;
  /** 回调端口（默认按实例派生）；测试可注入固定端口。 */
  oauthPort?: number;
};

type GateResult = { owner?: string; chatId?: string; session?: SearchSession; reason?: string };

/** 缺权限（需重新授权补 scope）的业务码。 */
const SCOPE_ERROR_CODES = new Set([99991679, 20027]);
/** 用户令牌无效/过期（需重新授权）的业务码。 */
const TOKEN_INVALID_CODES = new Set([99991661, 99991663, 99991664, 99991668, 99991672]);

/** 从抛错（error.response.data / AccessTokenError）或响应体里提取 {code,msg}。 */
export function extractSearchError(x: unknown): { code?: number; msg: string } {
  if (x && typeof x === "object") {
    const anyX = x as any;
    const resp = anyX.response?.data;
    if (resp && typeof resp === "object" && ("code" in resp || "msg" in resp)) {
      return { code: typeof resp.code === "number" ? resp.code : undefined, msg: String(resp.msg ?? resp.error_description ?? "") };
    }
    if ("code" in anyX || "msg" in anyX || "errorDescription" in anyX) {
      return {
        code: typeof anyX.code === "number" ? anyX.code : undefined,
        msg: String(anyX.msg ?? anyX.errorDescription ?? anyX.message ?? ""),
      };
    }
    if (anyX instanceof Error) return { msg: anyX.message };
  }
  return { msg: String(x ?? "") };
}

export class FeishuSearchService {
  private readonly deps: SearchServiceDeps;
  private oauthServer: SearchOAuthServer | undefined;
  /** 回调服务器启动在途锁：并发授权请求只起一个服务器。 */
  private startingServer: Promise<SearchOAuthServer> | undefined;
  /** F5：按 owner 串行化刷新——refresh_token 单次使用，并发搜索共享同一次刷新，
   * 避免两个并发各自消费同一个 refresh_token、败者把胜者刚落的令牌删掉。 */
  private readonly refreshInFlight = new Map<string, Promise<string | undefined>>();
  /** F5：stop() 置位；阻止 stop 之后才到达的在途命令再拉起孤儿回调服务器。
   * 每次新命令/按钮入口重新激活（适配器 stop/start 复用同一 service 实例，重启后必须能再授权）。 */
  private stopped = false;

  constructor(deps: SearchServiceDeps) {
    this.deps = deps;
  }

  /* ---------------- 入口：命令 / 卡片按钮 / OAuth 回调 ---------------- */

  /** 命令入口（message-handler 已拦群聊；这里再复核一次，纵深防御）。返回卡片或纯文本。 */
  async handleCommand(msg: FeishuMessage, cmd: { query?: string }): Promise<object | string> {
    this.stopped = false;
    const gate = this.gateCommand(msg);
    if (gate.reason) return gate.reason;
    const owner = gate.owner!;
    const query = String(cmd.query ?? "").trim();
    if (!query) return SEARCH_USAGE;
    try {
      const token = await this.getValidToken(owner);
      if (!token) return await this.prepareAuthCard(owner, msg.chatId);
      return await this.runSearch(owner, msg.chatId, query, undefined, 1);
    } catch (error) {
      debugLog("feishu.search.command_failed", { error: errMsg(error) });
      return buildSearchErrorCard("搜索出错", `执行出错：${errMsg(error)}`, query);
    }
  }

  /** 卡片按钮入口：owner 门 + 私聊门（fail-closed）都在服务端，不信任命令侧的门。 */
  async handleAction(action: FeishuCardAction): Promise<object | void> {
    this.stopped = false;
    const value = parseSearchActionValue(action.value);
    if (!value) {
      if (isSearchActionValue(action.value)) return toast("error", "未知的搜索动作，已拒绝执行。");
      return;
    }
    const gate = await this.gateAction(action, value);
    if (gate.reason) return toast("error", gate.reason);
    const owner = gate.owner!;
    const chatId = gate.chatId!;
    try {
      if (value.action === "pi_feishu_search_next") {
        const session = gate.session!;
        const card = await this.runSearch(owner, chatId, session.query, session.nextPageToken, session.page + 1);
        return card;
      }
      // reauth：重新生成授权链接（owner=点击者本人）
      return await this.prepareAuthCard(owner, chatId);
    } catch (error) {
      debugLog("feishu.search.action_failed", { action: value.action, error: errMsg(error) });
      return toast("error", `搜索执行出错：${errMsg(error)}`);
    }
  }

  /**
   * OAuth 回调（loopback 服务器调用）：校验 state（单次+有效期）→ SDK 换 token → 按 owner 落盘 → 回执。
   * 返回回执页面 {status,html}；绝不把 code/state/token 写日志或回显。
   */
  async handleOAuthCallback(query: URLSearchParams): Promise<{ status: number; html: string }> {
    const state = query.get("state") || "";
    const code = query.get("code") || "";
    const error = query.get("error") || "";

    // 用户拒绝授权：消费 state（若有效），回执失败卡。
    if (error === "access_denied") {
      const pending = state ? this.deps.store.consumePending(state) : undefined;
      if (pending) await this.safeSendCard(pending.chatId, buildSearchAuthFailedCard("你在授权页选择了拒绝，未完成授权。"));
      debugLog("feishu.search.oauth.denied", { hasPending: Boolean(pending) });
      return { status: 200, html: page("已取消授权", "你拒绝了授权。可回到飞书私聊重新发送 /search 获取新的授权链接。") };
    }

    if (!state || !code) {
      debugLog("feishu.search.oauth.missing_params", { hasState: Boolean(state), hasCode: Boolean(code) });
      return { status: 400, html: page("授权失败", "回调缺少必要参数，请回到飞书私聊重新发送 /search。") };
    }

    // state 单次消费 + 有效期：未知/过期/已用过 → 拒绝，绝不换 token（fail-closed）。
    const pending = this.deps.store.consumePending(state);
    if (!pending) {
      debugLog("feishu.search.oauth.invalid_state", {});
      return { status: 400, html: page("授权链接无效或已过期", "该授权链接已失效（一次性、10 分钟内有效）。请回到飞书私聊重新发送 /search。") };
    }

    const transport = this.deps.getTransport();
    if (!transport) {
      return { status: 503, html: page("授权失败", "飞书连接未就绪，请稍后重新发送 /search。") };
    }

    try {
      const resp = await transport.exchangeOAuthCode(code, pending.redirectUri);
      this.storeToken(pending.ownerOpenId, resp);
      debugLog("feishu.search.oauth.authorized", { owner: pending.ownerOpenId, hasRefresh: Boolean(resp.refreshToken) });
      await this.safeSendCard(pending.chatId, buildSearchAuthorizedCard());
      return { status: 200, html: page("授权成功", "已完成授权，请回到飞书私聊发送 /search <关键词> 开始搜索。") };
    } catch (err) {
      const info = extractSearchError(err);
      debugLog("feishu.search.oauth.exchange_failed", { code: info.code });
      await this.safeSendCard(pending.chatId, buildSearchAuthFailedCard(`换取令牌失败（code=${info.code ?? "?"}）：${info.msg || "未知原因"}。请重新发送 /search。`));
      return { status: 400, html: page("授权失败", `换取令牌失败（code=${info.code ?? "?"}）。请回到飞书私聊重新发送 /search。`) };
    }
  }

  /** 桥接停止时关掉回调服务器。F5：启动在途时先等它落地再关，避免孤儿 loopback 监听。 */
  async stop(): Promise<void> {
    this.stopped = true;
    const starting = this.startingServer;
    if (starting) {
      try { await starting; } catch {}
    }
    await this.oauthServer?.stop();
    this.oauthServer = undefined;
    this.startingServer = undefined;
  }

  /* ---------------- 安全门（fail-closed，改动必跑必红自检） ---------------- */

  private gateCommand(msg: FeishuMessage): GateResult {
    if (msg.chatType !== "p2p") {
      return { reason: "/search 仅支持在与机器人的私聊中使用（搜索结果是个人数据）。" };
    }
    const sender = String(msg.senderOpenId ?? "").trim();
    if (!sender) return { reason: "无法确认发送者身份，已拒绝执行（fail-closed）。" };
    return { owner: sender, chatId: msg.chatId };
  }

  private async gateAction(action: FeishuCardAction, value: SearchActionValue): Promise<GateResult> {
    const operator = String(action.operatorOpenId ?? "").trim();
    if (!operator) return { reason: "无法确认点击者身份，已拒绝执行（fail-closed）。" };
    // F1（评审）：私聊门必须用**点击发生地**会话（action.chatId），不能用会话记录里的原始会话——
    // 卡片被转发到群后在那里点「下一页」，action.chatId 是群，必须拒绝，否则私有结果会泄进群。
    // 与 setup-wizard-service.ts gateAction 同口径。
    const clickChatId = String(action.chatId ?? "").trim();
    let owner: string;
    let session: SearchSession | undefined;
    if (value.action === "pi_feishu_search_next") {
      session = this.deps.store.getSession(value.sid);
      if (!session) return { reason: "搜索会话已过期，请重新发送 /search。" };
      owner = session.ownerOpenId;
      if (operator !== owner) {
        return { reason: "该搜索仅发起人（owner）可翻页：卡片被他人点击已拒绝。" };
      }
      // 双保险：点击发生地必须就是发起搜索的原私聊会话（转发到任何其他会话一律拒绝）。
      if (clickChatId !== session.chatId) {
        return { reason: "搜索仅原私聊会话可用：卡片被转发到其他会话后点击会被拒绝，请回到原私聊操作。" };
      }
    } else {
      owner = operator;
    }
    const kind = await this.chatKind(clickChatId);
    if (kind !== "p2p") {
      return {
        reason: kind === "group"
          ? "搜索仅私聊可用：卡片被转发到群后点击会被拒绝，请在私聊里发 /search。"
          : "无法确认当前会话类型，已拒绝执行（仅支持私聊，fail-closed）。",
      };
    }
    return { owner, chatId: clickChatId, session };
  }

  /** 服务端复核会话类型（与向导同口径）：拿不到/失败/业务码非0 → unknown → 拒绝。 */
  private async chatKind(chatId?: string): Promise<"p2p" | "group" | "unknown"> {
    if (!chatId) return "unknown";
    const transport = this.deps.getTransport();
    if (!transport) return "unknown";
    try {
      const res = await transport.requestApi({ url: `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}`, method: "GET" });
      if (res?.code !== 0) return "unknown";
      return res?.data?.chat_mode === "p2p" ? "p2p" : "group";
    } catch {
      return "unknown";
    }
  }

  /* ---------------- 令牌生命周期 ---------------- */

  /** 取有效 user_access_token：未过期直接用；到期前自动刷新；刷新失败/无凭证 → 删令牌返回 undefined。 */
  private async getValidToken(owner: string): Promise<string | undefined> {
    const rec = this.deps.store.getToken(owner);
    if (!rec) return undefined;
    const now = Date.now();
    if (rec.accessExpiresAt > now + ACCESS_TOKEN_REFRESH_MARGIN_MS) return rec.accessToken;
    const transport = this.deps.getTransport();
    const refreshValid = rec.refreshToken && (rec.refreshExpiresAt === undefined || rec.refreshExpiresAt > now);
    if (!transport || !refreshValid) {
      this.deps.store.deleteToken(owner);
      return undefined;
    }
    // F5：同一 owner 已有刷新在途 → 共享同一次刷新（refresh_token 单次使用，绝不并发双刷）。
    const inFlight = this.refreshInFlight.get(owner);
    if (inFlight) return inFlight;
    const task = (async () => {
      try {
        const resp = await transport.refreshUserToken(rec.refreshToken!);
        this.storeToken(owner, resp);
        debugLog("feishu.search.token_refreshed", { owner });
        return resp.accessToken;
      } catch (error) {
        const info = extractSearchError(error);
        debugLog("feishu.search.token_refresh_failed", { owner, code: info.code });
        // 刷新失败（refresh_token 过期/被撤销/已用）→ 删令牌，触发重新授权。
        this.deps.store.deleteToken(owner);
        return undefined;
      } finally {
        this.refreshInFlight.delete(owner);
      }
    })();
    this.refreshInFlight.set(owner, task);
    return task;
  }

  private storeToken(owner: string, resp: TokenResponse): void {
    const now = Date.now();
    const rec: SearchTokenRecord = {
      ownerOpenId: owner,
      accessToken: resp.accessToken,
      accessExpiresAt: now + (resp.expiresIn ?? 7200) * 1000,
      updatedAt: now,
    };
    if (resp.refreshToken) {
      rec.refreshToken = resp.refreshToken;
      rec.refreshExpiresAt = now + (resp.refreshTokenExpiresIn ?? 604800) * 1000;
    }
    if (resp.scope) rec.scope = resp.scope;
    this.deps.store.saveToken(rec);
  }

  /* ---------------- 搜索执行 ---------------- */

  private async runSearch(owner: string, chatId: string, query: string, pageToken: string | undefined, page: number): Promise<object> {
    const transport = this.deps.getTransport();
    if (!transport) return buildSearchErrorCard("搜索不可用", "飞书连接未就绪，请稍后再试。", query);
    const token = await this.getValidToken(owner);
    if (!token) return await this.prepareAuthCard(owner, chatId, "用户令牌已失效，请重新授权。");
    let res: any;
    try {
      res = await transport.searchMessagesWithUserToken({ query, userAccessToken: token, pageSize: PAGE_SIZE, pageToken });
    } catch (error) {
      return await this.handleSearchError(error, owner, chatId, query);
    }
    if (res?.code !== 0) return await this.handleSearchError(res, owner, chatId, query);
    const data = res.data ?? {};
    const items = Array.isArray(data.items) ? data.items.slice(0, PAGE_SIZE) : [];
    const hits = await this.toHits(items);
    if (!hits.length) {
      return buildSearchErrorCard("🔎 消息搜索 · 无结果", `未找到与「${query}」匹配的消息。可换关键词再试。`, query);
    }
    const hasMore = data.has_more === true && Boolean(data.page_token);
    const sid = generateSessionId();
    const now = Date.now();
    this.deps.store.saveSession({
      sid, ownerOpenId: owner, chatId, query, page,
      nextPageToken: hasMore ? String(data.page_token) : undefined,
      hasMore, createdAt: now, expiresAt: now + SEARCH_SESSION_TTL_MS,
    });
    return buildSearchResultsCard({
      query, hits, sid, hasMore, page,
      total: typeof data.total === "number" ? data.total : undefined,
      notice: typeof data.notice === "string" ? data.notice : undefined,
      domain: this.deps.getConfig()?.domain,
    });
  }

  private async handleSearchError(x: unknown, owner: string, chatId: string, query: string): Promise<object> {
    const info = extractSearchError(x);
    debugLog("feishu.search.api_error", { code: info.code });
    if (info.code !== undefined && SCOPE_ERROR_CODES.has(info.code)) {
      return await this.prepareAuthCard(owner, chatId, `当前授权缺少搜索权限（code=${info.code}），请重新授权补充 search:message。`, true);
    }
    if (info.code !== undefined && TOKEN_INVALID_CODES.has(info.code)) {
      this.deps.store.deleteToken(owner);
      return await this.prepareAuthCard(owner, chatId, `用户令牌无效或已过期（code=${info.code}），请重新授权。`);
    }
    return buildSearchErrorCard("🔎 消息搜索 · 接口报错", `搜索接口返回错误（code=${info.code ?? "?"}）：${info.msg || "未知原因"}。`, query);
  }

  private async toHits(items: any[]): Promise<SearchHit[]> {
    const transport = this.deps.getTransport();
    const hits: SearchHit[] = [];
    for (const item of items) {
      const meta = item?.meta_data ?? {};
      const messageId = String(meta.message_id || item?.id || "");
      if (!messageId) continue;
      const chatId = typeof meta.chat_id === "string" ? meta.chat_id : undefined;
      const chatName = chatId && transport ? await transport.getChatName(chatId) : undefined;
      hits.push({
        messageId,
        snippet: typeof item?.display_info === "string" ? item.display_info : undefined,
        chatId,
        chatName,
        createTime: typeof meta.create_time === "string" ? meta.create_time : undefined,
        isP2p: meta.is_p2p_chat === true,
        type: typeof meta.type === "string" ? meta.type : undefined,
      });
    }
    return hits;
  }

  /* ---------------- 授权卡 / 回调服务器 ---------------- */

  private async prepareAuthCard(owner: string, chatId: string, note?: string, scopeError?: boolean): Promise<object> {
    const config = this.deps.getConfig();
    if (!config?.appId) return buildSearchErrorCard("搜索不可用", "缺少 appId 配置，请先完成 /feishu setup。");
    let server: SearchOAuthServer;
    try {
      server = await this.ensureOAuthServer();
    } catch (error) {
      debugLog("feishu.search.oauth.server_start_failed", { error: errMsg(error) });
      return buildSearchErrorCard("无法启动授权回调", `本机授权回调服务器启动失败：${errMsg(error)}。请检查端口占用后重试。`);
    }
    const redirectUri = server.getCallbackUrl();
    const state = generateState();
    const now = Date.now();
    this.deps.store.addPending({ state, ownerOpenId: owner, chatId, redirectUri, createdAt: now, expiresAt: now + PENDING_AUTH_TTL_MS });
    const args = {
      authorizeUrl: buildAuthorizeUrl({ appId: config.appId, redirectUri, state, domain: config.domain }),
      consoleSafeUrl: consoleSafeUrl(config.appId),
      consoleScopeUrl: consoleSearchScopeUrl(config.appId),
      redirectUri,
      note,
    };
    return scopeError ? buildSearchScopeCard(args) : buildSearchAuthCard(args);
  }

  private async ensureOAuthServer(): Promise<SearchOAuthServer> {
    // F5：stop() 已发生（包括 stop 先于本命令到达 ensureOAuthServer 的窗口）→ 不再拉起服务器，
    // 避免孤儿 loopback 监听；prepareAuthCard 会把这个错误转成可读错误卡。
    if (this.stopped) throw new Error("搜索服务已停止，无法启动授权回调");
    if (this.oauthServer?.isRunning()) return this.oauthServer;
    if (this.startingServer) return this.startingServer;
    const config = this.deps.getConfig();
    const cardPort = config?.cardActionWebhookPort ?? defaultCardActionWebhookPort();
    const port = this.deps.oauthPort ?? searchOAuthPort(cardPort);
    const server = new SearchOAuthServer(port, (q) => this.handleOAuthCallback(q));
    this.startingServer = server.start().then(() => {
      this.oauthServer = server;
      this.startingServer = undefined;
      return server;
    }).catch((error) => {
      this.startingServer = undefined;
      throw error;
    });
    return this.startingServer;
  }

  private async safeSendCard(chatId: string, card: object): Promise<void> {
    const transport = this.deps.getTransport();
    if (!transport || !chatId) return;
    try {
      await transport.createCard(chatId, card);
    } catch (error) {
      debugLog("feishu.search.send_card_failed", { chatId, error: errMsg(error) });
    }
  }
}

function toast(type: "info" | "error" | "success", content: string) {
  return { toast: { type, content } };
}

function errMsg(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}