#!/usr/bin/env node
/**
 * 重启 worker：`node scripts/restart-worker.mjs <ticketPath>`
 *
 * 独立于桥接进程存在的原因——老进程必须死，新进程必须由别人拉起，
 * 而且「新进程是否真的拿到网关锁」只能由第三方观察。
 *
 * 约定（restart.ts 写票据，这里读票据）：
 *   ticket.oldPid        老 daemon 的 pid（先等它自己退，超时才 SIGTERM/SIGKILL）
 *   ticket.piBin/args    新 daemon 的启动形状（与 startDaemon 完全一致）
 *   ticket.lockPath      网关锁文件，出现在里面的 pid 才算真正接管
 *   ticket.resultPath    结果落点，新 daemon 启动时读它来回改卡片
 *
 * 这个文件是纯 .mjs：不能 import TS（daemon 由 `--experimental-strip-types` 跑的 TS，
 * worker 只想依赖 node 本体，避免启动失败把重启卡死）。
 */
import { closeSync, existsSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawn, spawnSync } from "node:child_process";

const ticketPath = process.argv[2];
if (!ticketPath) {
  console.error("[restart-worker] 缺少票据路径");
  process.exit(2);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

function writeResult(path, result) {
  const payload = JSON.stringify(result, null, 2);
  try {
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, payload, "utf8");
    renameSync(tmp, path);
    return true;
  } catch (error) {
    console.error(`[restart-worker] 写结果失败：${error instanceof Error ? error.message : String(error)}`);
    try {
      writeFileSync(path, payload, "utf8");
      return true;
    } catch {
      return false;
    }
  }
}

