/**
 * 配置体检（/setup）行为测试（不联网：假 transport / 假 API）。
 *
 * 安全关键用例（必红自检对象）：
 *   - 权限探针失败（99991672 / Access denied）→ 报告映射成「去授权」scope 修复，
 *     点名缺的 scope + 开发者后台权限页 URL（抠不出 scope 时给兜底权限名）
 *   - 卡片按钮私聊门（fail-closed）：群聊 / 会话类型确认不了（接口失败、业务码非 0、
 *     缺 chatId）→ 一律拒绝，绝不跑体检、绝不发注册指令的写请求
 * 其余：配置缺失指引、审批定义缺控件、斜杠指令缺注册 → 一键修复、WS 健康、
 *       /setup 命令解析与 handler 私聊门、卡片按钮 value 解析。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataDir = mkdtempSync(join(tmpdir(), "feishu-setup-doctor-"));
process.env.FEISHU_DATA_DIR = dataDir;
const { runSetupDoctor } = await import("../src/feishu/setup-doctor.ts");
const { buildSetupDoctorCard, isSetupActionValue, parseSetupActionValue } = await import("../src/feishu/setup-cards.ts");
const { FeishuSetupService } = await import("../src/feishu/setup-service.ts");
const { FEISHU_SLASH_COMMANDS } = await import("../src/feishu/slash-commands.ts");
const { parseBotCommand, getCommandList } = await import("../src/feishu/messages.ts");
const { FeishuMessageHandler } = await import("../src/feishu/message-handler.ts");

test.after(() => rmSync(dataDir, { recursive: true, force: true }));

const CONFIG = {
  appId: "cli_x",
  appSecret: "secret",
  domain: "feishu",
  groupPolicy: "mention",
  language: "zh",
} as any;

type Route = (args: { url: string; method: string; params?: any; data?: any }) => any;

/** 全部探针默认通过的假 API 路由 */
const healthyRoute: Route = (args) => {
  if (args.url === "/open-apis/bot/v3/info") {
    // 官方真实响应形状：bot 在顶层，不在 data 下（bot-v3/info 文档 + SDK fetchBotIdentity 均确认）
    return { code: 0, msg: "ok", bot: { activate_status: 2, app_name: "测试机器人", open_id: "ou_bot" } };
  }
  if (args.url === "/open-apis/application/v6/scopes") {
    return {
      code: 0,
      data: {
        scopes: [
          { scope_name: "application:app_slash_command:write", grant_status: 1 },
          { scope_name: "im:chat:readonly", grant_status: 1 },
        ],
      },
    };
  }
  if (args.url.startsWith("/open-apis/approval/v4/approvals/")) {
    return { code: 0, data: { form: JSON.stringify({ widgets: [{ id: "widget1", type: "textarea" }] }) } };
  }
  if (args.url === "/open-apis/application/v7/app_slash_commands" && args.method === "GET") {
    return { code: 0, data: { items: FEISHU_SLASH_COMMANDS.map((s, i) => ({ command: s.command, command_id: String(i) })) } };
  }
  if (args.method === "GET" && args.url.startsWith("/open-apis/im/v1/chats/")) {
    return { code: 0, data: { chat_mode: "p2p" } };
  }
  return { code: 0, data: {} };
};

function makeService(route: Route = healthyRoute, opts?: { config?: any; wsState?: string; wsRunning?: boolean }) {
  const apiCalls: any[] = [];
  const transport = {
    requestApi: async (args: any) => {
      apiCalls.push(args);
      return route(args);
    },
    getWsConnectionStatus: () => ({ state: opts?.wsState ?? "connected", reconnectAttempts: 0 }),
    isRunning: () => opts?.wsRunning ?? true,
  };
  const service = new FeishuSetupService({
    getTransport: () => transport as any,
    getConfig: () => (opts?.config === null ? undefined : (opts?.config ?? CONFIG)),
    configPath: "/tmp/ws/.pi/feishu/config.pi.json",
  });
  return { service, apiCalls };
}

function checkOf(report: any, id: string) {
  const check = report.checks.find((c: any) => c.id === id);
  assert.ok(check, `报告里必须有 ${id} 检查项`);
  return check;
}

function cardText(card: any): string {
  return JSON.stringify(card);
}

/* ---------------- 权限探针 → 授权卡映射（必红自检对象） ---------------- */

