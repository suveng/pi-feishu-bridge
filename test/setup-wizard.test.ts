/**
 * /setup 引导向导行为测试（不联网：假 transport / 临时目录真文件）。
 *
 * 安全关键用例（必红自检对象：把对应门拆掉这些用例必须变红）：
 *   - TC-WIZ-05 Path A 确认门：没经过 /setup create 风险告知，confirm-create 绝不 POST 创建；
 *   - TC-WIZ-07/08 owner 门：非发起人的命令/按钮一律拒绝，零写请求；
 *   - TC-WIZ-09 私聊门（fail-closed）：群聊 / 会话类型确认不了（抛错/业务码非0/缺chatId）
 *     → 拒绝，绝不创建定义、绝不写配置；
 *   - TC-WIZ-03/04/06 探针门：人类步骤探针不通过绝不前进。
 * 其余：命令解析与命令/按钮等价、状态持久化恢复、config 合并保留其余键、
 *       env 模式诚实拒绝、卡片诚实口径（不承诺全自动 / 删不掉告诫 / 重启提示）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// 隔离实例数据目录（dedupe/config 路径）：handler 集成用例不得碰真实工作区的 .pi/feishu
const dataDir = mkdtempSync(join(tmpdir(), "feishu-wizard-data-"));
process.env.FEISHU_DATA_DIR = dataDir;

const { FeishuSetupWizardService } = await import("../src/feishu/setup-wizard-service.ts");
const { SetupWizardStore } = await import("../src/feishu/setup-wizard-store.ts");
const {
  parseSetupWizardCommand,
  buildApprovalCreatePayload,
  consoleAuthUrl,
  normalizeWizardState,
  SETUP_WIZARD_USAGE,
} = await import("../src/feishu/setup-wizard.ts");
const {
  isSetupWizardActionValue,
  parseSetupWizardActionValue,
} = await import("../src/feishu/setup-wizard-cards.ts");
const { isSetupActionValue } = await import("../src/feishu/setup-cards.ts");
const { FeishuSetupService } = await import("../src/feishu/setup-service.ts");
const { FEISHU_SLASH_COMMANDS } = await import("../src/feishu/slash-commands.ts");
const { parseBotCommand, getCommandList } = await import("../src/feishu/messages.ts");
const { FeishuMessageHandler } = await import("../src/feishu/message-handler.ts");
const { readJson, writeJson } = await import("../src/feishu/config.ts");

const OWNER = "ou_owner";
const OTHER = "ou_other";
const dirs: string[] = [];

test.after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
});

type Route = (args: { url: string; method: string; params?: any; data?: any }) => any;

/** 每个用例独立临时目录：真 config 文件 + 真向导状态文件，验证落盘与合并 */
function makeFixture(opts?: {
  scopes?: string[];
  published?: boolean;
  definition?: any;
  createResponse?: any;
  config?: Record<string, unknown>;
  chatRoute?: Route;
}) {
  const dir = mkdtempSync(join(tmpdir(), "feishu-wizard-"));
  dirs.push(dir);
  const configPath = join(dir, "config.pi.json");
  writeJson(configPath, opts?.config ?? { appId: "cli_x", appSecret: "s", domain: "feishu", groupPolicy: "mention" });
  const granted = opts?.scopes ?? ["approval:approval", "im:chat", "application:app_slash_command:write"];
  const published = opts?.published ?? true;
  const apiCalls: any[] = [];
  const route: Route = (args) => {
    if (args.url === "/open-apis/application/v6/scopes") {
      return { code: 0, data: { scopes: granted.map((s) => ({ scope_name: s, grant_status: 1 })) } };
    }
    if (args.url.startsWith("/open-apis/approval/v4/instances/PI_SETUP_WIZARD_PROBE")) {
      return published
        ? { code: 1390001, msg: "instance not found" }
        : { code: 99991672, msg: "Access denied. One of the following scopes is required: [approval:approval]" };
    }
    if (args.url === "/open-apis/approval/v4/approvals" && args.method === "POST") {
      return opts?.createResponse ?? { code: 0, data: { approval_code: "AC_NEW" } };
    }
    if (args.url.startsWith("/open-apis/approval/v4/approvals/") && args.method === "GET") {
      return opts?.definition ?? { code: 0, data: { form: JSON.stringify([{ id: "widget_body", type: "textarea" }]) } };
    }
    if (args.url.endsWith("/subscribe") && args.method === "POST") return { code: 0, data: {} };
    if (args.url === "/open-apis/bot/v3/info") return { code: 0, msg: "ok", bot: { app_name: "测试机器人" } };
    if (args.url === "/open-apis/application/v7/app_slash_commands" && args.method === "GET") {
      return { code: 0, data: { items: FEISHU_SLASH_COMMANDS.map((s, i) => ({ command: s.command, command_id: String(i) })) } };
    }
    if (args.method === "GET" && args.url.startsWith("/open-apis/im/v1/chats/")) {
      return opts?.chatRoute ? opts.chatRoute(args) : { code: 0, data: { chat_mode: "p2p" } };
    }
    return { code: 0, data: {} };
  };
  const transport = {
    requestApi: async (args: any) => {
      apiCalls.push(args);
      return route(args);
    },
    getWsConnectionStatus: () => ({ state: "connected", reconnectAttempts: 0 }),
    isRunning: () => true,
  };
  const store = new SetupWizardStore(join(dir, "setup-wizard.pi.json"));
  const service = new FeishuSetupWizardService({
    getTransport: () => transport as any,
    getConfig: () => readJson<any>(configPath, undefined),
    configPath,
    store,
  });
  return { service, store, apiCalls, configPath, dir, transport };
}

