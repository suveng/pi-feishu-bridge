/**
 * 审批闭环编排层行为测试（不联网：假 transport / 假 API / 手动时钟与 tick）。
 *
 * 安全关键用例（必红自检对象）：
 *   - 非当前审批人点同意/拒绝 → 只回 toast，绝不发出 tasks/approve|reject 请求
 *   - 非发起人点撤回/催办 → 同上
 *   - 待办列表只列配置的审批定义（别的定义/缺 definition_code 的不进列表）
 *   - 「刷新列表」按钮与 /approvals 同口径：非私聊/会话类型确认不了 → 拒绝，绝不查待办
 * 其余：订阅失败退回 5s 轮询、订阅成功 60s 安全网、WS 事件终态收尾、
 *       缺权限发授权卡（带重试）、缺配置发引导卡、催办私信只发 PENDING 审批人。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataDir = mkdtempSync(join(tmpdir(), "feishu-approval-svc-"));
process.env.FEISHU_DATA_DIR = dataDir;
const { FeishuApprovalService } = await import("../src/feishu/approval-service.ts");
const lark = await import("@larksuiteoapi/node-sdk");

test.after(() => rmSync(dataDir, { recursive: true, force: true }));

const DETAIL = {
  open_id: "ou_initiator",
  status: "PENDING",
  task_list: [
    { id: "t1", open_id: "ou_approver", status: "PENDING" },
    { id: "t2", open_id: "ou_done", status: "APPROVED" },
  ],
};

type Route = (args: { url: string; method: string; params?: any; data?: any }) => any;

function makeFake(route?: Route, opts?: { approvalCode?: string | null }) {
  const apiCalls: any[] = [];
  const sentCards: Array<{ chatId: string; card: any }> = [];
  const updated: Array<{ messageId: string; card: any }> = [];
  const texts: Array<{ chatId: string; text: string }> = [];
  const ticks: Array<{ fn: () => void; ms: number }> = [];
  let clock = 1_000_000;
  let seq = 0;
  const defaultRoute: Route = (args) => {
    if (args.method === "GET" && args.url.startsWith("/open-apis/approval/v4/instances/")) {
      return { code: 0, data: structuredClone(DETAIL) };
    }
    if (args.url.endsWith("/subscribe")) return { code: 0, data: {} };
    if (args.url === "/open-apis/approval/v4/tasks/query") {
      return { code: 0, data: { tasks: [{ task_id: "t1", process_id: "IC", title: "进化审批", definition_code: "AC" }] } };
    }
    if (args.method === "GET" && args.url.startsWith("/open-apis/im/v1/chats/")) {
      return { code: 0, data: { chat_mode: "p2p" } };
    }
    return { code: 0, data: {} };
  };
  const transport = {
    requestApi: async (args: any) => {
      apiCalls.push(args);
      return (route ?? defaultRoute)(args);
    },
    createCard: async (chatId: string, card: any) => {
      sentCards.push({ chatId, card });
      seq += 1;
      return `om_${seq}`;
    },
    updateCard: async (messageId: string, card: any) => {
      updated.push({ messageId, card });
    },
    sendText: async (chatId: string, text: string) => {
      texts.push({ chatId, text });
    },
  };
  const approvalCode = opts?.approvalCode === null ? undefined : (opts?.approvalCode ?? "AC");
  const service = new FeishuApprovalService({
    getTransport: () => transport as any,
    getConfig: () => ({ learnApproval: approvalCode ? { approvalCode } : undefined, appId: "cli_x" }),
    configPath: "/tmp/config.pi.json",
    now: () => clock,
    setInterval: (fn, ms) => {
      ticks.push({ fn, ms });
      return ticks.length;
    },
    clearInterval: () => {},
  });
  return {
    service, apiCalls, sentCards, updated, texts, ticks,
    advance: (ms: number) => { clock += ms; },
    runTick: async () => { for (const t of ticks) await t.fn(); },
    action: (value: unknown, operatorOpenId: string, chatId: string | null = "oc_chat") =>
      service.handleAction({ messageId: "om_1", chatId: chatId ?? undefined, operatorOpenId, value }),
    callsTo: (urlPart: string) => apiCalls.filter((c) => c.url.includes(urlPart)),
  };
}

function cardTexts(card: any): string {
  const out: string[] = [];
  const walk = (n: any) => {
    if (!n || typeof n !== "object") return;
    if (Array.isArray(n)) return n.forEach(walk);
    if (n.tag === "markdown" && typeof n.content === "string") out.push(n.content);
    Object.values(n).forEach(walk);
  };
  walk(card);
  return out.join("\n");
}

/* ---------------- 建单跟踪与订阅 ---------------- */

