/**
 * B5：/setup 向导 Path A 创建定义「结果未知」（网络超时）的阻断/收编/显式重建测试。
 *
 * 背景（PR #13 Info 残留）：POST /approval/v4/approvals 网络超时时无法确认定义是否已创建，
 * 而 API 建的定义删不掉。官方没有 tenant token 的「按名查定义列表」API（审批概述方法列表
 * 只有 create + 按 code get；search_launchable 仅 user_access_token），无法自动对账，
 * 所以采用 fail-closed 变体：落盘 createUncertainAt，阻断一切自动重试，出「结果未知」卡
 * （审批后台深链），owner 要么 /setup code 收编既有定义，要么重新走两段显式确认全新创建。
 *
 * 必红自检（拆掉对应门这些用例必须变红）：
 *   - 删掉 confirmCreate 开头的 createUncertainAt 阻断门 → TC-B5-02/03 变红（会二次 POST）；
 *   - catch 里不落盘 createUncertainAt（或把 isAmbiguousCreateFailure 恒返回 false）→ TC-B5-01 变红；
 *   - handoffCode 成功不清 createUncertainAt → TC-B5-04 变红；
 *   - render 不分派「结果未知」卡 → TC-B5-01/02/03 的卡片断言变红。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataDir = mkdtempSync(join(tmpdir(), "feishu-wizard-uncertain-data-"));
process.env.FEISHU_DATA_DIR = dataDir;

const { FeishuSetupWizardService } = await import("../src/feishu/setup-wizard-service.ts");
const { SetupWizardStore } = await import("../src/feishu/setup-wizard-store.ts");
const { normalizeWizardState, isAmbiguousCreateFailure, APPROVAL_ADMIN_LIST_URL } = await import("../src/feishu/setup-wizard.ts");
const { readJson, writeJson } = await import("../src/feishu/config.ts");
const { FEISHU_SLASH_COMMANDS } = await import("../src/feishu/slash-commands.ts");

const OWNER = "ou_owner";
const dirs: string[] = [];
test.after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
});

type Route = (args: { url: string; method: string; params?: any; data?: any }) => any;

function makeFixture(opts?: {
  definition?: any;
  createResponse?: any;
  /** 创建 POST 的注入行为（抛错模拟网络超时）；缺省走 createResponse */
  createPost?: Route;
}) {
  const dir = mkdtempSync(join(tmpdir(), "feishu-wizard-uncertain-"));
  dirs.push(dir);
  const configPath = join(dir, "config.pi.json");
  writeJson(configPath, { appId: "cli_x", appSecret: "s", domain: "feishu", groupPolicy: "mention" });
  const apiCalls: any[] = [];
  const route: Route = (args) => {
    if (args.url === "/open-apis/application/v6/scopes") {
      return { code: 0, data: { scopes: ["approval:approval", "im:chat", "application:app_slash_command:write"].map((s) => ({ scope_name: s, grant_status: 1 })) } };
    }
    if (args.url.startsWith("/open-apis/approval/v4/instances/PI_SETUP_WIZARD_PROBE")) {
      return { code: 1390001, msg: "instance not found" };
    }
    if (args.url === "/open-apis/approval/v4/approvals" && args.method === "POST") {
      if (opts?.createPost) return opts.createPost(args);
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
      return { code: 0, data: { chat_mode: "p2p" } };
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

function msg(text: string) {
  return {
    messageId: "om_x", chatId: "oc_p2p", chatType: "p2p",
    senderOpenId: OWNER, msgType: "text", content: JSON.stringify({ text }),
  } as any;
}

function run(f: ReturnType<typeof makeFixture>, cmd: any, text = "/setup") {
  return f.service.handleCommand(msg(text), cmd);
}

function cardText(card: any): string {
  return JSON.stringify(card);
}

function createPosts(f: ReturnType<typeof makeFixture>) {
  return f.apiCalls.filter((c) => c.method === "POST" && c.url === "/open-apis/approval/v4/approvals");
}

async function atPhase3(opts?: Parameters<typeof makeFixture>[0]) {
  const f = makeFixture(opts);
  const card: any = await run(f, { kind: "wizard" }, "/setup wizard");
  assert.match(card.header.title.content, /创建审批定义/);
  assert.equal(f.store.get()?.phase, 3);
  return f;
}

/** 走到「创建结果未知」态：create → confirm-create，POST 抛网络超时 */
async function atUncertain(opts?: Parameters<typeof makeFixture>[0]) {
  const f = await atPhase3({
    ...opts,
    createPost: () => {
      throw new Error("timeout of 30000ms exceeded");
    },
  });
  await run(f, { kind: "create" }, "/setup create");
  const result: any = await run(f, { kind: "confirm-create" }, "/setup confirm-create");
  assert.equal(createPosts(f).length, 1);
  assert.ok(f.store.get()?.createUncertainAt, "网络超时必须落盘结果未知标记");
  return { f, result };
}

/* ---------------- 纯逻辑 ---------------- */

test("TC-B5-00 isAmbiguousCreateFailure：无业务码=结果未知；有业务码=明确拒绝", () => {
  assert.equal(isAmbiguousCreateFailure({ msg: "timeout of 30000ms exceeded" }), true);
  assert.equal(isAmbiguousCreateFailure({ code: undefined, msg: "read ECONNRESET" }), true);
  assert.equal(isAmbiguousCreateFailure({ code: 99991672, msg: "Access denied" }), false);
  assert.equal(isAmbiguousCreateFailure({ code: 1390001, msg: "param invalid" }), false);
  assert.equal(isAmbiguousCreateFailure({ code: 0, msg: "" }), false);
});

test("TC-B5-00b normalizeWizardState：createUncertainAt 逐字段校验（坏值丢弃，好值保留）", () => {
  const base = { ownerOpenId: "ou_x", chatId: "oc", phase: 3 };
  assert.equal(normalizeWizardState({ ...base, createUncertainAt: 1700000000000 })?.createUncertainAt, 1700000000000);
  assert.equal(normalizeWizardState({ ...base, createUncertainAt: "1700000000000" })?.createUncertainAt, undefined);
  assert.equal(normalizeWizardState({ ...base, createUncertainAt: -1 })?.createUncertainAt, undefined);
  assert.equal(normalizeWizardState({ ...base, createUncertainAt: NaN })?.createUncertainAt, undefined);
  assert.equal(normalizeWizardState({ ...base })?.createUncertainAt, undefined);
});

/* ---------------- 超时 → 落盘 + 结果未知卡 ---------------- */

test("TC-B5-01 网络超时：落盘 createUncertainAt、复位确认标记、不写配置；出结果未知卡（深链+收编指引，无确认创建按钮）", async () => {
  const { f, result } = await atUncertain();
  const state = f.store.get()!;
  assert.equal(state.phase, 3);
  assert.equal(state.createRequested, false, "超时后确认标记必须复位（不能留着直接再确认）");
  assert.equal(state.approvalCode, undefined);
  assert.ok(typeof state.createUncertainAt === "number" && state.createUncertainAt > 0);
  assert.equal(readJson<any>(f.configPath, {}).learnApproval, undefined, "结果未知绝不写配置");
  // 卡片：结果未知口径 + 审批后台深链 + 两条出路；绝不放确认创建按钮
  assert.match(result.header.title.content, /结果未知/);
  const text = cardText(result);
  assert.ok(text.includes(APPROVAL_ADMIN_LIST_URL), "必须给审批管理后台深链");
  assert.ok(text.includes("feishu.cn/approval/admin/approvalList?devMode=on"));
  assert.match(text, /\/setup code/);
  assert.match(text, /\/setup create/);
  assert.match(text, /可能已经创建|可能已创建/);
  assert.match(text, /阻断自动重试|已阻断自动重试/);
  assert.ok(!text.includes("pi_feishu_setup_wizard_confirm_create"), "结果未知卡不得放确认创建按钮（必须重新读风险告知）");
  const log = readFileSync(join(dataDir, "debug.pi.log"), "utf8");
  assert.ok(log.includes("feishu.setup_wizard.create_uncertain"), "必须留结果未知日志");
});

/* ---------------- 阻断自动重试（必红自检对象） ---------------- */

test("TC-B5-02 阻断：结果未知后 confirm-create / wizard / done 一律不再 POST，全部回到结果未知卡", async () => {
  const { f } = await atUncertain();
  // ① 直接再 confirm-create：拒绝，零新 POST
  const again: any = await run(f, { kind: "confirm-create" }, "/setup confirm-create");
  assert.equal(createPosts(f).length, 1, "结果未知后再确认绝不二次 POST（必红点：拆阻断门这里变红）");
  assert.match(cardText(again), /结果未知/);
  // ② /setup wizard 恢复：仍是结果未知卡
  const resumed: any = await run(f, { kind: "wizard" }, "/setup wizard");
  assert.match(resumed.header.title.content, /结果未知/);
  assert.equal(createPosts(f).length, 1);
  // ③ /setup done：不前进、不创建
  const done: any = await run(f, { kind: "done" }, "/setup done");
  assert.match(cardText(done), /结果未知/);
  assert.equal(f.store.get()?.phase, 3);
  assert.equal(createPosts(f).length, 1);
  // ④ 按钮路径同样被阻断
  const btn: any = await f.service.handleAction({
    messageId: "om_b", chatId: "oc_p2p", operatorOpenId: OWNER,
    value: { action: "pi_feishu_setup_wizard_confirm_create" },
  });
  assert.equal(createPosts(f).length, 1, "按钮确认同样不得二次 POST");
  assert.ok(btn?.header || btn?.toast, "按钮必须有响应");
  assert.equal(readJson<any>(f.configPath, {}).learnApproval, undefined);
});

test("TC-B5-03 重启恢复：新 store/service 读同一份落盘状态，结果未知提醒与阻断仍在", async () => {
  const { f } = await atUncertain();
  const store2 = new SetupWizardStore(f.store.pathUsed);
  const service2 = new FeishuSetupWizardService({
    getTransport: () => f.transport as any,
    getConfig: () => readJson<any>(f.configPath, undefined),
    configPath: f.configPath,
    store: store2,
  });
  assert.ok(store2.get()?.createUncertainAt, "标记必须跨重启持久化");
  const card: any = await service2.handleCommand(msg("/setup wizard"), { kind: "wizard" });
  assert.match(card.header.title.content, /结果未知/, "重启后必须恢复结果未知卡");
  const rejected: any = await service2.handleCommand(msg("/setup confirm-create"), { kind: "confirm-create" });
  assert.match(cardText(rejected), /结果未知/);
  assert.equal(createPosts(f).length, 1, "重启后也绝不自动重试 POST");
});

/* ---------------- 收编（reconciliation/adoption） ---------------- */

test("TC-B5-04 收编：/setup code 交既有定义的 code → 探针通过、清除不确定标记、写配置，零创建 POST", async () => {
  const { f } = await atUncertain();
  const result: any = await run(f, { kind: "code", code: "AC_FOUND" }, "/setup code AC_FOUND");
  assert.equal(createPosts(f).length, 1, "收编只复检，绝不重建");
  const state = f.store.get()!;
  assert.equal(state.createUncertainAt, undefined, "收编成功必须清除不确定标记");
  assert.equal(state.approvalCode, "AC_FOUND");
  assert.equal(state.phase, 6);
  assert.equal(readJson<any>(f.configPath, {}).learnApproval.approvalCode, "AC_FOUND");
  assert.match(cardText(result), /AC_FOUND/);
  // 收编后 confirm-create 不再被不确定门拦（但 createRequested=false，走既有确认门）
  const after = await run(f, { kind: "confirm-create" }, "/setup confirm-create");
  assert.equal(typeof after, "string");
  assert.match(after as string, /风险告知|显式确认/);
  assert.equal(createPosts(f).length, 1);
});

test("TC-B5-04b 收编探针失败：不确定标记保留，不写配置", async () => {
  const { f } = await atUncertain({ definition: { code: 1390001, msg: "approval code not found" } });
  const result: any = await run(f, { kind: "code", code: "AC_WRONG" }, "/setup code AC_WRONG");
  assert.match(cardText(result), /探针未通过/);
  assert.ok(f.store.get()?.createUncertainAt, "收编失败必须保留不确定标记");
  assert.equal(readJson<any>(f.configPath, {}).learnApproval, undefined);
  assert.equal(createPosts(f).length, 1);
});

/* ---------------- 显式重建（两段确认重新走一遍） ---------------- */

test("TC-B5-05 显式重建：/setup create 出带额外告诫的风险卡 → confirm-create 才第二次 POST；成功后清除标记", async () => {
  const f = await atPhase3();
  // 第一次：超时
  const orig = f.transport.requestApi;
  let failFirst = true;
  f.transport.requestApi = async (args: any) => {
    if (args.method === "POST" && args.url === "/open-apis/approval/v4/approvals" && failFirst) {
      f.apiCalls.push(args); // 抛错分支不会走 orig，手动记账
      failFirst = false;
      throw new Error("socket hang up");
    }
    return orig(args);
  };
  await run(f, { kind: "create" }, "/setup create");
  await run(f, { kind: "confirm-create" }, "/setup confirm-create");
  assert.ok(f.store.get()?.createUncertainAt);
  assert.equal(createPosts(f).length, 1);
  // 重新 /setup create：风险确认卡必须带「结果未知」额外告诫
  const confirmCard: any = await run(f, { kind: "create" }, "/setup create");
  assert.match(confirmCard.header.title.content, /风险确认/);
  const text = cardText(confirmCard);
  assert.match(text, /结果未知/);
  assert.match(text, /可能已经创建|可能已存在/);
  assert.ok(text.includes(APPROVAL_ADMIN_LIST_URL), "风险卡必须给后台核对深链");
  assert.match(text, /definitionCode=/);
  assert.equal(f.store.get()?.createRequested, true);
  assert.equal(createPosts(f).length, 1, "create 仍只是告知，不创建");
  // 显式确认后才第二次 POST（这是用户明确选择的全新创建，不是静默重试）
  const result: any = await run(f, { kind: "confirm-create" }, "/setup confirm-create");
  assert.equal(createPosts(f).length, 2, "显式确认后允许全新创建");
  const state = f.store.get()!;
  assert.equal(state.createUncertainAt, undefined, "创建成功必须清除不确定标记");
  assert.equal(state.approvalCode, "AC_NEW");
  assert.equal(state.path, "A");
  assert.equal(state.phase, 6);
  assert.equal(readJson<any>(f.configPath, {}).learnApproval.approvalCode, "AC_NEW");
  assert.match(cardText(result), /AC_NEW/);
});

/* ---------------- 边界：业务错误不算结果未知；缺 code 响应算 ---------------- */

test("TC-B5-06 业务拒绝（有业务码）不落不确定标记：缺权限仍可原指引重试", async () => {
  const f = await atPhase3({ createResponse: { code: 99991672, msg: "Access denied. [approval:approval]" } });
  await run(f, { kind: "create" }, "/setup create");
  const result: any = await run(f, { kind: "confirm-create" }, "/setup confirm-create");
  assert.match(cardText(result), /权限/);
  assert.equal(f.store.get()?.createUncertainAt, undefined, "服务端明确拒绝=未创建，不是结果未知");
  assert.equal(f.store.get()?.phase, 3);
  // 权限补齐后重新走两段确认可再次 POST（既有行为不变）
  f.transport.requestApi = async (args: any) => {
    f.apiCalls.push(args);
    if (args.url === "/open-apis/approval/v4/approvals" && args.method === "POST") {
      return { code: 0, data: { approval_code: "AC_RETRY" } };
    }
    if (args.url === "/open-apis/application/v6/scopes") {
      return { code: 0, data: { scopes: ["approval:approval", "im:chat", "application:app_slash_command:write"].map((s) => ({ scope_name: s, grant_status: 1 })) } };
    }
    if (args.url.startsWith("/open-apis/approval/v4/instances/PI_SETUP_WIZARD_PROBE")) return { code: 1390001, msg: "instance not found" };
    if (args.url.startsWith("/open-apis/approval/v4/approvals/") && args.method === "GET") {
      return { code: 0, data: { form: JSON.stringify([{ id: "widget_body", type: "textarea" }]) } };
    }
    if (args.url.endsWith("/subscribe")) return { code: 0, data: {} };
    if (args.url === "/open-apis/bot/v3/info") return { code: 0, msg: "ok", bot: { app_name: "测试机器人" } };
    if (args.url === "/open-apis/application/v7/app_slash_commands" && args.method === "GET") {
      return { code: 0, data: { items: FEISHU_SLASH_COMMANDS.map((s, i) => ({ command: s.command, command_id: String(i) })) } };
    }
    if (args.method === "GET" && args.url.startsWith("/open-apis/im/v1/chats/")) return { code: 0, data: { chat_mode: "p2p" } };
    return { code: 0, data: {} };
  };
  await run(f, { kind: "create" }, "/setup create");
  await run(f, { kind: "confirm-create" }, "/setup confirm-create");
  assert.equal(createPosts(f).length, 2, "明确拒绝后的显式重试不受影响");
  assert.equal(f.store.get()?.approvalCode, "AC_RETRY");
});

test("TC-B5-07 响应缺 approval_code：同样按结果未知处理（阻断盲目重试）", async () => {
  const f = await atPhase3({ createResponse: { code: 0, data: {} } });
  await run(f, { kind: "create" }, "/setup create");
  const result: any = await run(f, { kind: "confirm-create" }, "/setup confirm-create");
  assert.ok(f.store.get()?.createUncertainAt, "缺 code 的响应无法确认是否已创建");
  assert.equal(f.store.get()?.createRequested, false);
  assert.match(cardText(result), /结果未知/);
  assert.equal(readJson<any>(f.configPath, {}).learnApproval, undefined);
  await run(f, { kind: "confirm-create" }, "/setup confirm-create");
  assert.equal(createPosts(f).length, 1, "缺 code 后也不得自动重试");
});