let msgSeq = 0;
function msg(text: string, sender = OWNER, chatType: "p2p" | "group" = "p2p") {
  msgSeq += 1;
  return {
    messageId: `om_${msgSeq}`, chatId: chatType === "p2p" ? "oc_p2p" : "oc_group", chatType,
    senderOpenId: sender, msgType: "text", content: JSON.stringify({ text }),
  } as any;
}

/** 走真实命令解析链路（parseBotCommand → wizard 子命令），保证命令配置与卡片等价 */
async function run(f: ReturnType<typeof makeFixture>, text: string, sender = OWNER, chatType: "p2p" | "group" = "p2p") {
  const parsed = parseBotCommand(text);
  assert.equal(parsed?.name, "setup", `${text} 必须解析为 setup 命令`);
  return f.service.handleCommand(msg(text, sender, chatType), (parsed as any).wizard ?? { kind: "wizard" });
}

function action(f: ReturnType<typeof makeFixture>, actionName: string, operator = OWNER, chatId: string | undefined = "oc_p2p") {
  return f.service.handleAction({
    messageId: "om_btn", chatId, operatorOpenId: operator,
    value: { action: actionName },
  });
}

function cardText(card: any): string {
  return JSON.stringify(card);
}

function postsTo(f: ReturnType<typeof makeFixture>, urlPart: string) {
  return f.apiCalls.filter((c) => c.method === "POST" && c.url.includes(urlPart));
}

/** 创建定义的 POST（精确 URL，不含 /:code/subscribe） */
function createPosts(f: ReturnType<typeof makeFixture>) {
  return f.apiCalls.filter((c) => c.method === "POST" && c.url === "/open-apis/approval/v4/approvals");
}

/** 把向导推进到阶段 3（权限已授予 + 已发版的 fixture） */
async function atPhase3(opts?: Parameters<typeof makeFixture>[0]) {
  const f = makeFixture(opts);
  const card: any = await run(f, "/setup wizard");
  assert.match(card.header.title.content, /创建审批定义/, "前置探针全过应直达阶段 3");
  assert.equal(f.store.get()?.phase, 3);
  return f;
}

/* ---------------- 命令解析 / 注册表 ---------------- */

test("TC-WIZ-01 命令解析：裸 /setup 仍是体检；子命令全解析；未知回用法", () => {
  assert.deepEqual(parseBotCommand("/setup"), { name: "setup" });
  assert.deepEqual(parseBotCommand("/setup wizard"), { name: "setup", wizard: { kind: "wizard" } });
  assert.deepEqual(parseBotCommand("/setup done"), { name: "setup", wizard: { kind: "done" } });
  assert.deepEqual(parseBotCommand("/setup code AC1"), { name: "setup", wizard: { kind: "code", code: "AC1" } });
  assert.deepEqual(parseBotCommand("/setup create"), { name: "setup", wizard: { kind: "create" } });
  assert.deepEqual(parseBotCommand("/setup confirm-create"), { name: "setup", wizard: { kind: "confirm-create" } });
  assert.deepEqual(parseBotCommand("/setup skip-token"), { name: "setup", wizard: { kind: "skip-token" } });
  assert.deepEqual(parseBotCommand("/setup token vt1 ek1"), { name: "setup", wizard: { kind: "token", verificationToken: "vt1", encryptKey: "ek1" } });
  assert.deepEqual(parseBotCommand("/setup token vt1"), { name: "setup", wizard: { kind: "token", verificationToken: "vt1" } });
  assert.deepEqual(parseBotCommand("/setup reset"), { name: "setup", wizard: { kind: "reset" } });
  assert.deepEqual(parseBotCommand("/setup code"), { name: "setup", wizard: { kind: "usage" } });
  assert.deepEqual(parseBotCommand("/setup whatever"), { name: "setup", wizard: { kind: "usage" } });
  assert.equal(parseBotCommand("/setupx"), undefined);
  assert.match(getCommandList(), /\/setup wizard/);
  const spec = FEISHU_SLASH_COMMANDS.find((s) => s.command === "setup");
  assert.ok(spec && /wizard/.test(spec.zh), "斜杠注册表的 /setup 描述要提到向导");
  assert.match(SETUP_WIZARD_USAGE, /confirm-create/);
});