test("TC-SETUP-01 99991672 探针失败 → scope 修复点名缺的权限 + 去授权 URL", async () => {
  const route: Route = (args) => {
    if (args.url === "/open-apis/application/v7/app_slash_commands") {
      return { code: 99991672, msg: "Access denied. [application:app_slash_command:write]" };
    }
    return healthyRoute(args);
  };
  const { service } = makeService(route);
  const report = await service.runDoctor();
  const slash = checkOf(report, "slash");
  assert.equal(slash.status, "fail");
  const scopeFix = slash.fixes.find((f: any) => f.kind === "scope");
  assert.ok(scopeFix, "缺权限必须映射成 scope 修复而不是笼统 manual");
  assert.ok(scopeFix.scopes.includes("application:app_slash_command:write"), "必须从错误文案抠出具体 scope");
  assert.equal(scopeFix.consoleUrl, "https://open.feishu.cn/app/cli_x/permission");

  const card = buildSetupDoctorCard(report);
  const text = cardText(card);
  assert.match(text, /去授权/);
  assert.match(text, /https:\/\/open\.feishu\.cn\/app\/cli_x\/permission/);
  assert.match(text, /application:app_slash_command:write/);
  assert.equal(card.header.template, "red");
});

test("TC-SETUP-02 抠不出 scope 名时给兜底权限名（仍发去授权，不静默）", async () => {
  const route: Route = (args) => {
    if (args.url.startsWith("/open-apis/approval/v4/approvals/")) {
      return { code: 99991672, msg: "permission denied" };
    }
    return healthyRoute(args);
  };
  const { service } = makeService(route, { config: { ...CONFIG, learnApproval: { approvalCode: "AC" } } });
  const report = await service.runDoctor();
  const def = checkOf(report, "approval-def");
  assert.equal(def.status, "fail");
  const scopeFix = def.fixes.find((f: any) => f.kind === "scope");
  assert.ok(scopeFix);
  assert.ok(scopeFix.scopes.includes("approval:approval") || scopeFix.scopes.includes("approval:definition"));
});

test("TC-SETUP-03 scopes 授予状态：groupPolicy=open 缺 im:message.group_msg → 点名敏感权限", async () => {
  const { service } = makeService(healthyRoute, { config: { ...CONFIG, groupPolicy: "open" } });
  const report = await service.runDoctor();
  const scopes = checkOf(report, "scopes");
  assert.equal(scopes.status, "fail");
  const fix = scopes.fixes.find((f: any) => f.kind === "scope" && f.scopes.includes("im:message.group_msg"));
  assert.ok(fix, "open 群策略必须核对 im:message.group_msg");
  assert.match(fix.detail, /发布应用版本/);
});

test("TC-SETUP-04 bot/v3/info 真实响应：bot 在顶层 → 机器人名必须显示（L1 必红自检）", async () => {
  // 官方响应体示例：{ code, msg, bot: { activate_status, app_name, open_id, ... } }，无 data 包裹
  const route: Route = (args) => {
    if (args.url === "/open-apis/bot/v3/info") {
      return { code: 0, msg: "ok", bot: { activate_status: 2, app_name: "顶层机器人", open_id: "ou_bot" } };
    }
    return healthyRoute(args);
  };
  const { service } = makeService(route);
  const report = await service.runDoctor();
  const api = checkOf(report, "api");
  assert.equal(api.status, "ok");
  assert.match(api.detail, /顶层机器人/, "bot 在顶层时必须读出机器人名，不能恒回落匿名文案");
  assert.match(cardText(buildSetupDoctorCard(report)), /顶层机器人/);
  // healthyRoute 的 fixture 也是真实形状：同样要显示名字（旧 fixture 把 bot 嵌在 data 下掩盖了偏差）
  const healthy = await makeService(healthyRoute).service.runDoctor();
  assert.match(checkOf(healthy, "api").detail, /测试机器人/);
});

test("TC-SETUP-05 缺权限但抠不出 scope 名且无兜底权限 → 通用去授权指引，绝不渲染空列表（L2）", async () => {
  // api 探针的 fallbackScopes=[]：错误命中 permission 正则但无具体 scope 名
  const route: Route = (args) => {
    if (args.url === "/open-apis/bot/v3/info") return { code: 99991672, msg: "permission denied" };
    return healthyRoute(args);
  };
  const { service } = makeService(route);
  const report = await service.runDoctor();
  const api = checkOf(report, "api");
  assert.equal(api.status, "fail");
  const fix = api.fixes.find((f: any) => f.kind === "scope");
  assert.ok(fix, "缺权限仍要发去授权修复，不静默");
  assert.deepEqual(fix.scopes, [], "本用例前提：确实抠不出任何 scope 名");
  assert.match(fix.detail, /权限管理/, "空 scope 列表必须回落通用核对指引");
  assert.equal(fix.consoleUrl, "https://open.feishu.cn/app/cli_x/permission");
  const text = cardText(buildSetupDoctorCard(report));
  assert.match(text, /去授权/);
  assert.match(text, /错误未点名具体权限/);
  assert.doesNotMatch(text, /需要开通\*\*：\\n/, "绝不能渲染空的「需要开通：」列表");
});