function isAlive(pid) {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function signal(pid, name) {
  try {
    process.kill(pid, name);
    return true;
  } catch {
    return false;
  }
}

function quoteShell(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/**
 * 锁文件里落到「我们拉起的那个进程」才算接管。
 *
 * 注意 POSIX 的启动形状是 `bash -lc 'tail -f /dev/null | exec pi …'`：
 * `spawn()` 拿到的是**外层 bash** 的 pid，真正的 daemon 是被 exec 掉的管道子进程，
 * 所以除了 pid 相等，还要认「父进程是我们」这一种（实测 bash pid 与 daemon pid 差几号）。
 */
function ownsLock(lockPath, launcherPid) {
  const locks = readJson(lockPath);
  if (!locks || typeof locks !== "object") return undefined;
  for (const entry of Object.values(locks)) {
    if (!entry || typeof entry.pid !== "number") continue;
    if (entry.pid === launcherPid) return entry.pid;
    if (parentPidOf(entry.pid) === launcherPid && isAlive(entry.pid)) return entry.pid;
  }
  return undefined;
}

function psField(pid, field) {
  if (process.platform === "win32") return undefined;
  const res = spawnSync("ps", ["-o", `${field}=`, "-p", String(pid)], { encoding: "utf8" });
  const value = res.stdout?.trim();
  return value || undefined;
}

/** Windows：读取进程命令行；失败返回 undefined（宁可跳过清理，也不盲杀）。 */
function windowsCommandLine(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  const script = `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`;
  const res = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
    { encoding: "utf8", windowsHide: true, timeout: 5000 },
  );
  const value = res.stdout?.trim();
  return value || undefined;
}

/**
 * 只允许清理「stdin holder」类 launcher：
 * - 本包的 restart-worker.mjs
 * - 工作区自定义的 run-daemon.mjs
 * 绝不杀 Pi TUI / 终端 / 其它宿主（ticket.launcherPid 可能是 process.ppid）。
 */
function isWindowsStdinHolder(command) {
  if (!command) return false;
  const normalized = command.replace(/\//g, "\\").toLowerCase();
  return (
    normalized.includes("restart-worker.mjs")
    || normalized.includes("run-daemon.mjs")
    || normalized.includes("pi_feishu_restart_worker")
  );
}

function launcherPidPath(ticket) {
  return join(dirname(ticket.logPath), "daemon-launcher.pid");
}

function clearLauncherPid(ticket, onlyIfOurPid = false) {
  try {
    const path = launcherPidPath(ticket);
    if (!existsSync(path)) return;
    if (onlyIfOurPid) {
      const info = readJson(path);
      if (!info || Number(info.launcherPid) !== process.pid) return;
    }
    rmSync(path, { force: true });
  } catch {}
}

/**
 * 收掉老 daemon 的启动壳。
 *
 * POSIX：`bash -lc 'tail -f /dev/null | exec pi …'` 里的 tail 会被 reparent，
 * 按进程组整组收。
 * Windows：worker / run-daemon.mjs 必须常驻才能把 stdin pipe 的写端握住；
 * 老 daemon 死后把对应 launcher 一并 SIGTERM，避免僵尸 holder。
 * 但 ticket.launcherPid 可能是 TUI 的 ppid —— 必须先验命令行身份再杀。
 */
function cleanupLauncher(launcherPid) {
  if (!launcherPid || launcherPid <= 1) return;
  if (process.platform === "win32") {
    if (!isAlive(launcherPid) || launcherPid === process.pid) return;
    const command = windowsCommandLine(launcherPid);
    if (!isWindowsStdinHolder(command)) {
      console.log(`[restart-worker] 跳过清理 Windows pid ${launcherPid}（非 stdin holder：${command || "unknown"}）`);
      return;
    }
    if (signal(launcherPid, "SIGTERM")) {
      console.log(`[restart-worker] 已收掉老 Windows launcher ${launcherPid}`);
    }
    return;
  }
  try {
    const command = psField(launcherPid, "command");
    if (!command || !command.includes("tail -f /dev/null")) return;
    const pgid = Number(psField(launcherPid, "pgid"));
    if (Number.isFinite(pgid) && pgid === launcherPid) {
      process.kill(-pgid, "SIGTERM");
    } else {
      process.kill(launcherPid, "SIGTERM");
    }
    console.log(`[restart-worker] 已收掉老启动壳 ${launcherPid}（含 tail）`);
  } catch (error) {
    console.error(`[restart-worker] 收老启动壳失败：${error instanceof Error ? error.message : String(error)}`);
  }
}

function parentPidOf(pid) {
  if (process.platform === "win32") return undefined;
  const res = spawnSync("ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8" });
  const ppid = Number(res.stdout?.trim());
  return Number.isFinite(ppid) && ppid > 0 ? ppid : undefined;
}

function resolvePiCliEntry() {
  const npmPrefix = process.env.APPDATA
    ? `${process.env.APPDATA}\\npm`
    : `${process.env.USERPROFILE}\\AppData\\Roaming\\npm`;
  const candidates = [
    process.env.PI_CLI_ENTRY,
    `${npmPrefix}\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\bundle\\cli.js`,
    `${npmPrefix}\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\cli.js`,
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return candidates[candidates.length - 1];
}

function writeLauncherPid(ticket, daemonPid) {
  try {
    writeFileSync(
      launcherPidPath(ticket),
      `${JSON.stringify({ launcherPid: process.pid, daemonPid, startedAt: new Date().toISOString() }, null, 2)}\n`,
      "utf8",
    );
  } catch (error) {
    console.error(`[restart-worker] 写 daemon-launcher.pid 失败：${error instanceof Error ? error.message : String(error)}`);
  }
}

function spawnDaemon(ticket) {
  const logFd = openSync(ticket.logPath, "a");
  // logPath 在实例目录下；用它反推 FEISHU_DATA_DIR，与 startDaemon 显式传目录对齐。
  const dataDir = dirname(ticket.logPath);
  if (process.platform === "win32") {
    const piCliEntry = resolvePiCliEntry();
    const child = spawn(process.execPath, [piCliEntry, ...ticket.args], {
      detached: true,
      cwd: ticket.cwd,
      env: { ...process.env, PI_FEISHU_DAEMON: "1", FEISHU_DATA_DIR: dataDir },
      stdio: ["pipe", logFd, logFd],
      windowsHide: true,
    });
    // 保持 stdin 打开，等价于 Linux 侧 `tail -f /dev/null |`。
    // 注意：本 worker 在 Windows 上必须常驻握住 pipe 写端；若 worker 退出，
    // stdin EOF → pi --mode rpc 立刻退出（表现为 /restart 卡片成功但桥接秒断）。
    if (child.stdin) child.stdin.resume();
    closeSync(logFd);
    return child;
  }
  const command = `tail -f /dev/null | exec ${quoteShell(ticket.piBin)} ${ticket.args.map(quoteShell).join(" ")}`;
  const child = spawn("bash", ["-lc", command], {
    detached: true,
    cwd: ticket.cwd,
    env: { ...process.env, PI_FEISHU_DAEMON: "1", FEISHU_DATA_DIR: dataDir },
    stdio: ["ignore", logFd, logFd],
  });
  closeSync(logFd);
  return child;
}

async function main() {
  const ticket = readJson(ticketPath);
  if (!ticket || ticket.version !== 1) {
    console.error(`[restart-worker] 票据不可读：${ticketPath}`);
    return { stayAlive: false };
  }
  const resultPath = ticket.resultPath;
  const started = Date.now();
  const finish = (result) => writeResult(resultPath, { version: 1, at: Date.now(), elapsedMs: Date.now() - started, ...result });

  console.log(`[restart-worker] 票据 ${ticketPath} · 老 pid ${ticket.oldPid} · cwd ${ticket.cwd}`);

  // 1) 等老进程自己退（它发完「重启中」卡片、拉完我们就 return，正常 1s 内就没了）
  // 票据里的 launcherPid 是老 daemon 退出前记下的（最可靠）；老版本票据没有这个字段，
  // 退回现查 ppid（只有在老 daemon 还没退时才有意义）。
  const oldLauncherPid = ticket.launcherPid || parentPidOf(ticket.oldPid);
  const exitDeadline = Date.now() + 15_000;
  while (Date.now() < exitDeadline && isAlive(ticket.oldPid)) {
    if (Date.now() - started > 5_000) signal(ticket.oldPid, "SIGTERM");
    if (Date.now() - started > 10_000) signal(ticket.oldPid, "SIGKILL");
    await sleep(100);
  }
  if (isAlive(ticket.oldPid)) {
    console.error(`[restart-worker] 老进程 ${ticket.oldPid} 杀不掉，放弃重启`);
    finish({ ok: false, error: `老桥接进程（pid ${ticket.oldPid}）无法结束，请在终端用 /feishu restart 重试` });
    return { stayAlive: false };
  }
  console.log(`[restart-worker] 老进程已退出，耗时 ${Date.now() - started}ms`);
  cleanupLauncher(oldLauncherPid);

  // 2) 按同一 spec 拉新 daemon
  rmSync(ticket.resultPath, { force: true });
  let child;
  try {
    child = spawnDaemon(ticket);
  } catch (error) {
    finish({ ok: false, error: `新桥接进程启动失败：${error instanceof Error ? error.message : String(error)}` });
    return { stayAlive: false };
  }
  const newPid = child.pid;
  let exited = false;
  let stayAlive = false;
  const onChildExit = (code, sig) => {
    exited = true;
    console.error(`[restart-worker] 新进程 ${newPid} 退出 code=${code} sig=${sig}`);
    if (stayAlive) {
      clearLauncherPid(ticket, true);
      process.exit(0);
    }
  };
  child.on("exit", onChildExit);
  // Windows 上绝不能 unref：worker 必须活着握住 stdin pipe。
  if (process.platform !== "win32") child.unref();
  console.log(`[restart-worker] 新进程 pid ${newPid}，等待网关锁`);

  // 3) 等网关锁落到新 pid（启动重试退避最长约 15s，这里留 45s）
  const lockDeadline = Date.now() + 45_000;
  while (Date.now() < lockDeadline) {
    if (exited) {
      finish({ ok: false, error: `新桥接进程启动后立即退出（pid ${newPid}），详见 ${ticket.logPath}` });
      clearLauncherPid(ticket, true);
      return { stayAlive: false };
    }
    const lockPid = ownsLock(ticket.lockPath, newPid);
    if (lockPid) {
      console.log(`[restart-worker] 已接管网关锁（pid ${lockPid}，launcher ${newPid}），耗时 ${Date.now() - started}ms`);
      if (process.platform === "win32") {
        // 拿锁成功后再写 pid 文件，避免失败路径留下陈旧记录。
        writeLauncherPid(ticket, lockPid);
        finish({ ok: true, newPid: lockPid, launcherPid: process.pid });
        stayAlive = true;
        // 若在设置 stayAlive 前已经退出，立刻收尾，避免 setInterval 僵尸挂起。
        if (exited || child.exitCode !== null || child.signalCode !== null) {
          clearLauncherPid(ticket, true);
          process.exit(0);
        }
        setInterval(() => {}, 1 << 30);
        return { stayAlive: true };
      }
      finish({ ok: true, newPid: lockPid, launcherPid: newPid });
      return { stayAlive: false };
    }
    await sleep(250);
  }
  finish({ ok: false, error: `新进程 ${newPid} 45s 内未拿到网关锁，详见 ${ticket.logPath}` });
  clearLauncherPid(ticket, true);
  // 超时仍在跑的新进程交给下一轮 / 用户处理；本 worker 不再握住它（Windows 上也会离开）。
  // 若仍活着，主动结束以免变成无 holder 的孤儿（stdin 会随本进程退出而 EOF）。
  if (process.platform === "win32" && isAlive(newPid)) {
    signal(newPid, "SIGTERM");
  }
  return { stayAlive: false };
}

main()
  .then((result) => {
    if (!result?.stayAlive) process.exit(0);
  })
  .catch((error) => {
    console.error(`[restart-worker] 未捕获异常：${error instanceof Error ? error.stack || error.message : String(error)}`);
    process.exit(0);
  });