/* ---------------- 启动 / 探针门（必红自检对象） ---------------- */

test("TC-WIZ-02 启动：缺权限 → 阶段 1 卡，深链是 /auth 预填，owner 落盘，零写请求", async () => {
  const f = makeFixture({ scopes: ["application:app_slash_command:write"] });
  const card: any = await run(f, "/setup wizard");
  assert.match(card.header.title.content, /开通权限/);
  const state = f.store.get();
  assert.equal(state?.ownerOpenId, OWNER);
  assert.equal(state?.phase, 1);
  const text = cardText(card);
  assert.ok(text.includes(consoleAuthUrl("cli_x", "approval:approval")), "approval 预填深链");
  assert.ok(text.includes(consoleAuthUrl("cli_x", "im:chat")), "im:chat 预填深链");
  assert.ok(text.includes("/auth?q=approval%3Aapproval&type=scope&token_type=tenant"));
  assert.ok(!text.includes("/permission"), "旧路由 /permission 不得再出现");
  assert.match(text, /我弄好了/);
  assert.equal(f.apiCalls.some((c) => c.method === "POST"), false, "启动只读，绝不写");
});

test("TC-WIZ-03 探针门：权限未授予时 done 绝不前进；授予后 done 才进阶段 2", async () => {
  const f = makeFixture({ scopes: ["application:app_slash_command:write"] });
  await run(f, "/setup wizard");
  const still: any = await run(f, "/setup done");
  assert.equal(f.store.get()?.phase, 1, "探针失败必须留在阶段 1");
  assert.match(cardText(still), /还缺权限/);
  // 换成已授予的 fixture（同一状态文件路径继续）
  const f2 = makeFixture({ scopes: ["approval:approval", "im:chat", "application:app_slash_command:write"] });
  f2.store.save(f.store.get()!);
  const next: any = await run(f2, "/setup done");
  assert.equal(f2.store.get()?.phase, 2);
  assert.match(next.header.title.content, /发布版本/);
});

test("TC-WIZ-04 探针门：未发版（99991672）done 不前进；发版后进阶段 3；网络错误 fail-closed", async () => {
  const f = makeFixture({ published: false });
  const card: any = await run(f, "/setup wizard");
  assert.match(card.header.title.content, /发布版本/);
  assert.ok(cardText(card).includes("/app/cli_x/version"));
  await run(f, "/setup done");
  assert.equal(f.store.get()?.phase, 2, "权限未生效必须留在阶段 2");
  const f2 = makeFixture({ published: true });
  f2.store.save(f.store.get()!);
  await run(f2, "/setup done");
  assert.equal(f2.store.get()?.phase, 3);
  // 探针接口抛错（网络）：无法确认 → 不前进
  const f3 = makeFixture({ published: false });
  f3.store.save({ ...f2.store.get()!, phase: 2 });
  const orig = f3.transport.requestApi;
  f3.transport.requestApi = async (args: any) => {
    if (args.url.includes("/instances/PI_SETUP_WIZARD_PROBE")) throw new Error("network down");
    return orig(args);
  };
  await run(f3, "/setup done");
  assert.equal(f3.store.get()?.phase, 2, "网络错误必须 fail-closed 留在阶段 2");
});

/* ---------------- Path A 确认门（必红自检对象） ---------------- */

test("TC-WIZ-05 Path A：未确认绝不创建；create 只出风险卡；confirm 后才 POST + 自动写配置 + 订阅", async () => {
  const f = await atPhase3();
  // ① 直接 confirm-create：必须拒绝，零创建请求（必红自检：拆掉 createRequested 门这里变红）
  const rejected = await run(f, "/setup confirm-create");
  assert.equal(typeof rejected, "string");
  assert.match(rejected as string, /风险告知|显式确认/);
  assert.equal(createPosts(f).length, 0, "未确认绝不 POST 创建");
  assert.equal(readJson<any>(f.configPath, {}).learnApproval, undefined, "未确认绝不写配置");
  // ② create：只出示风险确认卡（官方告诫逐条明示），仍不创建
  const confirmCard: any = await run(f, "/setup create");
  assert.match(confirmCard.header.title.content, /风险确认/);
  const text = cardText(confirmCard);
  assert.match(text, /无法从审批管理后台或以 API 方式停用、删除/);
  assert.match(text, /不推荐企业自建应用/);
  assert.match(text, /revert_option/);
  assert.equal(f.store.get()?.createRequested, true);
  assert.equal(createPosts(f).length, 0, "create 只是告知，仍不创建");
  // ③ confirm-create：真正创建，payload 匹配报告 §1.4
  const result: any = await run(f, "/setup confirm-create");
  const creates = createPosts(f);
  assert.equal(creates.length, 1);
  assert.deepEqual(creates[0].params, { user_id_type: "open_id" });
  const payload = creates[0].data;
  const widgets = JSON.parse(payload.form.form_content);
  assert.equal(widgets[0].type, "textarea");
  assert.ok(widgets[0].id);
  assert.equal(payload.node_list[0].id, "START");
  assert.equal(payload.node_list.at(-1).id, "END");
  assert.deepEqual(payload.node_list[1].approver, [{ type: "Personal", user_id: OWNER }]);
  assert.equal(payload.settings.revert_option, 1);
  assert.ok(Object.values(payload.config).every((v) => v === true), "can_update_* 必须全 true");
  for (const key of [payload.approval_name, widgets[0].name, payload.node_list[1].name]) {
    assert.ok(key.startsWith("@i18n@") && key.length >= 9, `i18n key 约束：${key}`);
  }
  // ④ 自动 agent 步骤：config 合并（保留其余键）+ 订阅 + 复检 → 阶段 6
  const cfg = readJson<any>(f.configPath, {});
  assert.equal(cfg.learnApproval.approvalCode, "AC_NEW");
  assert.equal(cfg.appId, "cli_x", "合并必须保留其余键");
  assert.equal(cfg.appSecret, "s");
  assert.equal(postsTo(f, "/subscribe").length, 1, "阶段 5 必须订阅（幂等）");
  const state = f.store.get()!;
  assert.equal(state.phase, 6);
  assert.equal(state.path, "A");
  assert.equal(state.createRequested, false);
  assert.match(cardText(result), /可选安全加固/);
});

