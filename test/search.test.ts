/**
 * /search 消息搜索行为测试（不联网：假 transport / 临时目录真文件 / 真 loopback HTTP 服务器）。
 *
 * 安全关键用例（必红自检对象：把对应门拆掉这些用例必须变红）：
 *   - TC-SEARCH-04/05 私聊门（命令+service 纵深）：群聊 /search → 拒绝，零搜索请求；
 *   - TC-SEARCH-06 身份门：sender 缺失 → 拒绝；
 *   - TC-SEARCH-07 owner 门（翻页按钮）：非发起人点击 → 拒绝，零搜索；
 *   - TC-SEARCH-08 私聊门（按钮，fail-closed）：群聊/抛错/业务码非0/缺chatId → 拒绝，零搜索；
 *   - TC-SEARCH-10/11/12 state 门：未知/过期/已用过的 state → 拒绝，零换 token；
 *   - TC-SEARCH-16 令牌刷新失败 → 删令牌 + 重新授权，绝不拿旧令牌搜索；
 *   - TC-SEARCH-31 F1 转发卡门：结果卡转发到群/其他会话后点翻页 → 拒绝（查点击发生地，非原会话）；
 *   - TC-SEARCH-32 F3 跨 owner 隔离：只存 A 令牌时 B /search → B 的授权卡，零搜索，A 令牌不变。
 * 其余：命令解析/注册表、授权卡内容、OAuth 换 token 落盘、令牌自动刷新、结果卡/分页、
 *       无结果/缺权限/接口错误卡、store 归一化 fail-closed、卡片不含令牌值、loopback 服务器路由。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataDir = mkdtempSync(join(tmpdir(), "feishu-search-data-"));
process.env.FEISHU_DATA_DIR = dataDir;

const { FeishuSearchService, SEARCH_USAGE, extractSearchError } = await import("../src/feishu/search-service.ts");
const { SearchStore, normalizeSearchState } = await import("../src/feishu/search-store.ts");
const {
  buildAuthorizeUrl, generateState, searchOAuthPort, SearchOAuthServer, page,
  SEARCH_SCOPE_STRING, consoleSafeUrl,
} = await import("../src/feishu/search-oauth.ts");
const {
  isSearchActionValue, parseSearchActionValue, renderSnippet, buildSearchResultsCard,
} = await import("../src/feishu/search-cards.ts");
const { FEISHU_SLASH_COMMANDS } = await import("../src/feishu/slash-commands.ts");
const { parseBotCommand, getCommandList } = await import("../src/feishu/messages.ts");
const { FeishuMessageHandler } = await import("../src/feishu/message-handler.ts");
const { readJson, writeJson } = await import("../src/feishu/config.ts");

const OWNER = "ou_owner";
const OTHER = "ou_other";
const dirs: string[] = [];
const services: Array<{ stop: () => Promise<void> }> = [];
let portSeq = 34000 + Math.floor(Math.random() * 1500);

test.after(async () => {
  for (const s of services) { try { await s.stop(); } catch {} }
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
});

type TokenResp = { accessToken: string; refreshToken?: string; expiresIn?: number; refreshTokenExpiresIn?: number; scope?: string };
type Route = (args: { url: string; method: string }) => any;

const OK_SEARCH = {
  code: 0,
  data: {
    items: [
      { id: "om_1", display_info: "下午去哪<h>团建</h>比较好", meta_data: { message_id: "om_1", chat_id: "oc_1", create_time: "2026-03-21T16:15:30+08:00", is_p2p_chat: false, type: "text" } },
      { id: "om_2", display_info: "<h>团建</h>预算", meta_data: { message_id: "om_2", chat_id: "oc_2", create_time: "2026-03-22T10:00:00+08:00", is_p2p_chat: true, type: "text" } },
    ],
    total: 2, has_more: false, notice: "",
  },
};

function makeFixture(opts?: {
  token?: any;
  searchResponse?: any;
  searchError?: unknown;
  exchangeResponse?: TokenResp;
  exchangeError?: unknown;
  refreshResponse?: TokenResp;
  refreshError?: unknown;
  chatRoute?: Route;
  chatName?: string;
  config?: Record<string, unknown>;
}) {
  const dir = mkdtempSync(join(tmpdir(), "feishu-search-"));
  dirs.push(dir);
  const configPath = join(dir, "config.pi.json");
  writeJson(configPath, opts?.config ?? { appId: "cli_x", appSecret: "s", domain: "feishu", cardActionWebhookPort: 3001 });
  const store = new SearchStore(join(dir, "search.pi.json"));
  if (opts?.token) store.saveToken(opts.token);
  const apiCalls: any[] = [];
  const searchCalls: any[] = [];
  const exchangeCalls: any[] = [];
  const refreshCalls: any[] = [];
  const sentCards: Array<{ chatId: string; card: any }> = [];
  const transport = {
    searchMessagesWithUserToken: async (args: any) => {
      searchCalls.push(args);
      if (opts?.searchError) throw opts.searchError;
      return opts?.searchResponse ?? OK_SEARCH;
    },
    exchangeOAuthCode: async (code: string, redirectUri: string) => {
      exchangeCalls.push({ code, redirectUri });
      if (opts?.exchangeError) throw opts.exchangeError;
      return opts?.exchangeResponse ?? { accessToken: "u-access", refreshToken: "u-refresh", expiresIn: 7200, refreshTokenExpiresIn: 604800, scope: SEARCH_SCOPE_STRING };
    },
    refreshUserToken: async (refreshToken: string) => {
      refreshCalls.push({ refreshToken });
      if (opts?.refreshError) throw opts.refreshError;
      return opts?.refreshResponse ?? { accessToken: "u-access-new", refreshToken: "u-refresh-new", expiresIn: 7200, refreshTokenExpiresIn: 604800 };
    },
    getChatName: async (chatId: string) => opts?.chatName ?? (chatId === "oc_1" ? "项目群" : undefined),
    requestApi: async (args: any) => {
      apiCalls.push(args);
      if (args.method === "GET" && args.url.startsWith("/open-apis/im/v1/chats/")) {
        return opts?.chatRoute ? opts.chatRoute(args) : { code: 0, data: { chat_mode: "p2p" } };
      }
      return { code: 0, data: {} };
    },
    replyCard: async (_id: string, _card: any) => undefined,
    replyText: async (_id: string, _text: string) => {},
    createCard: async (chatId: string, card: any) => { sentCards.push({ chatId, card }); return "om_sent"; },
    sendText: async (_chatId: string, _text: string) => {},
  };
  const service = new FeishuSearchService({
    getTransport: () => transport as any,
    getConfig: () => readJson<any>(configPath, undefined),
    store,
    oauthPort: portSeq++,
  });
  services.push(service);
  return { service, store, transport, apiCalls, searchCalls, exchangeCalls, refreshCalls, sentCards, configPath, dir };
}

let msgSeq = 0;
function msg(text: string, sender = OWNER, chatType: "p2p" | "group" = "p2p") {
  msgSeq += 1;
  return {
    messageId: `om_${msgSeq}`, chatId: chatType === "p2p" ? "oc_p2p" : "oc_group", chatType,
    senderOpenId: sender, msgType: "text", content: JSON.stringify({ text }),
  } as any;
}

async function run(f: ReturnType<typeof makeFixture>, text: string, sender = OWNER, chatType: "p2p" | "group" = "p2p") {
  const parsed = parseBotCommand(text);
  assert.equal(parsed?.name, "search", `${text} 必须解析为 search 命令`);
  return f.service.handleCommand(msg(text, sender, chatType), { query: (parsed as any).query });
}

function validToken(overrides?: any) {
  return { ownerOpenId: OWNER, accessToken: "u-valid", refreshToken: "u-refresh", accessExpiresAt: Date.now() + 3600_000, refreshExpiresAt: Date.now() + 86400_000, ...overrides };
}
function cardText(card: any): string { return JSON.stringify(card); }

/* ---------------- 命令解析 / 注册表 ---------------- */

