/**
 * /search 消息搜索的持久化存储（跟 bridge-store / setup-wizard-store 同一套路）：
 * 一个实例目录一份 `<实例目录>/search.pi.json`，daemon 重启后授权与搜索会话可恢复。
 * 读写走 config.ts 的 readJson/writeJson（后者 chmod 0600）。
 *
 * 存三类东西，全部 fail-closed（形状不对整份/单条丢弃，绝不带坏状态跑写操作）：
 * - tokens：每个 owner 一份 user_access_token / refresh_token / 过期时间（**敏感**，落盘 0600，绝不进日志/卡片）；
 * - pending：OAuth 授权请求（state 一次性 + 有效期，绑定 owner+chat，防 CSRF）；
 * - sessions：搜索分页会话（sid → owner+chat+query+下一页 page_token，按钮只带 sid，服务端复核 owner）。
 *
 * 安全口径（PR #9/#11/#13 的 fail-closed 门）：state 单次消费即删；过期/未知 state 一律拒绝；
 * token 只按 owner 本人取用，绝不跨用户共享。
 */
import { dirname, join } from "node:path";
import { getRuntimeSource, readJson, removePath, writeJson } from "./config.ts";

/** 单个 owner 的用户令牌记录。accessToken/refreshToken 是敏感值，绝不写日志/卡片。 */
export type SearchTokenRecord = {
  ownerOpenId: string;
  accessToken: string;
  refreshToken?: string;
  /** user_access_token 过期时刻（ms epoch）。用接口返回的 expires_in 计算，不硬编码。 */
  accessExpiresAt: number;
  /** refresh_token 过期时刻（ms epoch）；缺省表示无刷新凭证。 */
  refreshExpiresAt?: number;
  /** 实际授予的 scope（空格分隔），用于诊断缺权限。 */
  scope?: string;
  updatedAt: number;
};

/** 一次 OAuth 授权请求：state 一次性 + 有效期，绑定发起 owner 与会话。 */
export type SearchPendingAuth = {
  state: string;
  ownerOpenId: string;
  chatId: string;
  redirectUri: string;
  createdAt: number;
  expiresAt: number;
};

/** 一次搜索的分页会话：按钮只带 sid，query/page_token 留在服务端。 */
export type SearchSession = {
  sid: string;
  ownerOpenId: string;
  chatId: string;
  query: string;
  /** 当前页码（从 1 起），仅用于展示。 */
  page: number;
  /** 下一页 page_token；hasMore=false 时为空。 */
  nextPageToken?: string;
  hasMore: boolean;
  createdAt: number;
  expiresAt: number;
};

export type SearchState = {
  version: 1;
  tokens: Record<string, SearchTokenRecord>;
  pending: Record<string, SearchPendingAuth>;
  sessions: Record<string, SearchSession>;
  updatedAt: number;
};

const DEFAULT_STATE: SearchState = { version: 1, tokens: {}, pending: {}, sessions: {}, updatedAt: 0 };

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0;
}
function isFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function normalizeToken(raw: unknown, key: string): SearchTokenRecord | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  if (!isNonEmptyString(r.ownerOpenId) || r.ownerOpenId !== key) return undefined;
  if (!isNonEmptyString(r.accessToken) || !isFiniteNumber(r.accessExpiresAt)) return undefined;
  const rec: SearchTokenRecord = {
    ownerOpenId: r.ownerOpenId,
    accessToken: r.accessToken,
    accessExpiresAt: r.accessExpiresAt,
    updatedAt: isFiniteNumber(r.updatedAt) ? r.updatedAt : Date.now(),
  };
  if (isNonEmptyString(r.refreshToken)) rec.refreshToken = r.refreshToken;
  if (isFiniteNumber(r.refreshExpiresAt)) rec.refreshExpiresAt = r.refreshExpiresAt;
  if (isNonEmptyString(r.scope)) rec.scope = r.scope;
  return rec;
}

function normalizePending(raw: unknown, key: string): SearchPendingAuth | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  if (!isNonEmptyString(r.state) || r.state !== key) return undefined;
  if (!isNonEmptyString(r.ownerOpenId) || !isNonEmptyString(r.chatId) || !isNonEmptyString(r.redirectUri)) return undefined;
  if (!isFiniteNumber(r.createdAt) || !isFiniteNumber(r.expiresAt)) return undefined;
  return {
    state: r.state,
    ownerOpenId: r.ownerOpenId,
    chatId: r.chatId,
    redirectUri: r.redirectUri,
    createdAt: r.createdAt,
    expiresAt: r.expiresAt,
  };
}