test("TC-WIZ-05b Path A 创建失败：缺权限 → 留在阶段 3 给指引，不写配置", async () => {
  const f = await atPhase3({ createResponse: { code: 99991672, msg: "Access denied. [approval:approval]" } });
  await run(f, "/setup create");
  const result: any = await run(f, "/setup confirm-create");
  assert.equal(f.store.get()?.phase, 3);
  assert.match(cardText(result), /发布新版本|权限/);
  assert.equal(readJson<any>(f.configPath, {}).learnApproval, undefined);
});

/* ---------------- Path B ---------------- */

test("TC-WIZ-06 Path B：定义探针通过才写配置；缺 textarea 控件拒绝且不前进", async () => {
  const f = await atPhase3();
  const ok: any = await run(f, "/setup code AC_B");
  assert.equal(readJson<any>(f.configPath, {}).learnApproval.approvalCode, "AC_B");
  assert.equal(f.store.get()?.phase, 6);
  assert.equal(f.store.get()?.path, "B");
  assert.match(cardText(ok), /AC_B/);
  // 空表单定义：拒绝，不写配置
  const f2 = await atPhase3({ definition: { code: 0, data: { form: "[]" } } });
  const bad: any = await run(f2, "/setup code AC_BAD");
  assert.equal(f2.store.get()?.phase, 3, "探针失败必须留在阶段 3");
  assert.match(cardText(bad), /多行文本/);
  assert.equal(readJson<any>(f2.configPath, {}).learnApproval, undefined, "探针失败绝不写配置");
});

/* ---------------- owner 门（必红自检对象） ---------------- */

test("TC-WIZ-07 owner 门（命令）：非发起人的 done/confirm-create 一律拒绝，零写请求", async () => {
  const f = await atPhase3();
  await run(f, "/setup create");
  const done = await run(f, "/setup done", OTHER);
  assert.equal(typeof done, "string");
  assert.match(done as string, /发起人|owner/);
  const confirm = await run(f, "/setup confirm-create", OTHER);
  assert.equal(typeof confirm, "string");
  assert.match(confirm as string, /发起人|owner/);
  assert.equal(createPosts(f).length, 0, "非 owner 绝不触发创建");
  assert.equal(readJson<any>(f.configPath, {}).learnApproval, undefined);
  assert.equal(f.store.get()?.phase, 3, "非 owner 不得改状态");
  // 身份缺失：fail-closed
  const noSender = await run(f, "/setup done", "");
  assert.equal(typeof noSender, "string");
  assert.match(noSender as string, /身份/);
});

test("TC-WIZ-08 owner 门（按钮）：非发起人点击 → toast 拒绝，连会话探针都不发", async () => {
  const f = await atPhase3();
  f.apiCalls.length = 0; // 只计按钮之后的请求
  const result: any = await action(f, "pi_feishu_setup_wizard_done", OTHER);
  assert.equal(result?.toast?.type, "error");
  assert.match(result.toast.content, /发起人|owner/);
  assert.equal(f.apiCalls.length, 0, "owner 不符直接拒绝，不发任何请求");
  const empty: any = await action(f, "pi_feishu_setup_wizard_done", "");
  assert.equal(empty?.toast?.type, "error");
});

/* ---------------- 私聊门（必红自检对象，fail-closed） ---------------- */