test("trackCreated：发审批卡到发起会话 + 调 approvals/:code/subscribe + 启动兜底定时器", async () => {
  const f = makeFake();
  await f.service.trackCreated({ instanceCode: "IC", chatId: "oc_chat", applicantOpenId: "ou_initiator", body: "候选点正文" });
  assert.equal(f.sentCards.length, 1);
  assert.equal(f.sentCards[0].chatId, "oc_chat");
  assert.ok(cardTexts(f.sentCards[0].card).includes("IC"));
  assert.equal(f.callsTo("/approvals/AC/subscribe").length, 1);
  assert.equal(f.ticks.length, 1);
  f.service.stop();
});

test("订阅失败：发授权卡（带 subscribe 重试），并退回 5s 轮询兜底", async () => {
  const f = makeFake((args) => {
    if (args.url.endsWith("/subscribe")) {
      return { code: 99991672, msg: "Access denied. One of the following scopes is required: [approval:approval]" };
    }
    if (args.method === "GET" && args.url.startsWith("/open-apis/approval/v4/instances/")) {
      return { code: 0, data: structuredClone(DETAIL) };
    }
    return { code: 0, data: {} };
  });
  await f.service.trackCreated({ instanceCode: "IC", chatId: "oc_chat", applicantOpenId: "ou_initiator" });
  // 第一张审批卡 + 第二张授权卡
  assert.equal(f.sentCards.length, 2);
  const scopeCard = f.sentCards[1].card;
  assert.ok(cardTexts(scopeCard).includes("approval:approval"));
  assert.ok(JSON.stringify(scopeCard).includes("pi_feishu_appr_subscribe"));
  // 5s 后 tick 必须真的去查状态（轮询兜底）
  f.advance(5_000);
  await f.runTick();
  assert.equal(f.callsTo("/instances/IC").length, 1);
  f.service.stop();
});

test("订阅成功：5s 时不轮询（事件优先），60s 安全网才查一次", async () => {
  const f = makeFake();
  await f.service.trackCreated({ instanceCode: "IC", chatId: "oc_chat", applicantOpenId: "ou_initiator" });
  f.advance(5_000);
  await f.runTick();
  assert.equal(f.callsTo("/instances/IC").length, 0);
  f.advance(55_000);
  await f.runTick();
  assert.equal(f.callsTo("/instances/IC").length, 1);
  f.service.stop();
});

/* ---------------- 安全关键：同意/拒绝 ---------------- */

test("安全：非当前审批人点同意 → toast 拒绝，且绝不发出 tasks/approve", async () => {
  const f = makeFake();
  const result: any = await f.action({ action: "pi_feishu_appr_pass", code: "IC" }, "ou_random_member");
  assert.equal(result?.toast?.type, "error");
  assert.ok(String(result?.toast?.content).includes("不是该审批单的当前审批人"));
  assert.equal(f.callsTo("/tasks/approve").length, 0);
  assert.equal(f.callsTo("/tasks/reject").length, 0);
});

test("安全：任务已处理的审批人再点拒绝 → toast，不发请求", async () => {
  const f = makeFake();
  const result: any = await f.action({ action: "pi_feishu_appr_reject", code: "IC" }, "ou_done");
  assert.equal(result?.toast?.type, "error");
  assert.equal(f.callsTo("/tasks/reject").length, 0);
});

