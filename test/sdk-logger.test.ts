/**
 * SDK 日志脱敏测试（评审 F2，不连飞书：真 SDK + 不可达端口复现网络错误路径）。
 *
 * 背景：SDK AccessToken.doRequest 网络级失败时 logger.error(rawAxiosError)，
 * 默认 console logger 会 inspect 出 config.data 里的 client_secret/refresh_token/code 明文。
 * 必红自检：把 createSanitizingSdkLogger 换成透传对象（JSON.stringify）或撤掉自定义 logger，
 * 本文件的泄漏断言必须变红。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { inspect } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataDir = mkdtempSync(join(tmpdir(), "feishu-sdk-logger-"));
process.env.FEISHU_DATA_DIR = dataDir;

const { sanitizeSdkLogArg, createSanitizingSdkLogger } = await import("../src/feishu/sdk-logger.ts");
const { FeishuTransport } = await import("../src/feishu/transport.ts");

test.after(() => rmSync(dataDir, { recursive: true, force: true }));

const SECRET = "dummy-client-secret-abcdef";
const CODE = "dummy-auth-code-123456";
const REFRESH = "dummy-refresh-token-xyz";

/** 构造带凭据的类 AxiosError（config.data 是 SDK 真实泄漏载体）。 */
function axiosLikeError(): Error {
  const e = new Error("connect ECONNREFUSED 127.0.0.1:9");
  (e as any).name = "AxiosError";
  (e as any).config = { data: JSON.stringify({ client_secret: SECRET, code: CODE, refresh_token: REFRESH }), url: "http://127.0.0.1:9/oauth/v3/token" };
  (e as any).response = undefined;
  return e;
}

/** 捕获 console 各通道（默认 logger 的 error 走 console.log，必须一起捕）。 */
function captureConsole<T>(fn: () => T | Promise<T>): Promise<{ result: T; output: string }> {
  const lines: string[] = [];
  const orig = { log: console.log, error: console.error, warn: console.warn, info: console.info, debug: console.debug, trace: console.trace };
  const hook = (...args: unknown[]) => { lines.push(args.map((a) => (typeof a === "string" ? a : safeInspect(a))).join(" ")); };
  // safeInspect 模拟 Node console 对对象的行为（util.inspect 会带出 config.data）
  const safeInspect = (a: unknown) => { try { return inspect(a, { depth: 6 }); } catch { return String(a); } };
  console.log = hook; console.error = hook; console.warn = hook; console.info = hook; console.debug = hook; console.trace = hook;
  return Promise.resolve()
    .then(fn)
    .then((result) => ({ result, output: lines.join("\n") }))
    .finally(() => { Object.assign(console, orig); });
}

test("TC-LOG-01 单参脱敏：Error 只留 name+message；config/response 绝不出现；对象红acted", () => {
  const e = axiosLikeError();
  const out = sanitizeSdkLogArg(e);
  assert.match(out, /AxiosError: connect ECONNREFUSED/);
  assert.ok(!out.includes(SECRET) && !out.includes(CODE) && !out.includes(REFRESH));
  assert.equal(sanitizeSdkLogArg({ config: { data: SECRET } }), "[redacted-object]");
  assert.equal(sanitizeSdkLogArg("x".repeat(900)).length, 500);
  assert.equal(sanitizeSdkLogArg(42), "42");
});

test("TC-LOG-02 LoggerProxy 数组包装：error([rawAxiosError]) 输出不含凭据", async () => {
  const logger = createSanitizingSdkLogger();
  const { output } = await captureConsole(() => { logger.error([axiosLikeError()]); });
  assert.match(output, /AxiosError: connect ECONNREFUSED/);
  assert.ok(!output.includes(SECRET) && !output.includes(CODE) && !output.includes(REFRESH), "脱敏 logger 绝不泄漏凭据");
});

test("TC-LOG-03 真 SDK 网络失败路径（评审复现）：换 token/刷新打不可达端口，日志无 client_secret/code/refresh_token", async () => {
  const lark = await import("@larksuiteoapi/node-sdk");
  const client = new lark.Client({
    appId: "cli_dummy",
    appSecret: SECRET,
    appType: lark.AppType.SelfBuild,
    domain: lark.Domain.Feishu,
    oauthBaseUrl: "http://127.0.0.1:9",  // 不可达 → 网络级错误（无 response）
    loggerLevel: lark.LoggerLevel.error,
    logger: createSanitizingSdkLogger(),
  });
  const { output } = await captureConsole(async () => {
    await assert.rejects(() => client.accessToken.retrieveByAuthorizationCode({ code: CODE, redirectUri: "http://localhost:3999/oauth/callback" }));
    await assert.rejects(() => client.accessToken.refresh({ refreshToken: REFRESH }));
  });
  assert.ok(output.length > 0, "错误必须仍有日志（可排障），不是静默吞掉");
  assert.ok(!output.includes(SECRET), "client_secret 不得出现在日志");
  assert.ok(!output.includes(CODE), "授权码不得出现在日志");
  assert.ok(!output.includes(REFRESH), "refresh_token 不得出现在日志");
});

test("TC-LOG-04 接线：WSClient 构造参数带脱敏 logger，且其行为确实脱敏", async () => {
  const t = Object.create(FeishuTransport.prototype) as any;
  t.config = { appId: "cli_test", appSecret: "secret", domain: "feishu" };
  const params = t.buildWsClientParams({ LoggerLevel: { error: 1 } }, "https://open.feishu.cn");
  assert.equal(typeof params.logger?.error, "function", "WSClient 必须带自定义 logger");
  const { output } = await captureConsole(() => { params.logger.error([axiosLikeError()]); });
  assert.ok(!output.includes(SECRET) && !output.includes(REFRESH));
});