test("TC-WIZ-09 私聊门（按钮）：群聊/抛错/业务码非0/缺chatId → 拒绝，绝不创建绝不写配置", async () => {
  for (const variant of ["group", "throw", "biz-error", "no-chatid"] as const) {
    const chatRoute: Route = () => {
      if (variant === "throw") throw new Error("network down");
      if (variant === "biz-error") return { code: 99991672, msg: "Access denied" };
      return { code: 0, data: { chat_mode: "group" } };
    };
    const f = await atPhase3({ chatRoute });
    await run(f, "/setup create");
    const result: any = await action(
      f,
      "pi_feishu_setup_wizard_confirm_create",
      OWNER,
      variant === "no-chatid" ? undefined : "oc_x",
    );
    assert.equal(result?.toast?.type, "error", `${variant} 必须 fail-closed 拒绝`);
    assert.match(result.toast.content, /私聊/);
    assert.equal(createPosts(f).length, 0, `${variant} 被拒后绝不创建`);
    assert.equal(readJson<any>(f.configPath, {}).learnApproval, undefined, `${variant} 被拒后绝不写配置`);
  }
});

test("TC-WIZ-09b 私聊门（命令）：群聊发 /setup wizard → handler 拒绝文本，不发卡", async () => {
  const f = makeFixture();
  const setupService = new FeishuSetupService({
    getTransport: () => f.transport as any,
    getConfig: () => readJson<any>(f.configPath, undefined),
    configPath: f.configPath,
    wizard: f.service,
  });
  const replies: Array<{ kind: string; payload: any }> = [];
  const transport = {
    getBotOpenId: () => "ou_bot",
    replyText: async (_id: string, text: string) => replies.push({ kind: "text", payload: text }),
    replyCard: async (_id: string, card: any) => replies.push({ kind: "card", payload: card }),
    settleReaction: async () => {},
  };
  const handler = new FeishuMessageHandler({} as any, () => transport as any, undefined, { setup: setupService });
  await handler.handle(msg("/setup wizard", OWNER, "group"));
  assert.equal(replies.length, 1);
  assert.equal(replies[0].kind, "text");
  assert.match(replies[0].payload, /私聊/);
});

test("TC-WIZ-09c 私聊门（命令，service 层纵深防御）：绕过 handler 直接给 service 发群聊命令 → 拒绝，零写请求", async () => {
  const f = await atPhase3();
  await run(f, "/setup create");
  f.apiCalls.length = 0;
  // 不经过 message-handler 的私聊门，直接打到 service：gateCommand 必须自己拦住（fail-closed）
  const rejected = await f.service.handleCommand(msg("/setup confirm-create", OWNER, "group"), { kind: "confirm-create" });
  assert.equal(typeof rejected, "string");
  assert.match(rejected as string, /私聊/);
  assert.equal(createPosts(f).length, 0, "群聊命令绝不触发创建");
  assert.equal(readJson<any>(f.configPath, {}).learnApproval, undefined, "群聊命令绝不写配置");
  const wizard = await f.service.handleCommand(msg("/setup wizard", OWNER, "group"), { kind: "wizard" });
  assert.equal(typeof wizard, "string");
  assert.match(wizard as string, /私聊/);
});

/* ---------------- 命令 / 按钮等价 ---------------- */

test("TC-WIZ-10 按钮与命令等价：done/create/confirm/skip 走同一套状态机", async () => {
  const f = makeFixture({ scopes: ["application:app_slash_command:write"] });
  await run(f, "/setup wizard");
  // 按钮 done（权限仍缺）→ 原地阶段 1 卡
  const stuck: any = await action(f, "pi_feishu_setup_wizard_done");
  assert.match(stuck.header.title.content, /开通权限/);
  assert.equal(f.store.get()?.phase, 1);
  // 权限补齐后按钮 done → 阶段 2（与命令等价）
  const f2 = makeFixture();
  f2.store.save(f.store.get()!);
  const card2: any = await action(f2, "pi_feishu_setup_wizard_done");
  assert.match(card2.header.title.content, /发布版本/);
  const card3: any = await action(f2, "pi_feishu_setup_wizard_done");
  assert.match(card3.header.title.content, /创建审批定义/);
  // 按钮 create → 风险卡；按钮 confirm → 创建
  const confirm: any = await action(f2, "pi_feishu_setup_wizard_create");
  assert.match(confirm.header.title.content, /风险确认/);
  assert.equal(createPosts(f2).length, 0);
  await action(f2, "pi_feishu_setup_wizard_confirm_create");
  assert.equal(createPosts(f2).length, 1);
  assert.equal(f2.store.get()?.phase, 6);
  // 按钮 skip → 完成
  const doneCard: any = await action(f2, "pi_feishu_setup_wizard_skip_token");
  assert.equal(f2.store.get()?.completed, true);
  assert.match(doneCard.header.title.content, /完成/);
});