test("安全：发起人不是审批人时点同意 → toast（发起人也不能代审批）", async () => {
  const f = makeFake();
  const result: any = await f.action({ action: "pi_feishu_appr_pass", code: "IC" }, "ou_initiator");
  assert.equal(result?.toast?.type, "error");
  assert.equal(f.callsTo("/tasks/approve").length, 0);
});

test("当前审批人点同意：tasks/approve 带本人 open_id 与自己的 task_id，返回刷新卡", async () => {
  const f = makeFake();
  const result: any = await f.action({ action: "pi_feishu_appr_pass", code: "IC" }, "ou_approver");
  const calls = f.callsTo("/tasks/approve");
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].data, { approval_code: "AC", instance_code: "IC", user_id: "ou_approver", task_id: "t1" });
  assert.ok(result?.header, "成功应返回新卡片（原地刷新）");
  assert.ok(cardTexts(result).includes("已同意"));
});

test("当前审批人点拒绝：走 tasks/reject", async () => {
  const f = makeFake();
  const result: any = await f.action({ action: "pi_feishu_appr_reject", code: "IC" }, "ou_approver");
  assert.equal(f.callsTo("/tasks/reject").length, 1);
  assert.equal(f.callsTo("/tasks/approve").length, 0);
  assert.ok(cardTexts(result).includes("已拒绝"));
});

test("缺权限（99991672）：返回授权卡，点名 scope、带去授权链接与原动作重试按钮", async () => {
  const f = makeFake((args) => {
    if (args.url === "/open-apis/approval/v4/tasks/approve") {
      return { code: 99991672, msg: "Access denied. One of the following scopes is required: [approval:task]" };
    }
    if (args.method === "GET" && args.url.startsWith("/open-apis/approval/v4/instances/")) {
      return { code: 0, data: structuredClone(DETAIL) };
    }
    return { code: 0, data: {} };
  });
  const result: any = await f.action({ action: "pi_feishu_appr_pass", code: "IC" }, "ou_approver");
  const text = cardTexts(result);
  assert.ok(text.includes("approval:task"));
  assert.ok(JSON.stringify(result).includes("https://open.feishu.cn/app/cli_x/permission"));
  assert.ok(JSON.stringify(result).includes('"pi_feishu_appr_pass"'), "重试按钮必须还原原动作");
});

/* ---------------- 安全关键：撤回/催办 ---------------- */

test("安全：非发起人点撤回/催办 → toast，不发请求", async () => {
  const f = makeFake();
  const cancel: any = await f.action({ action: "pi_feishu_appr_cancel", code: "IC" }, "ou_approver");
  assert.equal(cancel?.toast?.type, "error");
  assert.equal(f.callsTo("/instances/cancel").length, 0);
  const remind: any = await f.action({ action: "pi_feishu_appr_remind", code: "IC" }, "ou_approver");
  assert.equal(remind?.toast?.type, "error");
  assert.equal(f.callsTo("/im/v1/messages").length, 0);
});

test("发起人撤回：instances/cancel 带发起人 open_id；撤销规则未开时卡片写明管理员开关", async () => {
  const f = makeFake();
  await f.action({ action: "pi_feishu_appr_cancel", code: "IC" }, "ou_initiator");
  const calls = f.callsTo("/instances/cancel");
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].data, { approval_code: "AC", instance_code: "IC", user_id: "ou_initiator" });

  const blocked = makeFake((args) => {
    if (args.url === "/open-apis/approval/v4/instances/cancel") {
      return { code: 1390001, msg: "该审批定义不允许撤销审批中的申请" };
    }
    if (args.method === "GET" && args.url.startsWith("/open-apis/approval/v4/instances/")) {
      return { code: 0, data: structuredClone(DETAIL) };
    }
    return { code: 0, data: {} };
  });
  const result: any = await blocked.action({ action: "pi_feishu_appr_cancel", code: "IC" }, "ou_initiator");
  assert.ok(cardTexts(result).includes("允许撤销审批中的申请"));
  assert.ok(cardTexts(result).includes("更多设置"));
});