test("TC-SEARCH-01 命令解析：/search 带关键词/裸命令/不误伤 /searchx；注册表与命令清单", () => {
  assert.deepEqual(parseBotCommand("/search 团建"), { name: "search", query: "团建" });
  assert.deepEqual(parseBotCommand("/search 下午 去哪"), { name: "search", query: "下午 去哪" });
  assert.deepEqual(parseBotCommand("/search"), { name: "search", query: "" });
  assert.equal(parseBotCommand("/searchx"), undefined);
  assert.equal(parseBotCommand("/searching"), undefined);
  assert.match(getCommandList(), /\/search/);
  const spec = FEISHU_SLASH_COMMANDS.find((s) => s.command === "search");
  assert.ok(spec && /私聊/.test(spec.zh), "斜杠注册表 /search 描述要提到仅私聊");
  assert.match(SEARCH_USAGE, /\/search/);
});

test("TC-SEARCH-02 裸 /search（无关键词）回用法，不搜索不授权", async () => {
  const f = makeFixture();
  const result = await run(f, "/search");
  assert.equal(typeof result, "string");
  assert.match(result as string, /\/search/);
  assert.equal(f.searchCalls.length, 0);
});

/* ---------------- 授权卡（无令牌） ---------------- */

test("TC-SEARCH-03 无令牌 → 授权卡：authorize URL 含 client_id/response_type/redirect/scope/state；白名单深链；pending 落盘", async () => {
  const f = makeFixture();
  const card: any = await run(f, "/search 团建");
  assert.match(card.header.title.content, /授权/);
  const text = cardText(card);
  assert.ok(text.includes("accounts.feishu.cn/open-apis/authen/v1/authorize"), "授权页 host/path");
  assert.ok(text.includes("client_id=cli_x"), "client_id");
  assert.ok(text.includes("response_type=code"), "response_type");
  assert.ok(text.includes(encodeURIComponent("search:message offline_access")) || text.includes("search:message"), "scope search:message");
  assert.ok(text.includes("offline_access"), "scope offline_access");
  assert.ok(text.includes(consoleSafeUrl("cli_x")), "安全设置深链 /app/cli_x/safe");
  assert.ok(text.includes("/oauth/callback"), "回调路径");
  assert.equal(f.searchCalls.length, 0, "无令牌绝不搜索");
  const pending = Object.values(f.store.get().pending);
  assert.equal(pending.length, 1, "必须落盘一条 pending");
  assert.equal(pending[0].ownerOpenId, OWNER);
  assert.ok(pending[0].state.length >= 32, "state 必须足够长（随机）");
  assert.ok(pending[0].expiresAt > Date.now(), "state 必须有有效期");
  // 卡片绝不出现令牌值
  assert.ok(!text.includes("u-access") && !text.includes("u-refresh"), "卡片不含令牌值");
});