test("TC-WIZ-10b 按钮 value 白名单：未知向导动作拒绝；前缀命中 setup 分派", () => {
  assert.equal(isSetupWizardActionValue({ action: "pi_feishu_setup_wizard_done" }), true);
  assert.equal(isSetupActionValue({ action: "pi_feishu_setup_wizard_done" }), true, "必须命中既有 setup 分派前缀");
  assert.deepEqual(parseSetupWizardActionValue({ action: "pi_feishu_setup_wizard_done" }), { action: "pi_feishu_setup_wizard_done" });
  assert.equal(parseSetupWizardActionValue({ action: "pi_feishu_setup_wizard_drop_all" }), undefined);
  assert.equal(parseSetupWizardActionValue({ action: "pi_feishu_setup_recheck" }), undefined);
});

test("TC-WIZ-10c 未知向导动作按钮 → fail-closed toast，不执行", async () => {
  const f = await atPhase3();
  f.apiCalls.length = 0;
  const result: any = await f.service.handleAction({
    messageId: "om_x", chatId: "oc_p2p", operatorOpenId: OWNER,
    value: { action: "pi_feishu_setup_wizard_drop_all" },
  });
  assert.equal(result?.toast?.type, "error");
  assert.equal(f.apiCalls.length, 0);
});

/* ---------------- 持久化 / 恢复 ---------------- */

test("TC-WIZ-11 状态落盘：新 store/新 service（模拟重启）原地恢复；坏状态文件丢弃重新开始", async () => {
  const f = makeFixture({ published: false });
  await run(f, "/setup wizard");
  assert.equal(f.store.get()?.phase, 2);
  // 模拟 daemon 重启：全新实例读同一份文件
  const store2 = new SetupWizardStore(f.store.pathUsed);
  const service2 = new FeishuSetupWizardService({
    getTransport: () => f.transport as any,
    getConfig: () => readJson<any>(f.configPath, undefined),
    configPath: f.configPath,
    store: store2,
  });
  const parsed = parseBotCommand("/setup wizard") as any;
  const card: any = await service2.handleCommand(msg("/setup wizard"), parsed.wizard);
  assert.match(card.header.title.content, /发布版本/, "重启后必须恢复到阶段 2");
  assert.equal(store2.get()?.ownerOpenId, OWNER);
  // 坏状态文件：整份丢弃，重新开始（不带坏状态跑写操作）
  writeFileSync(f.store.pathUsed, JSON.stringify({ version: 1, phase: 99, ownerOpenId: "" }));
  assert.equal(f.store.get(), undefined);
  assert.equal(normalizeWizardState({ ownerOpenId: "ou_x", chatId: "oc", phase: 99 }), undefined);
  assert.ok(normalizeWizardState({ ownerOpenId: "ou_x", chatId: "oc", phase: 3 }), "形状合法的状态应保留");
});

/* ---------------- 阶段 6：skip / token / 诚实口径 ---------------- */

test("TC-WIZ-12 skip-token 完成；token 写入合并 config 且明示需重启；提前写 token 拒绝", async () => {
  const f = await atPhase3();
  // 提前 token：拒绝且不写
  const early: any = await run(f, "/setup token vt ek");
  assert.match(cardText(early), /还没到/);
  assert.equal(readJson<any>(f.configPath, {}).verificationToken, undefined);
  await run(f, "/setup code AC_B");
  assert.equal(f.store.get()?.phase, 6);
  const skipped: any = await run(f, "/setup skip-token");
  assert.equal(f.store.get()?.completed, true);
  assert.equal(f.store.get()?.tokenSkipped, true);
  assert.match(cardText(skipped), /完成/);
  // token 路径（另一个 fixture）：写入 + 重启提示
  const f2 = await atPhase3();
  await run(f2, "/setup code AC_B");
  const card: any = await run(f2, "/setup token vt1 ek1");
  const cfg = readJson<any>(f2.configPath, {});
  assert.equal(cfg.verificationToken, "vt1");
  assert.equal(cfg.encryptKey, "ek1");
  assert.equal(cfg.learnApproval.approvalCode, "AC_B", "token 写入不得破坏已有键");
  assert.equal(f2.store.get()?.completed, true);
  assert.match(cardText(card), /重启/);
  // 阶段 6 卡：深链 ?tab=safe + 默认建议跳过 + 重启告知
  const f3 = await atPhase3();
  await run(f3, "/setup code AC_B");
  const phase6: any = await run(f3, "/setup wizard");
  const text = cardText(phase6);
  assert.ok(text.includes("/app/cli_x/event?tab=safe"));
  assert.match(text, /默认建议跳过/);
  assert.match(text, /重启/);
});