test("催办：机器人私信只发当前 PENDING 的审批人（官方 remind 仅 user token 的替代）", async () => {
  const f = makeFake();
  const result: any = await f.action({ action: "pi_feishu_appr_remind", code: "IC" }, "ou_initiator");
  const dms = f.callsTo("/im/v1/messages");
  assert.equal(dms.length, 1, "只发 PENDING 的 ou_approver，不发已处理的 ou_done");
  assert.deepEqual(dms[0].params, { receive_id_type: "open_id" });
  assert.equal(dms[0].data.receive_id, "ou_approver");
  assert.ok(String(dms[0].data.content).includes("IC"));
  assert.equal(result?.toast?.type, "success");
});

/* ---------------- 状态推送与收尾 ---------------- */

test("WS 事件终态：刷新卡片 + 会话通知，且重复事件不再重复通知", async () => {
  const f = makeFake();
  await f.service.trackCreated({ instanceCode: "IC", chatId: "oc_chat", applicantOpenId: "ou_initiator" });
  await f.service.handleInstanceEvent({ instance_code: "IC", status: "APPROVED" });
  assert.equal(f.updated.length, 1);
  assert.ok(cardTexts(f.updated[0].card).includes("已通过"));
  assert.equal(f.texts.length, 1);
  assert.ok(f.texts[0].text.includes("IC"));
  await f.service.handleInstanceEvent({ instance_code: "IC", status: "APPROVED" });
  assert.equal(f.texts.length, 1, "终态收尾必须幂等");
  assert.equal(f.updated.length, 1);
  f.service.stop();
});

test("WS 事件 PENDING：只刷卡不通知，并把安全轮询顺延", async () => {
  const f = makeFake();
  await f.service.trackCreated({ instanceCode: "IC", chatId: "oc_chat", applicantOpenId: "ou_initiator" });
  await f.service.handleInstanceEvent({ instance_code: "IC", status: "PENDING" });
  assert.equal(f.updated.length, 1);
  assert.equal(f.texts.length, 0);
  f.advance(5_000);
  await f.runTick();
  assert.equal(f.callsTo("/instances/IC").length, 0);
  f.service.stop();
});

test("轮询兜底发现终态：同样收尾（事件丢了也不漏）", async () => {
  let status = "PENDING";
  const f = makeFake((args) => {
    if (args.url.endsWith("/subscribe")) return { code: 99991672, msg: "Access denied [approval:approval]" };
    if (args.method === "GET" && args.url.startsWith("/open-apis/approval/v4/instances/")) {
      return { code: 0, data: { ...structuredClone(DETAIL), status } };
    }
    return { code: 0, data: {} };
  });
  await f.service.trackCreated({ instanceCode: "IC", chatId: "oc_chat", applicantOpenId: "ou_initiator" });
  status = "REJECTED";
  f.advance(5_000);
  await f.runTick();
  assert.equal(f.texts.length, 1);
  assert.ok(f.texts[0].text.includes("IC"));
  assert.ok(cardTexts(f.updated[0].card).includes("已拒绝"));
  f.service.stop();
});

/* ---------------- 建单失败引导 ---------------- */

test("建单失败（缺配置）：发配置引导卡而不是只回文本", async () => {
  const f = makeFake();
  await f.service.handleSubmitFailure("oc_chat", { detail: "未配置进化审批：请把 approval_code 写进 learnApproval.approvalCode" });
  assert.equal(f.sentCards.length, 1);
  const text = cardTexts(f.sentCards[0].card);
  assert.ok(text.includes("/tmp/config.pi.json"));
  assert.ok(text.includes("learnApproval.approvalCode"));
});

test("建单失败（缺权限 99991672）：发授权卡点名 scope", async () => {
  const f = makeFake();
  await f.service.handleSubmitFailure("oc_chat", { detail: "Access denied. One of the following scopes is required: [approval:approval]", code: 99991672 });
  const text = cardTexts(f.sentCards[0].card);
  assert.ok(text.includes("approval:approval"));
  assert.ok(JSON.stringify(f.sentCards[0].card).includes("去授权"));
});