/* ---------------- 私聊门 / 身份门（必红自检对象） ---------------- */

test("TC-SEARCH-04 私聊门（命令，handler 层）：群聊 /search → 拒绝文本，零搜索", async () => {
  const f = makeFixture({ token: validToken() });
  const replies: Array<{ kind: string; payload: any }> = [];
  const transport = {
    getBotOpenId: () => "ou_bot",
    replyText: async (_id: string, text: string) => replies.push({ kind: "text", payload: text }),
    replyCard: async (_id: string, card: any) => replies.push({ kind: "card", payload: card }),
    settleReaction: async () => {},
  };
  const handler = new FeishuMessageHandler({} as any, () => transport as any, undefined, { search: f.service });
  await handler.handle(msg("/search 团建", OWNER, "group"));
  assert.equal(replies.length, 1);
  assert.equal(replies[0].kind, "text");
  assert.match(replies[0].payload, /私聊/);
  assert.equal(f.searchCalls.length, 0);
});

test("TC-SEARCH-05 私聊门（service 层纵深防御）：绕过 handler 直接给 service 发群聊命令 → 拒绝，零搜索", async () => {
  const f = makeFixture({ token: validToken() });
  const result = await f.service.handleCommand(msg("/search 团建", OWNER, "group"), { query: "团建" });
  assert.equal(typeof result, "string");
  assert.match(result as string, /私聊/);
  assert.equal(f.searchCalls.length, 0, "群聊命令绝不搜索");
});

test("TC-SEARCH-06 身份门：sender 缺失 → 拒绝（fail-closed），零搜索", async () => {
  const f = makeFixture({ token: validToken() });
  const result = await f.service.handleCommand(msg("/search 团建", ""), { query: "团建" });
  assert.equal(typeof result, "string");
  assert.match(result as string, /身份/);
  assert.equal(f.searchCalls.length, 0);
});

/* ---------------- 按钮 owner 门 / 私聊门（必红自检对象） ---------------- */

/** 先跑一次搜索拿到分页会话 sid（hasMore=true 的响应）。 */
async function withSession(f: ReturnType<typeof makeFixture>) {
  const resp = { code: 0, data: { ...OK_SEARCH.data, has_more: true, page_token: "pt-next" } };
  f.transport.searchMessagesWithUserToken = async (args: any) => { f.searchCalls.push(args); return resp; };
  const card: any = await run(f, "/search 团建");
  const buttons: any[] = [];
  const walk = (n: any) => { if (!n || typeof n !== "object") return; if (Array.isArray(n)) return n.forEach(walk); if (n.tag === "button" && n.value) buttons.push(n); Object.values(n).forEach(walk); };
  walk(card);
  const next = buttons.find((b) => b.value?.action === "pi_feishu_search_next");
  assert.ok(next, "hasMore 时必须有下一页按钮");
  return next.value.sid as string;
}

test("TC-SEARCH-07 owner 门（翻页按钮）：非发起人点击 → toast 拒绝，零搜索", async () => {
  const f = makeFixture({ token: validToken() });
  const sid = await withSession(f);
  f.searchCalls.length = 0;
  const result: any = await f.service.handleAction({ messageId: "om_b", chatId: "oc_p2p", operatorOpenId: OTHER, value: { action: "pi_feishu_search_next", sid } });
  assert.equal(result?.toast?.type, "error");
  assert.match(result.toast.content, /发起人|owner/);
  assert.equal(f.searchCalls.length, 0, "非 owner 绝不搜索");
  const empty: any = await f.service.handleAction({ messageId: "om_b", chatId: "oc_p2p", operatorOpenId: "", value: { action: "pi_feishu_search_next", sid } });
  assert.equal(empty?.toast?.type, "error");
});