test("TC-WIZ-13 诚实口径：人类步骤不承诺全自动；env 模式写配置诚实拒绝", async () => {
  const f = makeFixture({ scopes: [] });
  const phase1: any = await run(f, "/setup wizard");
  assert.match(cardText(phase1), /必须你手动点/);
  assert.match(cardText(phase1), /不承诺全自动/, "必须明示不承诺全自动");
  const f2 = makeFixture({ published: false });
  const phase2: any = await run(f2, "/setup wizard");
  assert.match(cardText(phase2), /必须你手动点/);
  // env 模式：创建成功但写配置必须诚实失败（env 分支不读 config 文件）
  const f3 = await atPhase3();
  process.env.FEISHU_APP_ID = "cli_env";
  process.env.FEISHU_APP_SECRET = "env_secret";
  try {
    await run(f3, "/setup create");
    const result: any = await run(f3, "/setup confirm-create");
    assert.equal(f3.store.get()?.phase, 4, "写入失败必须留在阶段 4");
    assert.match(cardText(result), /env 配置模式/);
    assert.equal(readJson<any>(f3.configPath, {}).learnApproval, undefined, "env 模式不得假装写文件成功");
  } finally {
    delete process.env.FEISHU_APP_ID;
    delete process.env.FEISHU_APP_SECRET;
  }
});

/* ---------------- M1 防重复创建（必红自检对象：评审 F1） ---------------- */

test("TC-WIZ-16 M1：创建成功后探针瞬时失败 → 确认标记立即复位，再确认/再走两段都零 POST，只复检既有定义", async () => {
  const f = await atPhase3();
  let defFails = true;
  const orig = f.transport.requestApi;
  f.transport.requestApi = async (args: any) => {
    if (args.method === "GET" && args.url.startsWith("/open-apis/approval/v4/approvals/") && defFails) {
      return { code: 1390001, msg: "definition temporarily unavailable" };
    }
    return orig(args);
  };
  await run(f, "/setup create");
  const first: any = await run(f, "/setup confirm-create");
  assert.equal(createPosts(f).length, 1);
  const s1 = f.store.get()!;
  assert.equal(s1.phase, 3);
  // 必红点①：POST 拿到 code 后、探针之前就必须落盘 createRequested=false
  assert.equal(s1.createRequested, false, "POST 拿到 code 必须立即复位确认标记（探针之前）");
  assert.equal(s1.approvalCode, "AC_NEW");
  assert.equal(s1.path, "A");
  assert.ok(!/风险确认/.test(first.header.title.content), "探针失败态不得再渲染风险确认卡（danger 按钮不得存活）");
  assert.match(cardText(first), /不会重复创建/);
  assert.equal(readJson<any>(f.configPath, {}).learnApproval, undefined);
  // ② 直接再 confirm-create：拒绝（确认标记已复位），零新 POST
  const again = await run(f, "/setup confirm-create");
  assert.equal(typeof again, "string");
  assert.equal(createPosts(f).length, 1, "探针瞬时失败后再确认绝不二次 POST");
  // ③ 探针仍失败时再走 create：已创建过 → 只复检，不出确认卡、不 POST
  const reprobe: any = await run(f, "/setup create");
  assert.equal(createPosts(f).length, 1, "已有 Path A 定义时 create 只能复检");
  assert.ok(!/风险确认/.test(reprobe.header.title.content));
  assert.match(cardText(reprobe), /不会重复创建/);
  assert.equal(f.store.get()?.phase, 3);
  // ④ 探针恢复后再 create：复检通过 → 自动写配置/订阅/复检，仍零新 POST
  defFails = false;
  const recovered: any = await run(f, "/setup create");
  assert.equal(createPosts(f).length, 1, "探针恢复后也只复检，绝不重复创建");
  assert.equal(f.store.get()?.phase, 6);
  assert.equal(readJson<any>(f.configPath, {}).learnApproval.approvalCode, "AC_NEW");
  assert.match(cardText(recovered), /未重复创建/);
});

test("TC-WIZ-17 M1 并发双击：两个 confirm-create 同时在途，最多 1 次 POST（在途锁）", async () => {
  const f = await atPhase3();
  await run(f, "/setup create");
  const orig = f.transport.requestApi;
  f.transport.requestApi = async (args: any) => {
    if (args.method === "POST" && args.url === "/open-apis/approval/v4/approvals") {
      await new Promise((r) => setTimeout(r, 30)); // 拉长在途窗口，制造双击竞态
    }
    return orig(args);
  };
  const [a, b] = await Promise.all([run(f, "/setup confirm-create"), run(f, "/setup confirm-create")]);
  assert.equal(createPosts(f).length, 1, "并发双确认只允许 1 次 POST（必红点②：拆在途锁这里变红）");
  const texts = [a, b].map((x) => (typeof x === "string" ? x : cardText(x)));
  assert.ok(texts.some((t) => /正在进行中|未受理/.test(t)), "第二次确认必须被在途锁或防重门拦住");
  assert.equal(readJson<any>(f.configPath, {}).learnApproval.approvalCode, "AC_NEW");
});

test("TC-WIZ-18 F3：阶段 3 done 优先复检 state.approvalCode（state 有 code 而 config 未写）", async () => {
  const f = await atPhase3();
  // 模拟 M1 探针瞬时失败后的状态：state 有 code、config 没有；探针已恢复
  f.store.save({ ...f.store.get()!, approvalCode: "AC_STATE", path: "A", createRequested: false });
  const card: any = await run(f, "/setup done");
  assert.equal(createPosts(f).length, 0, "done 只复检，绝不创建");
  assert.ok(!/还缺 approvalCode/.test(cardText(card)), "state 已有 code 时不得回「还缺 approvalCode」");
  assert.equal(readJson<any>(f.configPath, {}).learnApproval.approvalCode, "AC_STATE");
  assert.equal(f.store.get()?.phase, 6);
});

