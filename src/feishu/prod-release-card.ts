/**
 * 「发版并关闭任务集」的确认卡 + 点击处理。
 *
 * 为什么必须二次确认（2026-12-11 黄智样拍板）：这个按钮会真跑各端生产发版脚本，
 * 点错一次就把半个仓库发上生产。所以「点按钮」只做一件事 —— 把**要发什么**摊开给人看：
 * 任务集内哪些需求、归属哪些端、按什么顺序发、当前 HEAD 与迁移数、预估耗时；再点「确认」才动手。
 *
 * 三个不可让步：
 * - 点「确认」后**重算一遍计划**（卡可能挂了几分钟，期间集内容 / 分支 / 工作区都可能变）；
 * - 卡片回调是同步等 URL 的，**先回执再后台跑**，绝不 await 整个发版；
 * - 计划不通过时**不渲染确认按钮**，只列原因 —— 允许点「重新检查」修正后重试。
 */
import { debugLog } from "./debug.ts";
import { backToPoolRow, buttonRow, panelButton } from "./pool-panel-ui.ts";
import { buildProdReleasePlan, type ProdReleasePlan } from "./prod-release-plan.ts";
import { runProdRelease } from "./prod-release-run.ts";
import type { FeishuTransport } from "./transport.ts";

/** 「确认发生产并关集」按钮的 op：与打开确认卡（面板上的「发版并关闭任务集」）分开，否则点一下就直接发 */
export const PROD_RELEASE_GO_OP = "prod-release-go";
/** 「取消」按钮的 op：只回执一句，不发版也不关集 */
export const PROD_RELEASE_CANCEL_OP = "prod-release-cancel";

export type ProdReleaseCardAction = {
  op: typeof PROD_RELEASE_GO_OP | typeof PROD_RELEASE_CANCEL_OP;
  collection: string;
  cwd: string;
};

/** 卡片 value 解析：非法一律 undefined（陌生人构造的 value 不能把发版带偏） */
export function isProdReleaseActionValue(value: unknown): value is ProdReleaseCardAction {
  if (!value || typeof value !== "object") return false;
  const raw = value as Record<string, unknown>;
  if (raw.op !== PROD_RELEASE_GO_OP && raw.op !== PROD_RELEASE_CANCEL_OP) return false;
  return typeof raw.collection === "string" && raw.collection.length > 0 && typeof raw.cwd === "string" && raw.cwd.length > 0;
}

function plain(text: string): object {
  return { tag: "plain_text", content: text };
}

/** 成员明细一行：名称（需求ID）· 当前阶段 · 端 */
function memberLine(task: ProdReleasePlan["tasks"][number]): string {
  const ends = task.ends.length > 0 ? task.ends.join("/") : "未声明端";
  return `• ${task.name}（${task.id}）· ${task.stage} · ${ends}`;
}

/**
 * 确认卡。`plan.ok` 为假时整张卡只讲「为什么不能发」，不出现确认按钮。
 */
export function buildProdReleaseCard(input: { plan: ProdReleasePlan; cwd: string }): Record<string, unknown> {
  const { plan, cwd } = input;
  const elements: object[] = [];
  if (!plan.ok) {
    const lines = [`任务集「${plan.collection}」现在还不能发生产：`];
    for (const reason of plan.reasons) lines.push(`• ${reason}`);
    lines.push(`补齐后再点「重新检查」。只想归档关集不发代码，用文本命令 \`/version-complete ${plan.collection}\`。`);
    elements.push({ tag: "markdown", content: lines.join("\n") });
    elements.push(
      buttonRow([panelButton("重新检查", { op: PROD_RELEASE_GO_OP, collection: plan.collection, cwd }, "primary")]),
    );
    // 这张卡是把面板整张换过来的，必须留回面板的路（2026-12-11 黄智样反馈）
    elements.push(backToPoolRow(cwd));
    return {
      schema: "2.0",
      config: { wide_screen_mode: true, update_multi: true },
      header: { template: "red", title: plain(`不能发版 · ${plan.collection}`) },
      body: { elements },
    };
  }

  const heads = [
    `**任务集**：${plan.collection}（${plan.tasks.length} 条需求）`,
    `**代码版本**：${plan.branch}@${plan.head.slice(0, 8)}${plan.migrations.length > 0 ? `（含 ${plan.migrations.length} 个迁移）` : ""}`,
    `**发版顺序**：${plan.targets.map((t) => t.label).join(" → ")}`,
    `**预估耗时**：约 ${plan.estimateMinutes} 分钟（串行，任一端失败立刻停下并保留任务集）`,
  ];
  elements.push({ tag: "markdown", content: heads.join("\n") });

  const members = plan.tasks.slice(0, 10).map(memberLine);
  if (plan.tasks.length > members.length) members.push(`…另有 ${plan.tasks.length - members.length} 条`);
  elements.push({ tag: "markdown", content: `**本次要发的需求**\n${members.join("\n")}` });

  if (plan.migrations.length > 0) {
    const names = plan.migrations.slice(0, 5).join("\n");
    const more = plan.migrations.length > 5 ? `\n…另有 ${plan.migrations.length - 5} 个` : "";
    elements.push({
      tag: "markdown",
      content: `**迁移文件**（基线 ${plan.migrationsBase}，⚠️ 生产库结构变更，执行后不可回滚）\n${names}${more}`,
    });
  } else if (!plan.migrationsBase) {
    // 读不到基线时不能冒充「无迁移」——静默失败最贵
    elements.push({
      tag: "markdown",
      content: "⚠️ 读不到 rust_server 的最近生产 tag，因此判断不了本次是否带迁移；点确认前请自己看一眼 `rust_server/migrations/`。",
    });
  }
  if (!plan.inWindow) {
    elements.push({
      tag: "markdown",
      content: "⚠️ 现在是**发版窗口之外**（工作日 12:00 之后、周末除外），发版期间后台与客户端可能短暂中断，确认人群在线情况再点。",
    });
  }
  elements.push({ tag: "markdown", content: "确认后开始串行发生产；全部成功才会把任务集归档并关闭。" });
  elements.push(
    buttonRow([
      panelButton("确认发生产并关集", { op: PROD_RELEASE_GO_OP, collection: plan.collection, cwd }, "primary"),
      panelButton("取消", { op: PROD_RELEASE_CANCEL_OP, collection: plan.collection, cwd }),
    ]),
  );
  // 确认卡 / 取消后的结果卡都是把面板换掉的整卡，底部统一留「← 返回任务池」
  elements.push(backToPoolRow(cwd));
  return {
    schema: "2.0",
    config: { wide_screen_mode: true, update_multi: true },
    header: { template: "orange", title: plain(`发版并关闭任务集 · ${plan.collection}`) },
    body: { elements },
  };
}