test("TC-SEARCH-08 私聊门（翻页按钮，fail-closed）：群聊/抛错/业务码非0/缺chatId → 拒绝，零搜索", async () => {
  for (const variant of ["group", "throw", "biz-error", "no-chatid"] as const) {
    const chatRoute: Route = () => {
      if (variant === "throw") throw new Error("network down");
      if (variant === "biz-error") return { code: 99991672, msg: "Access denied" };
      return { code: 0, data: { chat_mode: "group" } };
    };
    const f = makeFixture({ token: validToken(), chatRoute });
    const sid = await withSession(f);
    f.searchCalls.length = 0;
    // 点击发生地与原会话一致（oc_p2p），让 chatKind 复核路径真正走到；
    // no-chatid：点击发生地缺失 → unknown → 拒绝。
    const result: any = await f.service.handleAction({
      messageId: "om_b", chatId: variant === "no-chatid" ? undefined : "oc_p2p",
      operatorOpenId: OWNER, value: { action: "pi_feishu_search_next", sid },
    });
    assert.equal(result?.toast?.type, "error", `${variant} 必须 fail-closed 拒绝`);
    assert.match(result.toast.content, /私聊|会话/);
    assert.equal(f.searchCalls.length, 0, `${variant} 被拒后绝不搜索`);
  }
});

test("TC-SEARCH-31 F1 转发卡门（必红自检）：结果卡转发到群/其他会话后点下一页 → 拒绝，零搜索", async () => {
  // 评审复现的攻击：owner 把结果卡转发到群，在群里点「下一页」。
  // 旧实现查 session.chatId（原私聊）→ p2p → 放行，私有结果泄进群。新实现必须查点击发生地。
  const chatRoute: Route = (args) => ({
    code: 0,
    // 只有转发到的群是 group；oc_other_p2p 也是 p2p（验证「点击地≠原会话」双保险独立生效）
    data: { chat_mode: args.url.endsWith("oc_group_fwd") ? "group" : "p2p" },
  });
  const f = makeFixture({ token: validToken(), chatRoute });
  const sid = await withSession(f);
  f.searchCalls.length = 0;
  // ① 转发到群：点击发生地是群（chatKind=group）→ 拒绝
  const fwdGroup: any = await f.service.handleAction({ messageId: "om_b", chatId: "oc_group_fwd", operatorOpenId: OWNER, value: { action: "pi_feishu_search_next", sid } });
  assert.equal(fwdGroup?.toast?.type, "error");
  assert.match(fwdGroup.toast.content, /私聊|转发/);
  assert.equal(f.searchCalls.length, 0, "转发到群后点翻页绝不搜索");
  // ② 转发到另一个私聊（chatKind 仍是 p2p）：点击发生地 ≠ 原会话 → 双保险拒绝
  const fwdP2p: any = await f.service.handleAction({ messageId: "om_b", chatId: "oc_other_p2p", operatorOpenId: OWNER, value: { action: "pi_feishu_search_next", sid } });
  assert.equal(fwdP2p?.toast?.type, "error");
  assert.equal(f.searchCalls.length, 0, "转发到其他私聊也绝不搜索");
  // ③ 原私聊里点：正常放行（不误伤合法路径）
  const ok: any = await f.service.handleAction({ messageId: "om_b", chatId: "oc_p2p", operatorOpenId: OWNER, value: { action: "pi_feishu_search_next", sid } });
  assert.ok(ok?.header, "原私聊翻页必须正常返回结果卡");
  assert.equal(f.searchCalls.length, 1);
});

test("TC-SEARCH-09 未知搜索动作 → fail-closed toast；前缀命中分派；value 白名单", async () => {
  const f = makeFixture({ token: validToken() });
  assert.equal(isSearchActionValue({ action: "pi_feishu_search_next", sid: "x" }), true);
  assert.equal(parseSearchActionValue({ action: "pi_feishu_search_drop_all" }), undefined);
  assert.equal(parseSearchActionValue({ action: "pi_feishu_search_next" }), undefined, "next 缺 sid 不可解析");
  const result: any = await f.service.handleAction({ messageId: "om_b", chatId: "oc_p2p", operatorOpenId: OWNER, value: { action: "pi_feishu_search_drop_all" } });
  assert.equal(result?.toast?.type, "error");
  assert.equal(f.searchCalls.length, 0);
});

/* ---------------- OAuth 回调 state 门（必红自检对象） ---------------- */

/** 制造一条 pending（走授权卡），返回其 state。 */
async function pendingState(f: ReturnType<typeof makeFixture>) {
  await run(f, "/search 团建");
  const pending = Object.values(f.store.get().pending)[0];
  assert.ok(pending, "必须有 pending");
  return pending.state;
}

test("TC-SEARCH-10 有效 state+code → 换 token 落盘（按 owner）+ 回执卡 + 成功页", async () => {
  const f = makeFixture();
  const state = await pendingState(f);
  const result = await f.service.handleOAuthCallback(new URLSearchParams({ code: "the-code", state }));
  assert.equal(result.status, 200);
  assert.match(result.html, /授权成功/);
  assert.equal(f.exchangeCalls.length, 1);
  assert.equal(f.exchangeCalls[0].code, "the-code");
  const token = f.store.getToken(OWNER);
  assert.equal(token?.accessToken, "u-access");
  assert.equal(token?.refreshToken, "u-refresh");
  assert.ok(token!.accessExpiresAt > Date.now());
  assert.equal(f.sentCards.length, 1, "必须发授权成功回执卡");
  assert.match(cardText(f.sentCards[0].card), /授权成功/);
  // 页面/卡片不含 code/token 值
  assert.ok(!result.html.includes("the-code") && !result.html.includes("u-access"));
});