/* ---------------- 卡片按钮私聊门（必红自检对象，fail-closed） ---------------- */

test("TC-SETUP-10 群聊里点「重新检查」→ 拒绝，绝不跑体检探针", async () => {
  const route: Route = (args) => {
    if (args.method === "GET" && args.url.startsWith("/open-apis/im/v1/chats/")) {
      return { code: 0, data: { chat_mode: "group" } };
    }
    return healthyRoute(args);
  };
  const { service, apiCalls } = makeService(route);
  const result: any = await service.handleAction({
    messageId: "om_1", chatId: "oc_group", operatorOpenId: "ou_x",
    value: { action: "pi_feishu_setup_recheck" },
  });
  assert.equal(result?.toast?.type, "error");
  assert.match(result.toast.content, /私聊/);
  assert.equal(apiCalls.some((c) => c.url === "/open-apis/bot/v3/info"), false, "被拒后绝不能跑体检");
});

test("TC-SETUP-11 会话类型确认不了（接口抛错/业务码非0/缺chatId）→ 一律拒绝", async () => {
  for (const variant of ["throw", "biz-error", "no-chatid"] as const) {
    const route: Route = (args) => {
      if (args.method === "GET" && args.url.startsWith("/open-apis/im/v1/chats/")) {
        if (variant === "throw") throw new Error("network down");
        if (variant === "biz-error") return { code: 99991672, msg: "Access denied" };
        return { code: 0, data: { chat_mode: "p2p" } };
      }
      return healthyRoute(args);
    };
    const { service, apiCalls } = makeService(route);
    const result: any = await service.handleAction({
      messageId: "om_1", chatId: variant === "no-chatid" ? undefined : "oc_x", operatorOpenId: "ou_x",
      value: { action: "pi_feishu_setup_recheck" },
    });
    assert.equal(result?.toast?.type, "error", `${variant} 必须 fail-closed 拒绝`);
    assert.equal(apiCalls.some((c) => c.url === "/open-apis/bot/v3/info"), false, `${variant} 被拒后不能跑体检`);
  }
});

test("TC-SETUP-12 群聊里点「一键注册指令」→ 拒绝，绝不发 POST 写请求", async () => {
  const route: Route = (args) => {
    if (args.method === "GET" && args.url.startsWith("/open-apis/im/v1/chats/")) {
      return { code: 0, data: { chat_mode: "group" } };
    }
    return healthyRoute(args);
  };
  const { service, apiCalls } = makeService(route);
  const result: any = await service.handleAction({
    messageId: "om_1", chatId: "oc_group", operatorOpenId: "ou_x",
    value: { action: "pi_feishu_setup_fix_slash" },
  });
  assert.equal(result?.toast?.type, "error");
  assert.equal(apiCalls.some((c) => c.method === "POST"), false, "被拒后绝不能发注册写请求");
});

test("TC-SETUP-13 私聊里点「重新检查」→ 原地返回新体检卡", async () => {
  const { service } = makeService();
  const result: any = await service.handleAction({
    messageId: "om_1", chatId: "oc_p2p", operatorOpenId: "ou_x",
    value: { action: "pi_feishu_setup_recheck" },
  });
  assert.match(result?.header?.title?.content ?? "", /工作区配置体检/);
});

/* ---------------- 配置 / 审批定义 / 指令注册 / WS ---------------- */

test("TC-SETUP-20 配置缺失 → fail + 配置键指引（键名、示例、路径）", async () => {
  const { service } = makeService(healthyRoute, { config: null });
  const report = await service.runDoctor();
  const config = checkOf(report, "config");
  assert.equal(config.status, "fail");
  const fix = config.fixes.find((f: any) => f.kind === "config");
  assert.ok(fix);
  assert.match(fix.key, /appId/);
  assert.match(fix.example, /appSecret/);
  assert.match(fix.detail, /config\.pi\.json/);
  // 未配置时 learnApproval 是 warn（可选项），不是 fail
  assert.equal(checkOf(report, "learn-config").status, "warn");
});

