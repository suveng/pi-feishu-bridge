/**
 * 发版审查结论 → 完整的 .md 文件 → 开发通知群。
 *
 * 背景（2026-12-11 黄智样定）：「发版审查发送到开发通知群的可以使用 md 文档，现在发的审查结果是不完整的并且格式不好看」。
 * 之前走 webhook 纯文本，为免刷屏把每套结论压成 320 字、总 3000 字、最多 5 段 —— 这就是「不完整」的来源。
 *
 * 为什么改成机器人发文件：自定义机器人 webhook 只能发 text / post / image / interactive，发不了文件；
 * 机器人（KK）发文件走 `im/v1/files` + `im/v1/messages(msg_type=file)`，需要机器人已在群里。
 * 代价：机器人不在群里时发不出去 —— 这种情况必须明确报错（由调用方回退 webhook 文本），不许静默失败。
 */
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveChat } from "./announce-chat.ts";
import { debugLog } from "./debug.ts";
import type { ReviewRunResult } from "./release-review-runner.ts";
import type { FeishuTransport } from "./transport.ts";

/** 审查结论固定发到这个名字的群（用户 2026-12-11 指定） */
/** 群的真实名字就叫「开发通知」（不是「开发通知群」）；配了 devNotifyChatId 时根本用不到它 */
export const DEV_NOTIFY_GROUP_NAME = "开发通知";

/** 生成时间用上海时区展示：群里的人看的是本地时间，UTC 会造成「昨天的审查」误读 */
function formatAt(at: Date): string {
  const parts = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(at);
  const pick = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return `${pick("year")}-${pick("month")}-${pick("day")} ${pick("hour")}:${pick("minute")}`;
}

/** 文件名：带版本与时间，下载下来一堆同名文件也能分清是哪一轮 */
export function reviewMarkdownFileName(version: string, at = new Date()): string {
  const stamp = formatAt(at).replace(/[-: ]/g, "").slice(0, 12);
  const safeVersion = version.trim().replace(/[^\w.-]+/g, "_") || "unknown";
  return `发版审查-${safeVersion}-${stamp}.md`;
}

/** 表格单元格里的 `|` 会把列撑破，换行也会断行：统一转义 */
function cell(text: string): string {
  return text.replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim();
}

/**
 * 拼完整的 markdown 报告：顶部汇总表 + 每套结论原文（不再截断）+ 失败原因。
 * 纯函数，单测直接比对结构；文件大小由飞书 30MB 上限兜底（审查结论远小于它）。
 */
export function buildReviewMarkdown(input: {
  version: string;
  needCount: number;
  results: ReviewRunResult[];
  operator?: string;
  at?: Date;
}): string {
  const at = input.at ?? new Date();
  const passed = input.results.filter((item) => item.ok).length;
  const failed = input.results.length - passed;
  const lines: string[] = [];
  lines.push(`# 发版审查结果 · ${input.version}`, "");
  lines.push(`- 生成时间：${formatAt(at)}`);
  lines.push(`- 待发布需求：${input.needCount} 条`);
  lines.push(`- 审查套数：${input.results.length}（通过 ${passed}，失败 ${failed}）`);
  if (input.operator) lines.push(`- 操作人：${input.operator}`);
  lines.push("");
  if (input.results.length === 0) {
    lines.push("本轮没有跑任何一套审查。", "");
    return lines.join("\n");
  }
  lines.push("## 汇总", "", "| # | 审查套 | 结果 | 摘要 |", "| --- | --- | --- | --- |");
  input.results.forEach((item, index) => {
    const mark = item.ok ? "✅ 通过" : "❌ 失败";
    const summary = item.ok ? cell(firstLine(item.answer ?? "") || "（模型没有输出结论）") : cell(item.error ?? "未知原因");
    lines.push(`| ${index + 1} | ${cell(item.kindName)} | ${mark} | ${summary} |`);
  });
  lines.push("");
  input.results.forEach((item, index) => {
    lines.push(`## ${index + 1}. ${item.kindName} ${item.ok ? "✅" : "❌"}`, "");
    if (!item.ok) {
      lines.push("失败原因：", "", "```text", (item.error ?? "未知原因").trim(), "```", "");
      return;
    }
    const answer = (item.answer ?? "").trim();
    lines.push(answer || "（模型没有输出结论）", "");
  });
  return lines.join("\n");
}

/** 取正文第一行非空内容，用作汇总表摘要 */
function firstLine(text: string): string {
  const line = text
    .split("\n")
    .map((row) => row.replace(/^[#>\-*\s]+/, "").trim())
    .find(Boolean);
  return (line ?? "").slice(0, 120);
}

/**
 * 把 markdown 写成临时文件、上传、以文件消息发到群。
 *
 * 失败一律返回 error（不抛）：审查结论发不出去不该让整轮审查失败，调用方回退 webhook 文本。
 * 临时文件一定删掉：daemon 常驻，几轮审查后 /tmp 里会堆成品。
 */
export async function sendReviewMarkdownToGroup(input: {
  transport: FeishuTransport;
  markdown: string;
  fileName: string;
  chatId?: string;
  groupName?: string;
}): Promise<{ ok: boolean; error?: string; chatId?: string }> {
  const groupName = input.groupName ?? DEV_NOTIFY_GROUP_NAME;
  const chat = await resolveChat(input.transport, { chatId: input.chatId, groupName });
  if (!chat.ok || !chat.chatId) return { ok: false, error: chat.error ?? `没找到【${groupName}】` };
  const chatId = chat.chatId;
  let dir: string | undefined;
  let filePath: string | undefined;
  try {
    dir = mkdtempSync(join(tmpdir(), "feishu-review-"));
    filePath = join(dir, input.fileName);
    writeFileSync(filePath, input.markdown, "utf8");
    const fileKey = await input.transport.uploadFileResource(filePath);
    if (!fileKey) return { ok: false, error: "上传 .md 文件失败（检查 im:resource 权限或网络）" };
    await input.transport.requestApi({
      url: "/open-apis/im/v1/messages",
      method: "POST",
      params: { receive_id_type: "chat_id" },
      data: { receive_id: chatId, msg_type: "file", content: JSON.stringify({ file_key: fileKey }) },
    });
    debugLog("feishu.release.review_file_sent", { groupName, chatId, fileName: input.fileName, bytes: input.markdown.length });
    return { ok: true, chatId };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    debugLog("feishu.release.review_file_failed", { groupName, chatId, error: message });
    return { ok: false, error: `发文件到【${groupName}】失败：${message}`, chatId };
  } finally {
    if (filePath) {
      try {
        unlinkSync(filePath);
      } catch {
        // 文件已被删/不存在都不影响结果，静默即可
      }
    }
    if (dir) {
      try {
        rmdirSync(dir);
      } catch {
        // 目录里若有残留文件会失败，留待系统清理，不影响发送结果
      }
    }
  }
}