test("TC-SEARCH-11 state 门：未知/过期 state → 拒绝，零换 token（fail-closed）", async () => {
  const f = makeFixture();
  // 未知 state
  const unknown = await f.service.handleOAuthCallback(new URLSearchParams({ code: "c", state: "never-issued" }));
  assert.equal(unknown.status, 400);
  assert.equal(f.exchangeCalls.length, 0, "未知 state 绝不换 token");
  // 过期 state：手工落一条已过期的 pending
  const expiredState = generateState();
  f.store.addPending({ state: expiredState, ownerOpenId: OWNER, chatId: "oc_p2p", redirectUri: "http://localhost:1/oauth/callback", createdAt: Date.now() - 20 * 60_000, expiresAt: Date.now() - 60_000 });
  const expired = await f.service.handleOAuthCallback(new URLSearchParams({ code: "c", state: expiredState }));
  assert.equal(expired.status, 400);
  assert.equal(f.exchangeCalls.length, 0, "过期 state 绝不换 token");
  assert.equal(f.store.getToken(OWNER), undefined);
});

test("TC-SEARCH-12 state 单次使用：同一 state 第二次回调 → 拒绝，只换一次 token", async () => {
  const f = makeFixture();
  const state = await pendingState(f);
  const first = await f.service.handleOAuthCallback(new URLSearchParams({ code: "c1", state }));
  assert.equal(first.status, 200);
  const second = await f.service.handleOAuthCallback(new URLSearchParams({ code: "c2", state }));
  assert.equal(second.status, 400, "state 已消费，第二次必须拒绝");
  assert.equal(f.exchangeCalls.length, 1, "只允许换一次 token");
});

test("TC-SEARCH-13 回调缺 code/state → 拒绝；access_denied → 失败回执，零换 token", async () => {
  const f = makeFixture();
  const state = await pendingState(f);
  const noCode = await f.service.handleOAuthCallback(new URLSearchParams({ state }));
  assert.equal(noCode.status, 400);
  const denied = await f.service.handleOAuthCallback(new URLSearchParams({ error: "access_denied", state }));
  assert.equal(denied.status, 200);
  assert.match(denied.html, /取消/);
  assert.equal(f.exchangeCalls.length, 0);
  assert.equal(f.store.getToken(OWNER), undefined);
  assert.ok(f.sentCards.some((c) => /拒绝|未完成/.test(cardText(c.card))), "拒绝授权要发失败回执卡");
});

test("TC-SEARCH-14 换 token 失败 → 失败回执，不落令牌", async () => {
  const f = makeFixture({ exchangeError: Object.assign(new Error("bad code"), { code: 20003, errorDescription: "code not found" }) });
  const state = await pendingState(f);
  const result = await f.service.handleOAuthCallback(new URLSearchParams({ code: "bad", state }));
  assert.equal(result.status, 400);
  assert.equal(f.store.getToken(OWNER), undefined, "换 token 失败绝不落令牌");
  assert.ok(f.sentCards.some((c) => /失败/.test(cardText(c.card))));
});

/* ---------------- 令牌生命周期 ---------------- */

test("TC-SEARCH-15 有效令牌 → 直接搜索（带 user token）；结果卡含片段/会话/链接/时间", async () => {
  const f = makeFixture({ token: validToken(), chatName: "项目群" });
  const card: any = await run(f, "/search 团建");
  assert.equal(f.searchCalls.length, 1);
  assert.equal(f.searchCalls[0].userAccessToken, "u-valid");
  assert.equal(f.searchCalls[0].query, "团建");
  assert.match(card.header.title.content, /消息搜索/);
  const text = cardText(card);
  assert.ok(text.includes("项目群"), "会话名");
  assert.ok(text.includes("applink.feishu.cn/client/chat/open?openChatId=oc_1"), "所在会话深链（官方 chat applink，F4）");
  assert.ok(!text.includes("client/message/link/open"), "不得再用不透明 token 的消息级 applink");
  assert.ok(text.includes("**团建**"), "命中关键词加粗");
  assert.ok(!text.includes("u-valid"), "卡片不含令牌值");
});

test("TC-SEARCH-16 刷新失败 → 删令牌 + 重新授权卡，绝不拿旧令牌搜索（必红自检）", async () => {
  const f = makeFixture({
    token: validToken({ accessExpiresAt: Date.now() - 1000 }),  // access 已过期
    refreshError: Object.assign(new Error("refresh expired"), { code: 20037 }),
  });
  const card: any = await run(f, "/search 团建");
  assert.equal(f.refreshCalls.length, 1, "必须先尝试刷新");
  assert.equal(f.store.getToken(OWNER), undefined, "刷新失败必须删令牌");
  assert.equal(f.searchCalls.length, 0, "刷新失败绝不搜索");
  assert.match(card.header.title.content, /授权/);
});