function normalizeSession(raw: unknown, key: string): SearchSession | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  if (!isNonEmptyString(r.sid) || r.sid !== key) return undefined;
  if (!isNonEmptyString(r.ownerOpenId) || !isNonEmptyString(r.chatId) || !isNonEmptyString(r.query)) return undefined;
  if (!isFiniteNumber(r.createdAt) || !isFiniteNumber(r.expiresAt)) return undefined;
  return {
    sid: r.sid,
    ownerOpenId: r.ownerOpenId,
    chatId: r.chatId,
    query: r.query,
    page: isFiniteNumber(r.page) && r.page >= 1 ? Math.floor(r.page) : 1,
    nextPageToken: isNonEmptyString(r.nextPageToken) ? r.nextPageToken : undefined,
    hasMore: r.hasMore === true,
    createdAt: r.createdAt,
    expiresAt: r.expiresAt,
  };
}

function normalizeMap<T>(raw: unknown, normalize: (v: unknown, key: string) => T | undefined): Record<string, T> {
  const out: Record<string, T> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const item = normalize(value, key);
    if (item) out[key] = item;
  }
  return out;
}

/** 整份状态归一化：形状不对回退空状态（fail-closed），单条坏数据丢弃不带坏跑写。 */
export function normalizeSearchState(raw: unknown): SearchState {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_STATE, tokens: {}, pending: {}, sessions: {} };
  const r = raw as Record<string, unknown>;
  return {
    version: 1,
    tokens: normalizeMap(r.tokens, normalizeToken),
    pending: normalizeMap(r.pending, normalizePending),
    sessions: normalizeMap(r.sessions, normalizeSession),
    updatedAt: isFiniteNumber(r.updatedAt) ? r.updatedAt : 0,
  };
}

function searchPath(): string {
  return join(dirname(getRuntimeSource().configPath), "search.pi.json");
}

export class SearchStore {
  private readonly path: string;

  constructor(path = searchPath()) {
    this.path = path;
  }

  get(): SearchState {
    return normalizeSearchState(readJson<unknown>(this.path, undefined));
  }

  private write(state: SearchState): void {
    writeJson(this.path, { ...state, version: 1, updatedAt: Date.now() });
  }

  /* ---------------- tokens ---------------- */

  getToken(ownerOpenId: string): SearchTokenRecord | undefined {
    if (!ownerOpenId) return undefined;
    return this.get().tokens[ownerOpenId];
  }

  saveToken(record: SearchTokenRecord): void {
    const state = this.get();
    state.tokens[record.ownerOpenId] = { ...record, updatedAt: Date.now() };
    this.write(state);
  }

  deleteToken(ownerOpenId: string): void {
    const state = this.get();
    if (!state.tokens[ownerOpenId]) return;
    delete state.tokens[ownerOpenId];
    this.write(state);
  }

  /* ---------------- pending（state 一次性 + 有效期） ---------------- */

  addPending(pending: SearchPendingAuth): void {
    const state = this.get();
    // 同一 owner+chat 只保留最新一条授权请求，旧的作废（避免堆积可被重放的 state）
    for (const [key, p] of Object.entries(state.pending)) {
      if (p.ownerOpenId === pending.ownerOpenId && p.chatId === pending.chatId) delete state.pending[key];
    }
    state.pending[pending.state] = pending;
    this.write(state);
  }

  /**
   * 消费 state：存在且未过期才返回，并**立即删除**（单次使用）。
   * 未知 / 过期 / 已用过的 state 一律返回 undefined（fail-closed，绝不换 token）。
   */
  consumePending(state: string, now = Date.now()): SearchPendingAuth | undefined {
    if (!state) return undefined;
    const all = this.get();
    const pending = all.pending[state];
    if (!pending) return undefined;
    delete all.pending[state];
    this.write(all);
    if (pending.expiresAt <= now) return undefined;
    return pending;
  }

  /* ---------------- sessions（分页） ---------------- */

  saveSession(session: SearchSession): void {
    const state = this.get();
    state.sessions[session.sid] = session;
    this.write(state);
  }

  getSession(sid: string): SearchSession | undefined {
    if (!sid) return undefined;
    const s = this.get().sessions[sid];
    if (!s) return undefined;
    if (s.expiresAt <= Date.now()) return undefined;
    return s;
  }

  deleteSession(sid: string): void {
    const state = this.get();
    if (!state.sessions[sid]) return;
    delete state.sessions[sid];
    this.write(state);
  }

  /** 清掉过期的 pending / sessions（tokens 过期由取用时刷新逻辑处理，不在此删）。 */
  pruneExpired(now = Date.now()): void {
    const state = this.get();
    let changed = false;
    for (const [key, p] of Object.entries(state.pending)) {
      if (p.expiresAt <= now) { delete state.pending[key]; changed = true; }
    }
    for (const [key, s] of Object.entries(state.sessions)) {
      if (s.expiresAt <= now) { delete state.sessions[key]; changed = true; }
    }
    if (changed) this.write(state);
  }

  clear(): void {
    removePath(this.path);
  }

  get pathUsed(): string {
    return this.path;
  }
}