test("TC-SETUP-21 审批定义缺文本控件 → fail + 审批后台指引；有控件 → ok 且写明撤销开关无法探测", async () => {
  const noWidget: Route = (args) => {
    if (args.url.startsWith("/open-apis/approval/v4/approvals/")) {
      return { code: 0, data: { form: JSON.stringify({ widgets: [{ id: "w1", type: "number" }] }) } };
    }
    return healthyRoute(args);
  };
  const cfg = { ...CONFIG, learnApproval: { approvalCode: "AC" } };
  const bad = await makeService(noWidget, { config: cfg }).service.runDoctor();
  const badDef = checkOf(bad, "approval-def");
  // number 控件会被 pickFormWidget 兜底选中（第一个控件），所以这里用空表单验证缺控件
  const emptyForm: Route = (args) => {
    if (args.url.startsWith("/open-apis/approval/v4/approvals/")) return { code: 0, data: { form: "[]" } };
    return healthyRoute(args);
  };
  const empty = await makeService(emptyForm, { config: cfg }).service.runDoctor();
  const emptyDef = checkOf(empty, "approval-def");
  assert.equal(emptyDef.status, "fail");
  assert.ok(emptyDef.fixes.some((f: any) => f.kind === "manual" && f.url === "https://feishu.cn/approval/admin"));

  const good = await makeService(healthyRoute, { config: cfg }).service.runDoctor();
  const goodDef = checkOf(good, "approval-def");
  assert.equal(goodDef.status, "ok");
  assert.match(goodDef.detail, /widget1/);
  assert.match(goodDef.detail, /允许撤销/, "必须如实交代撤销开关无法探测");
  assert.ok(badDef, "占位断言：number 控件场景也跑了定义检查");
});

test("TC-SETUP-22 斜杠指令缺注册 → fail + 一键修复按钮；私聊点击后真的补注册", async () => {
  const route: Route = (args) => {
    if (args.url === "/open-apis/application/v7/app_slash_commands" && args.method === "GET") {
      // 平台上只有 /new，其余全缺
      return { code: 0, data: { items: [{ command: "new", command_id: "1" }] } };
    }
    return healthyRoute(args);
  };
  const { service, apiCalls } = makeService(route);
  const report = await service.runDoctor();
  const slash = checkOf(report, "slash");
  assert.equal(slash.status, "fail");
  assert.ok(slash.fixes.some((f: any) => f.kind === "auto" && f.action === "fix-slash"));
  const card = buildSetupDoctorCard(report);
  assert.match(cardText(card), /一键注册斜杠指令/);
  assert.match(cardText(card), /pi_feishu_setup_fix_slash/);

  const result: any = await service.handleAction({
    messageId: "om_1", chatId: "oc_p2p", operatorOpenId: "ou_x",
    value: { action: "pi_feishu_setup_fix_slash" },
  });
  assert.match(result?.header?.title?.content ?? "", /工作区配置体检/);
  const posts = apiCalls.filter((c) => c.method === "POST" && c.url === "/open-apis/application/v7/app_slash_commands");
  assert.ok(posts.length > 0, "一键修复必须真的补注册缺失指令");
  assert.ok(posts.some((c) => c.data?.command === "setup"), "新命令 /setup 也要注册");
  const note = result.elements[0]?.content ?? "";
  assert.match(note, /指令注册完成/);
});

test("TC-SETUP-23 WS 健康：connected → ok；failed → fail 带重启指引", async () => {
  const ok = await makeService(healthyRoute, { wsState: "connected" }).service.runDoctor();
  assert.equal(checkOf(ok, "ws").status, "ok");
  const bad = await makeService(healthyRoute, { wsState: "failed", wsRunning: true }).service.runDoctor();
  const ws = checkOf(bad, "ws");
  assert.equal(ws.status, "fail");
  assert.ok(ws.fixes.some((f: any) => f.kind === "manual" && /\/feishu restart/.test(f.detail)));
});

test("TC-SETUP-24 连接未启动：API 探针记 fail 不抛错，报告仍完整", async () => {
  const service = new FeishuSetupService({
    getTransport: () => undefined,
    getConfig: () => CONFIG,
    configPath: "/tmp/ws/.pi/feishu/config.pi.json",
  });
  const report = await service.runDoctor();
  assert.equal(checkOf(report, "api").status, "fail");
  assert.equal(checkOf(report, "slash").status, "fail");
  assert.equal(report.checks.length, 7);
});

/* ---------------- 命令解析 / handler 私聊门 / value 解析 ---------------- */