test("TC-SEARCH-17 access 过期 + refresh 有效 → 自动刷新，新令牌落盘（refresh 单次用新值），用新令牌搜索", async () => {
  const f = makeFixture({ token: validToken({ accessExpiresAt: Date.now() - 1000 }) });
  const card: any = await run(f, "/search 团建");
  assert.equal(f.refreshCalls.length, 1);
  assert.equal(f.refreshCalls[0].refreshToken, "u-refresh");
  const token = f.store.getToken(OWNER)!;
  assert.equal(token.accessToken, "u-access-new");
  assert.equal(token.refreshToken, "u-refresh-new", "refresh_token 单次使用，必须落新值");
  assert.equal(f.searchCalls[0].userAccessToken, "u-access-new");
  assert.match(card.header.title.content, /消息搜索/);
});

test("TC-SEARCH-18 无 refresh 凭证且 access 过期 → 删令牌 + 授权卡", async () => {
  const f = makeFixture({ token: validToken({ accessExpiresAt: Date.now() - 1000, refreshToken: undefined, refreshExpiresAt: undefined }) });
  const card: any = await run(f, "/search 团建");
  assert.equal(f.refreshCalls.length, 0);
  assert.equal(f.store.getToken(OWNER), undefined);
  assert.match(card.header.title.content, /授权/);
});

/* ---------------- 搜索结果 / 分页 / 错误卡 ---------------- */

test("TC-SEARCH-19 分页：hasMore 给下一页按钮；点击用 nextPageToken 搜下一页（page+1）", async () => {
  const f = makeFixture({ token: validToken() });
  const sid = await withSession(f);
  const session = f.store.getSession(sid)!;
  assert.equal(session.nextPageToken, "pt-next");
  assert.equal(session.page, 1);
  f.searchCalls.length = 0;
  const card: any = await f.service.handleAction({ messageId: "om_b", chatId: "oc_p2p", operatorOpenId: OWNER, value: { action: "pi_feishu_search_next", sid } });
  assert.equal(f.searchCalls.length, 1);
  assert.equal(f.searchCalls[0].pageToken, "pt-next", "翻页必须带 nextPageToken");
  assert.match(card.header.title.content, /消息搜索/);
});

test("TC-SEARCH-20 无结果 → 无结果卡；不建分页会话", async () => {
  const f = makeFixture({ token: validToken(), searchResponse: { code: 0, data: { items: [], has_more: false } } });
  const card: any = await run(f, "/search 不存在");
  assert.match(card.header.title.content, /无结果/);
  assert.equal(Object.keys(f.store.get().sessions).length, 0);
});

test("TC-SEARCH-21 缺权限（99991679）→ 去授权卡；令牌无效（99991663）→ 删令牌+授权卡", async () => {
  const f1 = makeFixture({ token: validToken(), searchResponse: { code: 99991679, msg: "Unauthorized. required [search:message]" } });
  const scopeCard: any = await run(f1, "/search 团建");
  assert.match(scopeCard.header.title.content, /权限不足|授权/);
  assert.ok(cardText(scopeCard).includes("search:message"));
  const f2 = makeFixture({ token: validToken(), searchError: { response: { data: { code: 99991663, msg: "token expired" } } } });
  const authCard: any = await run(f2, "/search 团建");
  assert.equal(f2.store.getToken(OWNER), undefined, "令牌无效必须删令牌");
  assert.match(authCard.header.title.content, /授权/);
});

test("TC-SEARCH-22 一般接口错误 → 错误卡（含 code），不删令牌", async () => {
  const f = makeFixture({ token: validToken(), searchResponse: { code: 230001, msg: "param is invalid" } });
  const card: any = await run(f, "/search 团建");
  assert.match(card.header.title.content, /接口报错/);
  assert.ok(cardText(card).includes("230001"));
  assert.ok(f.store.getToken(OWNER), "一般错误不删令牌");
});

/* ---------------- store 归一化 / 卡片结构 / 工具函数 ---------------- */

test("TC-SEARCH-23 store 归一化 fail-closed：坏状态丢弃；坏单条丢弃不带坏跑", () => {
  assert.deepEqual(normalizeSearchState(null).tokens, {});
  assert.deepEqual(normalizeSearchState({ version: 1, tokens: { ou_x: { ownerOpenId: "ou_x" } } }).tokens, {}, "缺 accessToken/过期时间的令牌丢弃");
  const good = normalizeSearchState({ version: 1, tokens: { ou_x: { ownerOpenId: "ou_x", accessToken: "t", accessExpiresAt: 123 } } });
  assert.equal(good.tokens.ou_x.accessToken, "t");
  // key 与 ownerOpenId 不一致丢弃
  assert.deepEqual(normalizeSearchState({ tokens: { ou_a: { ownerOpenId: "ou_b", accessToken: "t", accessExpiresAt: 1 } } }).tokens, {});
});

