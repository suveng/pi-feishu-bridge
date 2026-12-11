/**
 * 飞书 SDK 日志脱敏器（评审 F2）。
 *
 * 背景：SDK 的 AccessToken.doRequest 在网络级失败时 `logger.error(rawAxiosError)`，
 * 默认 console logger 会把整个 Error 对象 inspect 出来——其中 `config.data` 含
 * **client_secret / refresh_token / code** 明文，直接落 stdout / daemon.log。
 *
 * 对策：给 lark.Client / WSClient 传自定义 logger，**只输出 Error 的 name+message 与
 * SDK 自有的字符串消息**；任何对象（Error 的 config/response、普通对象）一律不 inspect、
 * 不序列化，从根上杜绝凭据随错误对象泄漏。message 本身是 SDK/axios 的固定文案
 * （如 "connect ECONNREFUSED …" / "Request failed with status code 400"），不含请求体。
 *
 * 注意：SDK LoggerProxy 会把 rest 参数收成**一个数组**再调 logger.error([args])，
 * 这里 flat 后再逐项脱敏；字符串截断防超长。info/debug/trace 静默（loggerLevel=error
 * 下本就不会被调用，静默是双保险）。
 */

const MAX_PART_LENGTH = 500;

/** 单个日志参数脱敏：Error 只留 name+message；对象一律不序列化；字符串截断。 */
export function sanitizeSdkLogArg(arg: unknown): string {
  if (arg instanceof Error) return `${arg.name}: ${arg.message}`.slice(0, MAX_PART_LENGTH);
  if (typeof arg === "string") return arg.slice(0, MAX_PART_LENGTH);
  if (arg === null || arg === undefined || typeof arg === "number" || typeof arg === "boolean") return String(arg);
  // 普通对象/数组/函数等：绝不 JSON.stringify / util.inspect（可能含 config.data 凭据）。
  return "[redacted-object]";
}

export type SanitizingSdkLogger = {
  error: (...msg: any[]) => void;
  warn: (...msg: any[]) => void;
  info: (...msg: any[]) => void;
  debug: (...msg: any[]) => void;
  trace: (...msg: any[]) => void;
};

/** 构造脱敏 logger（形状兼容 SDK Logger 接口）。error/warn 走 console，其余静默。 */
export function createSanitizingSdkLogger(prefix = "[feishu-sdk]"): SanitizingSdkLogger {
  const emit = (sink: (...args: unknown[]) => void, args: unknown[]) => {
    // LoggerProxy 传进来的是 [原args数组]；直接调用则是 rest 参数。flat 两层都兼容。
    const parts = (args as unknown[]).flat(2).map(sanitizeSdkLogArg);
    sink(`${prefix} ${parts.join(" ")}`);
  };
  return {
    error: (...args: any[]) => emit(console.error, args),
    warn: (...args: any[]) => emit(console.warn, args),
    info: () => {},
    debug: () => {},
    trace: () => {},
  };
}