test("TC-WIZ-19 F2：定义探针只认 textarea/input 且非 ACTIVE 拒绝；number 控件 / INACTIVE / DELETED 都不写配置", async () => {
  // 仅 number 控件：pickFormWidget 会回退第一个任意控件，探针必须拒（必红点：去掉类型校验这里变红）
  const f = await atPhase3({ definition: { code: 0, data: { form: JSON.stringify([{ id: "w1", type: "number" }]) } } });
  const bad: any = await run(f, "/setup code AC_N");
  assert.equal(f.store.get()?.phase, 3);
  assert.match(cardText(bad), /文本控件/);
  assert.equal(readJson<any>(f.configPath, {}).learnApproval, undefined);
  // INACTIVE / DELETED：即使有 textarea 也拒绝
  for (const status of ["INACTIVE", "DELETED"]) {
    const f2 = await atPhase3({ definition: { code: 0, data: { status, form: JSON.stringify([{ id: "w1", type: "textarea" }]) } } });
    const r: any = await run(f2, "/setup code AC_S");
    assert.equal(f2.store.get()?.phase, 3, `${status} 不得通过`);
    assert.match(cardText(r), new RegExp(status));
    assert.equal(readJson<any>(f2.configPath, {}).learnApproval, undefined);
  }
  // input 控件 + ACTIVE：通过（与 learn-approval TEXT_WIDGET_TYPES 口径一致）
  const f3 = await atPhase3({ definition: { code: 0, data: { status: "ACTIVE", form: JSON.stringify([{ id: "w1", type: "input" }]) } } });
  await run(f3, "/setup code AC_I");
  assert.equal(f3.store.get()?.phase, 6);
  assert.equal(readJson<any>(f3.configPath, {}).learnApproval.approvalCode, "AC_I");
});

/* ---------------- 与既有 /setup 体检的兼容 ---------------- */

test("TC-WIZ-14 裸 /setup 仍是体检卡；向导子命令经 setup-service 分派；重置命令", async () => {
  const f = makeFixture();
  const setupService = new FeishuSetupService({
    getTransport: () => f.transport as any,
    getConfig: () => readJson<any>(f.configPath, undefined),
    configPath: f.configPath,
    wizard: f.service,
  });
  const doctor: any = await setupService.handleCommand();
  assert.match(doctor.header.title.content, /工作区配置体检/, "裸 /setup 行为不变");
  const wizardCard: any = await setupService.handleCommand(msg("/setup wizard"), { kind: "wizard" });
  assert.match(wizardCard.header.title.content, /配置向导/);
  // 向导按钮经 setup-service 的 handleAction 分派（card-actions 前缀路由）
  const btn: any = await setupService.handleAction({
    messageId: "om_b", chatId: "oc_p2p", operatorOpenId: OWNER,
    value: { action: "pi_feishu_setup_wizard_done" },
  });
  assert.ok(btn?.header || btn?.toast, "向导按钮必须有响应");
  // reset：清状态
  const reset = await run(f, "/setup reset");
  assert.equal(typeof reset, "string");
  assert.equal(f.store.get(), undefined);
});

test("TC-WIZ-15 卡片结构：人类步骤卡都有「我弄好了」；无输入框；按钮 value 全部可解析", async () => {
  const f1 = makeFixture({ scopes: [] });
  const c1: any = await run(f1, "/setup wizard");
  const f2 = makeFixture({ published: false });
  const c2: any = await run(f2, "/setup wizard");
  const f3 = await atPhase3();
  const c3: any = await run(f3, "/setup wizard");
  const f4 = await atPhase3();
  await run(f4, "/setup code AC_B");
  const c6: any = await run(f4, "/setup wizard");
  for (const [name, card] of [["阶段1", c1], ["阶段2", c2], ["阶段3", c3], ["阶段6", c6]] as const) {
    const text = cardText(card);
    assert.match(text, /我弄好了/, `${name} 卡必须有「我弄好了」按钮`);
    assert.ok(!text.includes('"tag":"input"'), `${name} 卡不放输入框（避开表单服务端校验坑）`);
  }
  // 所有非链接按钮的 value 都在白名单里
  const buttons: any[] = [];
  const walk = (node: any) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) return node.forEach(walk);
    if (node.tag === "button" && node.value) buttons.push(node);
    Object.values(node).forEach(walk);
  };
  [c1, c2, c3, c6].forEach(walk);
  assert.ok(buttons.length > 0);
  for (const b of buttons) {
    assert.ok(parseSetupWizardActionValue(b.value), `按钮 value 必须可解析：${JSON.stringify(b.value)}`);
  }
});