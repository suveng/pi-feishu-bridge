/**
 * 配置体检（/setup）的汇总卡片：一张卡列出全部检查项（✅/❌/⚠️），
 * 每个失败项带修复动作——配置键指引、去授权链接（点名缺的 scope）、
 * 一键修复按钮（目前只有重跑斜杠指令注册）、手动步骤指引。
 *
 * 按钮 value.action 以 `pi_feishu_setup_` 开头，由 card-actions.ts 分派到
 * FeishuSetupService。**安全不靠隐藏按钮**：重新检查/一键修复都在服务端
 * 校验所在会话必须是私聊（fail-closed：会话类型确认不了也拒绝，PR #9 口径）。
 */
import { sharedCardConfig } from "./cards.ts";
import type { SetupCheck, SetupDoctorReport } from "./setup-doctor.ts";

export type SetupActionValue =
  | { action: "pi_feishu_setup_recheck" }
  | { action: "pi_feishu_setup_fix_slash" };

const ACTION_PREFIX = "pi_feishu_setup_";
const KNOWN_ACTIONS = new Set(["pi_feishu_setup_recheck", "pi_feishu_setup_fix_slash"]);

export function isSetupActionValue(value: unknown): boolean {
  return Boolean(
    value && typeof value === "object"
    && typeof (value as { action?: unknown }).action === "string"
    && ((value as { action: string }).action).startsWith(ACTION_PREFIX),
  );
}

export function parseSetupActionValue(value: unknown): SetupActionValue | undefined {
  if (!isSetupActionValue(value)) return undefined;
  const action = String((value as { action: string }).action);
  if (!KNOWN_ACTIONS.has(action)) return undefined;
  return { action } as SetupActionValue;
}

const STATUS_ICON: Record<SetupCheck["status"], string> = { ok: "✅", warn: "⚠️", fail: "❌" };

function button(label: string, value: SetupActionValue, type: "primary" | "default" = "default") {
  return { tag: "button", text: { tag: "plain_text", content: label }, type, value };
}

function linkButton(label: string, url: string) {
  return { tag: "button", text: { tag: "plain_text", content: label }, type: "primary", url };
}

function fixElements(check: SetupCheck): any[] {
  const elements: any[] = [];
  for (const fix of check.fixes) {
    if (fix.kind === "config") {
      elements.push({
        tag: "markdown",
        content: `↳ **配置键**：\`${fix.key}\`\n示例：\`${fix.example}\`\n${fix.detail}`,
      });
    } else if (fix.kind === "scope") {
      // scope 名抠不出来时回落通用指引，绝不渲染空的「需要开通：」列表
      const scopeLine = fix.scopes.length
        ? `↳ **需要开通**：${fix.scopes.map((s) => `\`${s}\``).join("、")}`
        : "↳ **需要开通**：错误未点名具体权限，请到开发者后台「权限管理」页按接口文档核对开通";
      elements.push({ tag: "markdown", content: `${scopeLine}\n${fix.detail}` });
      elements.push({ tag: "action", actions: [linkButton("去授权", fix.consoleUrl)] });
    } else if (fix.kind === "auto") {
      elements.push({ tag: "markdown", content: `↳ ${fix.detail}` });
      elements.push({
        tag: "action",
        actions: [button("一键注册斜杠指令", { action: "pi_feishu_setup_fix_slash" }, "primary")],
      });
    } else {
      elements.push({ tag: "markdown", content: `↳ ${fix.detail}` });
      if (fix.url) elements.push({ tag: "action", actions: [linkButton("打开管理后台", fix.url)] });
    }
  }
  return elements;
}

export type SetupDoctorCardOptions = {
  /** 操作结果/错误提示（一键修复后的回执等） */
  note?: string;
};

/** 体检汇总卡：单卡列出全部检查项 + 修复动作 + 重新检查按钮。 */
export function buildSetupDoctorCard(report: SetupDoctorReport, opts?: SetupDoctorCardOptions) {
  const template = report.failCount > 0 ? "red" : report.warnCount > 0 ? "orange" : "green";
  const elements: any[] = [];
  if (opts?.note) elements.push({ tag: "markdown", content: opts.note });
  elements.push({
    tag: "markdown",
    content: `**结果**：✅ ${report.okCount} 项通过｜⚠️ ${report.warnCount} 项提醒｜❌ ${report.failCount} 项待修`,
  });
  for (const check of report.checks) {
    elements.push({ tag: "hr" });
    elements.push({
      tag: "markdown",
      content: `${STATUS_ICON[check.status]} **${check.title}**\n${check.detail}`,
    });
    elements.push(...fixElements(check));
  }
  elements.push({ tag: "hr" });
  elements.push({
    tag: "action",
    actions: [button("重新检查", { action: "pi_feishu_setup_recheck" }, "primary")],
  });
  elements.push({
    tag: "markdown",
    content: "体检与修复按钮仅私聊可用；卡片被转发到群后点击会被拒绝。去授权后记得**发布应用版本**，再点「重新检查」。",
  });
  return {
    config: sharedCardConfig(),
    header: { template, title: { tag: "plain_text", content: "🩺 工作区配置体检" } },
    elements,
  };
}