test("TC-SEARCH-24 consumePending 单次+有效期；getSession 过期返回 undefined", () => {
  const dir = mkdtempSync(join(tmpdir(), "feishu-search-store-"));
  dirs.push(dir);
  const store = new SearchStore(join(dir, "search.pi.json"));
  const state = generateState();
  store.addPending({ state, ownerOpenId: OWNER, chatId: "oc", redirectUri: "http://localhost:1/oauth/callback", createdAt: Date.now(), expiresAt: Date.now() + 60_000 });
  assert.ok(store.consumePending(state), "首次消费成功");
  assert.equal(store.consumePending(state), undefined, "第二次消费失败（单次）");
  // 同 owner+chat 新授权作废旧 state
  const s2 = generateState();
  store.addPending({ state: s2, ownerOpenId: OWNER, chatId: "oc", redirectUri: "http://localhost:1/oauth/callback", createdAt: Date.now(), expiresAt: Date.now() + 60_000 });
  assert.equal(store.consumePending(state), undefined);
  assert.ok(store.consumePending(s2));
  // 过期 session
  store.saveSession({ sid: "sid1", ownerOpenId: OWNER, chatId: "oc", query: "q", page: 1, hasMore: false, createdAt: Date.now(), expiresAt: Date.now() - 1 });
  assert.equal(store.getSession("sid1"), undefined);
});

test("TC-SEARCH-25 renderSnippet：<h> 转加粗、去其余标签、转义 markdown、截断", () => {
  assert.equal(renderSnippet("去哪<h>团建</h>"), "去哪**团建**");
  assert.equal(renderSnippet("<b>x</b><h>k</h>"), "x**k**");
  assert.equal(renderSnippet(undefined), "（无文本片段）");
  assert.ok(renderSnippet("a".repeat(500)).length <= 221);
  assert.equal(renderSnippet("a_b*c"), "a\\_b\\*c", "markdown 特殊字符转义");
});

test("TC-SEARCH-26 结果卡按钮 value 全部可解析；卡片不含令牌值", () => {
  const card: any = buildSearchResultsCard({ query: "团建", hits: [{ messageId: "om_1", snippet: "<h>团建</h>", chatId: "oc_1", chatName: "群" }], sid: "sid-1", hasMore: true, page: 1 });
  const buttons: any[] = [];
  const walk = (n: any) => { if (!n || typeof n !== "object") return; if (Array.isArray(n)) return n.forEach(walk); if (n.tag === "button" && n.value) buttons.push(n); Object.values(n).forEach(walk); };
  walk(card);
  assert.ok(buttons.length > 0);
  for (const b of buttons) assert.ok(parseSearchActionValue(b.value), `按钮 value 必须可解析：${JSON.stringify(b.value)}`);
});

test("TC-SEARCH-27 authorize URL / state / 端口派生工具函数", () => {
  const url = buildAuthorizeUrl({ appId: "cli_x", redirectUri: "http://localhost:3005/oauth/callback", state: "st123", domain: "feishu" });
  const u = new URL(url);
  assert.equal(u.host, "accounts.feishu.cn");
  assert.equal(u.pathname, "/open-apis/authen/v1/authorize");
  assert.equal(u.searchParams.get("client_id"), "cli_x");
  assert.equal(u.searchParams.get("response_type"), "code");
  assert.equal(u.searchParams.get("redirect_uri"), "http://localhost:3005/oauth/callback");
  assert.equal(u.searchParams.get("scope"), "search:message offline_access");
  assert.equal(u.searchParams.get("state"), "st123");
  assert.equal(buildAuthorizeUrl({ appId: "cli_x", redirectUri: "r", state: "s", domain: "lark" }).includes("accounts.larksuite.com"), true);
  assert.ok(generateState().length >= 32);
  assert.notEqual(generateState(), generateState());
  // 端口派生稳定且避让卡片端口
  const p1 = searchOAuthPort(3001, {}, "/tmp/ws-a");
  const p2 = searchOAuthPort(3001, {}, "/tmp/ws-a");
  assert.equal(p1, p2, "同实例端口稳定");
  assert.ok(p1 >= 3003 && p1 <= 3099);
  const explicit = searchOAuthPort(3001, { FEISHU_SEARCH_OAUTH_PORT: "3999" } as any, "/tmp/ws-a");
  assert.equal(explicit, 3999);
});

test("TC-SEARCH-28 extractSearchError：响应体 / error.response.data / AccessTokenError", () => {
  assert.deepEqual(extractSearchError({ code: 230001, msg: "bad" }), { code: 230001, msg: "bad" });
  assert.deepEqual(extractSearchError({ response: { data: { code: 99991679, msg: "no scope" } } }), { code: 99991679, msg: "no scope" });
  assert.equal(extractSearchError(Object.assign(new Error("x"), { code: 20003, errorDescription: "code not found" })).code, 20003);
});

/* ---------------- loopback 回调服务器（真 HTTP） ---------------- */