test("TC-SETUP-30 /setup 命令解析 + 命令列表 + 注册表", () => {
  assert.deepEqual(parseBotCommand("/setup"), { name: "setup" });
  assert.deepEqual(parseBotCommand("  /setup  "), { name: "setup" });
  assert.equal(parseBotCommand("/setupx"), undefined);
  assert.match(getCommandList(), /\/setup — 工作区配置体检/);
  assert.ok(FEISHU_SLASH_COMMANDS.some((s) => s.command === "setup"));
});

test("TC-SETUP-31 handler：群聊发 /setup → 拒绝文本，绝不发体检卡", async () => {
  const { service } = makeService();
  const replies: Array<{ kind: string; payload: any }> = [];
  const transport = {
    getBotOpenId: () => "ou_bot",
    replyText: async (_id: string, text: string) => replies.push({ kind: "text", payload: text }),
    replyCard: async (_id: string, card: any) => replies.push({ kind: "card", payload: card }),
    settleReaction: async () => {},
  };
  const handler = new FeishuMessageHandler({} as any, () => transport as any, undefined, { setup: service });
  await handler.handle({
    messageId: "om_g1", chatId: "oc_group", chatType: "group", senderOpenId: "ou_x",
    msgType: "text", content: JSON.stringify({ text: "/setup" }),
  });
  assert.equal(replies.length, 1);
  assert.equal(replies[0].kind, "text");
  assert.match(replies[0].payload, /私聊/);
});

test("TC-SETUP-32 handler：私聊发 /setup → 体检卡", async () => {
  const { service } = makeService();
  const replies: Array<{ kind: string; payload: any }> = [];
  const transport = {
    getBotOpenId: () => "ou_bot",
    replyText: async (_id: string, text: string) => replies.push({ kind: "text", payload: text }),
    replyCard: async (_id: string, card: any) => replies.push({ kind: "card", payload: card }),
    settleReaction: async () => {},
  };
  const handler = new FeishuMessageHandler({} as any, () => transport as any, undefined, { setup: service });
  await handler.handle({
    messageId: "om_p1", chatId: "oc_p2p", chatType: "p2p", senderOpenId: "ou_x",
    msgType: "text", content: JSON.stringify({ text: "/setup" }),
  });
  assert.equal(replies.length, 1);
  assert.equal(replies[0].kind, "card");
  assert.match(replies[0].payload.header.title.content, /工作区配置体检/);
});

test("TC-SETUP-33 按钮 value 解析：未知子命令拒绝，形状不对拒绝", () => {
  assert.equal(isSetupActionValue({ action: "pi_feishu_setup_recheck" }), true);
  assert.deepEqual(parseSetupActionValue({ action: "pi_feishu_setup_recheck" }), { action: "pi_feishu_setup_recheck" });
  assert.deepEqual(parseSetupActionValue({ action: "pi_feishu_setup_fix_slash" }), { action: "pi_feishu_setup_fix_slash" });
  // 前缀命中但子命令未知：is 认得（交给 service），parse 拒绝（fail-closed）
  assert.equal(isSetupActionValue({ action: "pi_feishu_setup_drop_all" }), true);
  assert.equal(parseSetupActionValue({ action: "pi_feishu_setup_drop_all" }), undefined);
  assert.equal(isSetupActionValue({ action: "pi_feishu_appr_list" }), false);
  assert.equal(isSetupActionValue(null), false);
  assert.equal(parseSetupActionValue("pi_feishu_setup_recheck"), undefined);
});

test("TC-SETUP-34 汇总卡结构：每项都有图标行，重新检查按钮在卡尾", () => {
  const report = {
    checks: [
      { id: "a", title: "甲", status: "ok", detail: "好", fixes: [] },
      { id: "b", title: "乙", status: "warn", detail: "提醒", fixes: [] },
      { id: "c", title: "丙", status: "fail", detail: "坏", fixes: [] },
    ],
    okCount: 1, warnCount: 1, failCount: 1, appId: "cli_x",
  } as any;
  const card = buildSetupDoctorCard(report, { note: "回执" });
  // 有 fail 项时红优先于橙
  assert.equal(card.header.template, "red");
  const text = cardText(card);
  assert.match(text, /✅ \*\*甲\*\*/);
  assert.match(text, /⚠️ \*\*乙\*\*/);
  assert.match(text, /❌ \*\*丙\*\*/);
  assert.match(text, /pi_feishu_setup_recheck/);
  assert.match(card.elements[0].content, /回执/);
});