/* ---------------- 待办列表 ---------------- */

test("pendingListCard：列出待办；缺权限时发授权卡且重试指向 list", async () => {
  const f = makeFake();
  const card: any = await f.service.pendingListCard("ou_approver");
  assert.ok(cardTexts(card).includes("进化审批"));
  assert.equal(f.callsTo("/tasks/query")[0].params.user_id, "ou_approver");

  const denied = makeFake((args) => {
    if (args.url === "/open-apis/approval/v4/tasks/query") {
      return { code: 99991672, msg: "Access denied [approval:approval:readonly]" };
    }
    return { code: 0, data: {} };
  });
  const scopeCard: any = await denied.service.pendingListCard("ou_approver");
  assert.ok(cardTexts(scopeCard).includes("approval:approval:readonly"));
  assert.ok(JSON.stringify(scopeCard).includes("pi_feishu_appr_list"));
});

/* ---------------- 安全关键：待办列表与审批定义同口径 ---------------- */

test("安全：待办列表只列配置的审批定义——别的定义/缺 definition_code 的实例不进列表", async () => {
  const f = makeFake((args) => {
    if (args.url === "/open-apis/approval/v4/tasks/query") {
      return {
        code: 0,
        data: {
          tasks: [
            { task_id: "t1", process_id: "IC_MINE", title: "本定义待办", definition_code: "AC" },
            { task_id: "t2", process_id: "IC_FOREIGN", title: "别的定义待办", definition_code: "OTHER" },
            { task_id: "t3", process_id: "IC_UNKNOWN", title: "缺定义字段待办" },
          ],
        },
      };
    }
    return { code: 0, data: {} };
  });
  const card: any = await f.service.pendingListCard("ou_approver");
  const text = cardTexts(card);
  assert.ok(text.includes("IC_MINE"));
  assert.ok(!text.includes("IC_FOREIGN"), "别的审批定义的实例不能出现在列表里（同意/拒绝会用配置的 approval_code，点了必被飞书拒）");
  assert.ok(!text.includes("IC_UNKNOWN"), "缺 definition_code 的任务 fail-closed 丢弃");
  assert.ok(JSON.stringify(card).includes("待办审批（1）"));
});

test("分页：本定义待办在第二页 → 列表卡必须列出（必红自检对象）", async () => {
  const f = makeFake((args) => {
    if (args.url === "/open-apis/approval/v4/tasks/query") {
      if (!args.params?.page_token) {
        return {
          code: 0,
          data: {
            tasks: [{ task_id: "f1", process_id: "IC_FOREIGN", title: "别的定义", definition_code: "OTHER" }],
            has_more: true,
            page_token: "p2",
          },
        };
      }
      return {
        code: 0,
        data: { tasks: [{ task_id: "t1", process_id: "IC_PAGE2", title: "第二页本定义", definition_code: "AC" }], has_more: false },
      };
    }
    return { code: 0, data: {} };
  });
  const card: any = await f.service.pendingListCard("ou_approver");
  const text = cardTexts(card);
  assert.ok(text.includes("IC_PAGE2"), "第二页的本定义待办绝不能漏列");
  assert.ok(!text.includes("IC_FOREIGN"));
  assert.ok(!text.includes("可能不完整"), "未触顶不应出现截断提示");
  assert.equal(f.callsTo("/tasks/query").length, 2);
});

test("分页：扫到上限仍 has_more → 卡片明示列表可能不完整（不静默截断）", async () => {
  let n = 0;
  const f = makeFake((args) => {
    if (args.url === "/open-apis/approval/v4/tasks/query") {
      n += 1;
      return {
        code: 0,
        data: {
          tasks: [{ task_id: `f${n}`, process_id: `F${n}`, title: "别的定义", definition_code: "OTHER" }],
          has_more: true,
          page_token: `p${n}`,
        },
      };
    }
    return { code: 0, data: {} };
  });
  const card: any = await f.service.pendingListCard("ou_approver");
  const text = cardTexts(card);
  assert.ok(text.includes("可能不完整"), "触顶必须在卡片里明示");
  assert.ok(text.includes("500"), "提示里带上扫描上限条数");
  assert.equal(f.callsTo("/tasks/query").length, 10, "上限 10 页");
});

