/**
 * 安装漂移检测：长期运行的 daemon 可能仍在执行「已被替换掉」的 Pi 代码。
 *
 * 2026-12-12 事故：桥接 daemon 于两天前启动（那时 pi 1.8.0），之后 `pi update` 把
 * `install/releases/1.8.0` 整个删掉。进程本身还活着，但 pi 的 bundle chunk 是**按需懒加载**的，
 * 第一次需要 `openai-responses-*.js` 时才去 import 那个早已不存在的文件：
 *
 *   ERR_MODULE_NOT_FOUND .../install/releases/1.8.0/.../chunks/openai-responses-AVMLOXIQ.js
 *
 * 结果是这一轮 assistant 消息 stopReason=error、content 为空，飞书侧只看到 "No response."。
 * 这类故障只在「某个此前没被加载过的代码路径」被走到时才触发，可以潜伏好几天。
 *
 * 本模块只做**判定**，不负责重启：重启走既有的 `requestRestart`（票据 + worker + 回执）。
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const RELEASES_SEGMENT = "/install/releases/";
const PI_PACKAGE = "@earendil-works/pi-coding-agent";

export type InstallDrift = {
  /** 正在运行的 release 目录（从已加载模块的解析路径反推） */
  runningRelease?: string;
  /** 磁盘上 current-version 指向的 release 目录（重启后会运行的版本） */
  installedRelease?: string;
  /** 两者都存在且不一致时为 true；任一未知一律视为「无法判定」= false */
  drifted: boolean;
};

/** 从任一模块的绝对路径反推 `.../install/releases/<version>`；不在 managed 安装里返回 undefined。 */
export function releaseDirFromPath(resolvedPath: string | undefined): string | undefined {
  if (!resolvedPath) return undefined;
  const normalized = resolvedPath.replace(/\\/g, "/");
  const idx = normalized.indexOf(RELEASES_SEGMENT);
  if (idx === -1) return undefined;
  const rest = normalized.slice(idx + RELEASES_SEGMENT.length);
  const version = rest.split("/")[0];
  if (!version || version === "." || version === "..") return undefined;
  return `${normalized.slice(0, idx)}${RELEASES_SEGMENT}${version}`;
}

/** `.../releases/1.9.1` → `1.9.1` */
export function versionOfRelease(release: string | undefined): string | undefined {
  if (!release) return undefined;
  const parts = release.replace(/\\/g, "/").split("/");
  const idx = parts.lastIndexOf("releases");
  const version = idx === -1 ? undefined : parts[idx + 1];
  return version || undefined;
}

/** 默认实现：解析自身依赖的 pi 包，得到进程**实际加载**的那份代码位置。 */
function defaultResolvePiPackage(): string | undefined {
  try {
    // import.meta.resolve 返回 file:// URL；jiti/CJS 宿主下不存在时由外层 catch 兜底
    const resolved = (import.meta as { resolve?: (specifier: string) => string }).resolve?.(PI_PACKAGE);
    return resolved ? fileURLToPath(resolved) : undefined;
  } catch {
    return undefined;
  }
}

/** 默认实现：读 `<agentDir>/install/current-version`（pi 的 managed 安装指针）。 */
function defaultReadCurrentVersion(agentDir: string): string | undefined {
  try {
    const raw = readFileSync(join(agentDir, "install", "current-version"), "utf8").trim();
    return raw || undefined;
  } catch {
    return undefined;
  }
}

export type DetectOptions = {
  /** 注入：返回**正在运行**的 pi 包入口绝对路径 */
  resolvePiPackage?: () => string | undefined;
  /** 注入：返回磁盘上 current-version 的内容 */
  readCurrentVersion?: () => string | undefined;
  /** 注入：pi agent 目录，默认 `$PI_AGENT_DIR` 或 `~/.pi/agent` */
  agentDir?: string;
};

/** 判定当前进程是否跑在「已不是最新」的 release 上。 */
export function detectInstallDrift(options: DetectOptions = {}): InstallDrift {
  const agentDir = options.agentDir ?? process.env.PI_AGENT_DIR ?? join(homedir(), ".pi/agent");
  const runningRelease = releaseDirFromPath((options.resolvePiPackage ?? defaultResolvePiPackage)());
  const version = (options.readCurrentVersion ?? (() => defaultReadCurrentVersion(agentDir)))();
  const installedRelease = version
    ? join(agentDir, "install", "releases", version).replace(/\\/g, "/")
    : undefined;
  return {
    runningRelease,
    installedRelease,
    drifted: Boolean(runningRelease && installedRelease && runningRelease !== installedRelease),
  };
}