test("TC-SEARCH-29 回调服务器：GET /oauth/callback 进 handler；其余路径/方法 404；绑 127.0.0.1", async () => {
  const port = portSeq++;
  const received: URLSearchParams[] = [];
  const server = new SearchOAuthServer(port, async (q) => { received.push(q); return { status: 200, html: page("ok", "done") }; });
  await server.start();
  try {
    assert.equal(server.getCallbackUrl(), `http://localhost:${port}/oauth/callback`);
    const ok = await fetch(`http://127.0.0.1:${port}/oauth/callback?code=c&state=s`);
    assert.equal(ok.status, 200);
    assert.equal(received.length, 1);
    assert.equal(received[0].get("code"), "c");
    const wrongPath = await fetch(`http://127.0.0.1:${port}/webhook/card`);
    assert.equal(wrongPath.status, 404);
    const wrongMethod = await fetch(`http://127.0.0.1:${port}/oauth/callback`, { method: "POST" });
    assert.equal(wrongMethod.status, 404);
    assert.equal(received.length, 1, "非回调请求不进 handler");
  } finally {
    await server.stop();
  }
});

test("TC-SEARCH-30 回调服务器 handler 抛错 → 500 通用页，不回显内部细节", async () => {
  const port = portSeq++;
  const server = new SearchOAuthServer(port, async () => { throw new Error("secret-internal-detail"); });
  await server.start();
  try {
    const res = await fetch(`http://127.0.0.1:${port}/oauth/callback?code=c&state=s`);
    assert.equal(res.status, 500);
    const text = await res.text();
    assert.ok(!text.includes("secret-internal-detail"), "绝不回显内部错误细节");
  } finally {
    await server.stop();
  }
});
/* ---------------- F3 跨 owner 令牌隔离（必红自检对象） ---------------- */

test("TC-SEARCH-32 F3 令牌按 owner 隔离（必红自检）：只存 A 的令牌，B /search → B 的授权卡，零搜索，A 令牌不变", async () => {
  const f = makeFixture({ token: validToken() });  // 只有 OWNER(A) 的令牌
  const before = f.store.getToken(OWNER);
  const card: any = await run(f, "/search 团建", OTHER);  // B 发起
  assert.match(card.header.title.content, /授权/, "B 无令牌必须收到自己的授权卡");
  assert.equal(f.searchCalls.length, 0, "绝不拿 A 的令牌替 B 搜索");
  assert.deepEqual(f.store.getToken(OWNER), before, "A 的令牌必须原样不动");
  assert.equal(f.store.getToken(OTHER), undefined, "B 没有令牌");
  // B 的授权请求绑定 B 自己（state 的 owner 是 B，不是 A）
  const pending = Object.values(f.store.get().pending);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].ownerOpenId, OTHER);
  // A 自己搜仍正常（隔离不误伤）
  const ok: any = await run(f, "/search 团建", OWNER);
  assert.match(ok.header.title.content, /消息搜索/);
  assert.equal(f.searchCalls.length, 1);
  assert.equal(f.searchCalls[0].userAccessToken, "u-valid");
});

/* ---------------- F5 并发刷新串行化 / stop 竞态 ---------------- */

test("TC-SEARCH-33 F5 并发搜索共享一次刷新：refresh_token 单次使用，绝不双刷，令牌不被败者删掉", async () => {
  const f = makeFixture({ token: validToken({ accessExpiresAt: Date.now() - 1000 }) });
  const origRefresh = f.transport.refreshUserToken;
  f.transport.refreshUserToken = async (rt: string) => {
    await new Promise((r) => setTimeout(r, 30));  // 拉长在途窗口，制造并发竞态
    return origRefresh(rt);
  };
  const [a, b] = await Promise.all([run(f, "/search 团建"), run(f, "/search 预算")]);
  assert.equal(f.refreshCalls.length, 1, "并发只允许一次刷新（拆掉在途锁这里变红）");
  assert.equal(f.refreshCalls[0].refreshToken, "u-refresh");
  const token = f.store.getToken(OWNER);
  assert.equal(token?.accessToken, "u-access-new", "胜者落的新令牌不得被败者删掉");
  assert.equal(token?.refreshToken, "u-refresh-new");
  assert.equal(f.searchCalls.length, 2);
  for (const call of f.searchCalls) assert.equal(call.userAccessToken, "u-access-new");
  assert.match((a as any).header.title.content, /消息搜索/);
  assert.match((b as any).header.title.content, /消息搜索/);
});

test("TC-SEARCH-34 F5 stop() 等待在途启动：回调服务器不孤儿，端口随后可再绑定", async () => {
  const f = makeFixture();
  const port = (f.service as any).deps.oauthPort as number;
  // 触发授权（内部启动回调服务器），不 await，立刻 stop —— 命中「启动在途」窗口
  const pending = f.service.handleCommand(msg("/search 团建"), { query: "团建" });
  await f.service.stop();
  await pending;
  // 端口必须已释放：能再绑上就说明没有孤儿监听
  const probe = new SearchOAuthServer(port, async () => ({ status: 200, html: "ok" }));
  await probe.start();  // 若有孤儿监听这里 EADDRINUSE 抛错
  await probe.stop();
});