test("未配置 approvalCode：待办列表发配置引导卡，不查待办", async () => {
  const f = makeFake(undefined, { approvalCode: null });
  const card: any = await f.service.pendingListCard("ou_approver");
  assert.ok(cardTexts(card).includes("learnApproval.approvalCode"));
  assert.equal(f.callsTo("/tasks/query").length, 0);
});

/* ---------------- 安全关键：「刷新列表」按钮的私聊门 ---------------- */

test("安全：私聊里点「刷新列表」→ 正常出列表", async () => {
  const f = makeFake();
  const result: any = await f.action({ action: "pi_feishu_appr_list" }, "ou_approver");
  assert.ok(result?.header, "私聊应返回列表卡");
  assert.equal(f.callsTo("/tasks/query").length, 1);
});

test("安全：卡片被转发到群后点「刷新列表」→ toast 拒绝，绝不查待办", async () => {
  const f = makeFake((args) => {
    if (args.method === "GET" && args.url.startsWith("/open-apis/im/v1/chats/")) {
      return { code: 0, data: { chat_mode: "group" } };
    }
    return { code: 0, data: {} };
  });
  const result: any = await f.action({ action: "pi_feishu_appr_list" }, "ou_approver");
  assert.equal(result?.toast?.type, "error");
  assert.ok(String(result?.toast?.content).includes("私聊"));
  assert.equal(f.callsTo("/tasks/query").length, 0, "群聊里绝不能把个人待办列表服出来");
});

test("安全：会话信息查失败/业务码非 0 → fail-closed 拒绝，不查待办", async () => {
  const denied = makeFake((args) => {
    if (args.method === "GET" && args.url.startsWith("/open-apis/im/v1/chats/")) {
      return { code: 99991672, msg: "Access denied [im:chat:readonly]" };
    }
    return { code: 0, data: {} };
  });
  const r1: any = await denied.action({ action: "pi_feishu_appr_list" }, "ou_approver");
  assert.equal(r1?.toast?.type, "error");
  assert.equal(denied.callsTo("/tasks/query").length, 0);

  const thrown = makeFake((args) => {
    if (args.method === "GET" && args.url.startsWith("/open-apis/im/v1/chats/")) {
      throw new Error("network down");
    }
    return { code: 0, data: {} };
  });
  const r2: any = await thrown.action({ action: "pi_feishu_appr_list" }, "ou_approver");
  assert.equal(r2?.toast?.type, "error");
  assert.equal(thrown.callsTo("/tasks/query").length, 0);
});

test("安全：回调缺 chatId → 无法确认会话类型，拒绝并绝不查待办", async () => {
  const f = makeFake();
  const result: any = await f.action({ action: "pi_feishu_appr_list" }, "ou_approver", null);
  assert.equal(result?.toast?.type, "error");
  assert.equal(f.callsTo("/tasks/query").length, 0);
});

/* ---------------- SDK v1 事件分派前提 ---------------- */

test("SDK 1.74 EventDispatcher：v1 事件 approval_instance 按 event.type 分派且字段平铺", async () => {
  const received: any[] = [];
  const dispatcher = new lark.EventDispatcher({ loggerLevel: lark.LoggerLevel.error }).register({
    approval_instance: async (data: any) => {
      received.push(data);
    },
  });
  await dispatcher.invoke({
    type: "event_callback",
    token: "t",
    event: { type: "approval_instance", approval_code: "AC", instance_code: "IC", status: "APPROVED", operate_time: "1" },
  });
  assert.equal(received.length, 1);
  assert.equal(received[0].instance_code, "IC");
  assert.equal(received[0].status, "APPROVED");
});