/** 已取消 / 运行中的轻量结果卡（替换掉确认卡，避免用户再点一次）；带 cwd 才有回面板的按钮 */
function buildResultCard(
  title: string,
  content: string,
  template: "grey" | "blue",
  cwd: string,
): Record<string, unknown> {
  return {
    schema: "2.0",
    config: { wide_screen_mode: true },
    header: { template, title: plain(title) },
    body: { elements: [{ tag: "markdown", content }, backToPoolRow(cwd)] },
  };
}

/**
 * 卡片点击处理。返回卡片 = 用回调响应就地替换当前卡（交互期间 `im.message.patch` 会被飞书丢弃，
 * 见 card-actions.ts 里同一段说明）；返回 undefined = 不改卡。
 */
export async function handleProdReleaseCardAction(input: {
  action: { value: unknown; chatId?: string; messageId?: string; operatorOpenId?: string };
  transport: FeishuTransport;
}): Promise<object | void> {
  const { action, transport } = input;
  const value = action.value;
  if (!isProdReleaseActionValue(value)) return;
  const chatId = action.chatId ?? "";

  if (value.op === PROD_RELEASE_CANCEL_OP) {
    await transport.sendText(chatId, `已取消：任务集「${value.collection}」没有发版，也没有关闭。`);
    debugLog("feishu.prod_release.cancelled", { collection: value.collection });
    return buildResultCard("已取消", `任务集「${value.collection}」没有发版，也没有关闭。`, "grey", value.cwd);
  }

  // 确认后重算：卡可能挂了几分钟，集内容 / 分支 / 工作区状态都会变
  const plan = buildProdReleasePlan({ cwd: value.cwd, collection: value.collection });
  if (!plan.ok) {
    debugLog("feishu.prod_release.recheck_failed", { collection: value.collection, reasons: plan.reasons });
    await transport.sendText(chatId, `没发：条件已变化\n${plan.reasons.map((r) => `• ${r}`).join("\n")}`);
    return buildProdReleaseCard({ plan, cwd: value.cwd });
  }

  await transport.sendText(
    chatId,
    `🚀 已确认，开始发版：任务集「${plan.collection}」，${plan.targets.length} 个端，预估 ${plan.estimateMinutes} 分钟。进度会逐条报在这里。`,
  );
  debugLog("feishu.prod_release.confirmed", { collection: value.collection, targets: plan.targets.map((t) => t.key) });

  void runProdRelease({
    transport,
    chatId,
    plan,
    operatorOpenId: action.operatorOpenId,
  }).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    debugLog("feishu.prod_release.crash", { collection: value.collection, error: message });
    return transport.sendText(chatId, `发版过程异常中断：${message}\n任务集没有关闭，日志在 .pi/feishu/prod-release/。`);
  });

  const running = [
    `**发版进行中**：${plan.targets.map((t) => t.label).join(" → ")}。`,
    "每端完成都会在会话里报一次；全部成功后才归档并关闭任务集。",
    "中途失败会立刻停下并保留任务集，修好后重新点面板上的「发版并关闭任务集」即可（已发的端可原地重跑）。",
  ].join("\n");
  return buildResultCard(`发版中 · ${plan.collection}`, running, "blue", value.cwd);
}
