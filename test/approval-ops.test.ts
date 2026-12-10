/**
 * 审批闭环 API 操作层单测（node --test，不联网）。
 *
 * 覆盖重点：
 *   - 安全校验 fail-closed：resolveApproverTask / isApprovalInitiator
 *     （改这两个函数必须做必红自检：把 open_id 匹配去掉跑本文件，必须变红）
 *   - 请求形状：approve/reject/cancel 走旧版 tenant-token 端点且带 user_id/user_id_type
 *   - 错误提取与分类：缺权限（99991672/Access denied）→ scope；撤销规则 → revoke
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  ApprovalApiError,
  approveTask,
  cancelInstance,
  classifyApprovalFailure,
  extractApprovalError,
  fetchInstanceDetail,
  isApprovalInitiator,
  listPendingTasks,
  pendingApproverOpenIds,
  rejectTask,
  resolveApproverTask,
  subscribeApproval,
} from "../src/feishu/approval-ops.ts";

/* ---------------- 安全校验（fail-closed） ---------------- */

const detail = {
  open_id: "ou_initiator",
  status: "PENDING",
  task_list: [
    { id: "t1", open_id: "ou_approver", status: "PENDING" },
    { id: "t2", open_id: "ou_done", status: "APPROVED" },
    { id: "t3", user_id: "uid_only", status: "PENDING" },
  ],
};

test("安全：当前审批人本人且任务 PENDING → 命中自己的任务", () => {
  assert.equal(resolveApproverTask(detail, "ou_approver")?.id, "t1");
});

test("安全：非审批人点击 → undefined（绝不能挑别人的任务代点）", () => {
  assert.equal(resolveApproverTask(detail, "ou_random_group_member"), undefined);
  assert.equal(resolveApproverTask(detail, "ou_initiator"), undefined); // 发起人不是审批人
});

test("安全：任务已处理（APPROVED）→ undefined，不能重复操作", () => {
  assert.equal(resolveApproverTask(detail, "ou_done"), undefined);
});

test("安全：只有 user_id 没有 open_id 的任务 → undefined（不猜 ID 映射）", () => {
  assert.equal(resolveApproverTask(detail, "uid_only"), undefined);
});

test("安全：详情缺失 / task_list 缺失 / 空 open_id → 一律 undefined", () => {
  assert.equal(resolveApproverTask(undefined, "ou_approver"), undefined);
  assert.equal(resolveApproverTask({}, "ou_approver"), undefined);
  assert.equal(resolveApproverTask({ task_list: [] }, "ou_approver"), undefined);
  assert.equal(resolveApproverTask(detail, ""), undefined);
  assert.equal(resolveApproverTask(detail, "  "), undefined);
});

test("安全：发起人校验只认实例 open_id 精确匹配，缺失一律 false", () => {
  assert.equal(isApprovalInitiator(detail, "ou_initiator"), true);
  assert.equal(isApprovalInitiator(detail, "ou_approver"), false);
  assert.equal(isApprovalInitiator(undefined, "ou_initiator"), false);
  assert.equal(isApprovalInitiator({}, "ou_initiator"), false);
  assert.equal(isApprovalInitiator(detail, ""), false);
});

test("催办名单：只列 PENDING 且有 open_id 的审批人，去重", () => {
  const d = {
    task_list: [
      { id: "a", open_id: "ou_x", status: "PENDING" },
      { id: "b", open_id: "ou_x", status: "PENDING" },
      { id: "c", open_id: "ou_y", status: "APPROVED" },
      { id: "d", status: "PENDING" },
    ],
  };
  assert.deepEqual(pendingApproverOpenIds(d), ["ou_x"]);
  assert.deepEqual(pendingApproverOpenIds(undefined), []);
});

/* ---------------- 请求形状（tenant token 旧版端点） ---------------- */

function fakeApi() {
  const calls: Array<{ url: string; method: string; params?: any; data?: any }> = [];
  return {
    calls,
    api: {
      request: async (args: any) => {
        calls.push(args);
        return { code: 0, msg: "success", data: {} };
      },
    },
  };
}

test("approve：走 tasks/approve（不是 user-token 的 tasks/pass），user_id=操作人 open_id", async () => {
  const { calls, api } = fakeApi();
  await approveTask(api, { approvalCode: "AC", instanceCode: "IC", taskId: "t1", operatorOpenId: "ou_approver", comment: "同意" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "/open-apis/approval/v4/tasks/approve");
  assert.equal(calls[0].method, "POST");
  assert.deepEqual(calls[0].params, { user_id_type: "open_id" });
  assert.deepEqual(calls[0].data, {
    approval_code: "AC", instance_code: "IC", user_id: "ou_approver", task_id: "t1", comment: "同意",
  });
});

test("reject：走 tasks/reject（不是 user-token 的 tasks/refuse）", async () => {
  const { calls, api } = fakeApi();
  await rejectTask(api, { approvalCode: "AC", instanceCode: "IC", taskId: "t1", operatorOpenId: "ou_approver" });
  assert.equal(calls[0].url, "/open-apis/approval/v4/tasks/reject");
  assert.equal(calls[0].data.user_id, "ou_approver");
  assert.equal("comment" in calls[0].data, false);
});

test("cancel：走 instances/cancel（不是 user-token 的 instances/recall），user_id=发起人", async () => {
  const { calls, api } = fakeApi();
  await cancelInstance(api, { approvalCode: "AC", instanceCode: "IC", initiatorOpenId: "ou_initiator" });
  assert.equal(calls[0].url, "/open-apis/approval/v4/instances/cancel");
  assert.deepEqual(calls[0].data, { approval_code: "AC", instance_code: "IC", user_id: "ou_initiator" });
});

test("subscribe：走 approvals/:code/subscribe（tenant token），不是 instances/subscription", async () => {
  const { calls, api } = fakeApi();
  await subscribeApproval(api, "AC/1");
  assert.equal(calls[0].url, "/open-apis/approval/v4/approvals/AC%2F1/subscribe");
  assert.equal(calls[0].method, "POST");
});

test("detail：GET instances/:code，带 user_id_type=open_id", async () => {
  const { calls, api } = fakeApi();
  await fetchInstanceDetail(api, "IC");
  assert.equal(calls[0].url, "/open-apis/approval/v4/instances/IC");
  assert.equal(calls[0].method, "GET");
  assert.deepEqual(calls[0].params, { user_id_type: "open_id" });
});

test("待办列表：tasks/query topic=1 + user_id，映射 process_id 为实例号", async () => {
  const calls: any[] = [];
  const api = {
    request: async (args: any) => {
      calls.push(args);
      return {
        code: 0,
        data: {
          tasks: [
            { task_id: "t1", process_id: "IC1", title: "进化审批", definition_name: "Pi 进化审批", initiator_names: ["张三"] },
            { task_id: "t2", title: "无实例号的任务应被过滤" },
          ],
        },
      };
    },
  };
  const { tasks, truncated } = await listPendingTasks(api, "ou_approver");
  assert.equal(calls[0].url, "/open-apis/approval/v4/tasks/query");
  assert.deepEqual(calls[0].params, { user_id: "ou_approver", topic: "1", user_id_type: "open_id", page_size: 50 });
  assert.equal(truncated, false);
  assert.equal(calls.length, 1, "has_more 缺省（单页）不应翻页");
  assert.equal(tasks.length, 1);
  assert.deepEqual(tasks[0], { taskId: "t1", instanceCode: "IC1", title: "进化审批", definitionName: "Pi 进化审批", initiatorNames: ["张三"] });
});

/* ---------------- 待办列表按审批定义过滤（与 approve/reject 的 approval_code 同口径） ---------------- */

function pendingApi(tasks: any[]) {
  return { request: async () => ({ code: 0, data: { tasks } }) };
}

test("安全：按 definitionCode 过滤——别的审批定义的实例不进列表（列出来也点不动）", async () => {
  const api = pendingApi([
    { task_id: "t1", process_id: "IC1", title: "本定义", definition_code: "AC" },
    { task_id: "t2", process_id: "IC2", title: "别的定义", definition_code: "OTHER" },
  ]);
  const { tasks } = await listPendingTasks(api, "ou_approver", "AC");
  assert.deepEqual(tasks.map((t) => t.instanceCode), ["IC1"]);
});

test("安全：传了 definitionCode 时，缺 definition_code 的任务一律丢弃（fail-closed，不猜归属）", async () => {
  const api = pendingApi([
    { task_id: "t1", process_id: "IC1", title: "无定义字段" },
    { task_id: "t2", process_id: "IC2", title: "空定义字段", definition_code: "  " },
    { task_id: "t3", process_id: "IC3", title: "本定义", definition_code: " AC " },
  ]);
  const { tasks } = await listPendingTasks(api, "ou_approver", "AC");
  assert.deepEqual(tasks.map((t) => t.instanceCode), ["IC3"]);
});

test("不传 definitionCode 时不过滤（纯查询场景兼容）", async () => {
  const api = pendingApi([
    { task_id: "t1", process_id: "IC1", title: "A", definition_code: "AC" },
    { task_id: "t2", process_id: "IC2", title: "B", definition_code: "OTHER" },
  ]);
  const { tasks } = await listPendingTasks(api, "ou_approver");
  assert.deepEqual(tasks.map((t) => t.instanceCode), ["IC1", "IC2"]);
});

/* ---------------- 待办列表分页（PR #9 评审 L3：只取第一页会漏列本定义任务） ---------------- */

/** 按 page_token 路由的分页 fake：key "" 是第一页（首次请求不带 page_token） */
function pagedApi(pages: Record<string, { tasks: any[]; has_more?: boolean; page_token?: string }>) {
  const calls: any[] = [];
  const api = {
    request: async (args: any) => {
      calls.push(args);
      const key = String(args?.params?.page_token ?? "");
      const page = pages[key];
      if (!page) throw new Error(`unexpected page_token: ${key}`);
      return { code: 0, data: page };
    },
  };
  return { calls, api };
}

test("分页：第一页全是别的定义，本定义任务在第二页 → 必须出现（必红自检对象）", async () => {
  const { calls, api } = pagedApi({
    "": {
      tasks: [
        { task_id: "f1", process_id: "F1", title: "别的定义 1", definition_code: "OTHER" },
        { task_id: "f2", process_id: "F2", title: "别的定义 2", definition_code: "OTHER2" },
      ],
      has_more: true,
      page_token: "p2",
    },
    p2: {
      tasks: [{ task_id: "t1", process_id: "IC1", title: "本定义", definition_code: "AC" }],
      has_more: false,
    },
  });
  const { tasks, truncated } = await listPendingTasks(api, "ou_approver", "AC");
  assert.deepEqual(tasks.map((t) => t.instanceCode), ["IC1"], "第二页的本定义任务绝不能被第一页挤掉");
  assert.equal(truncated, false);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].params.page_token, undefined, "首次请求不带 page_token");
  assert.equal(calls[1].params.page_token, "p2");
  assert.equal(calls[1].params.page_size, 50);
});

test("分页：扫满 10 页仍 has_more → 停在 10 次请求，truncated=true（不静默截断、不死循环）", async () => {
  let n = 0;
  const calls: any[] = [];
  const api = {
    request: async (args: any) => {
      calls.push(args);
      n += 1;
      return {
        code: 0,
        data: {
          tasks: [{ task_id: `f${n}`, process_id: `F${n}`, title: "别的定义", definition_code: "OTHER" }],
          has_more: true,
          page_token: `p${n}`,
        },
      };
    },
  };
  const { tasks, truncated } = await listPendingTasks(api, "ou_approver", "AC");
  assert.equal(calls.length, 10, "上限 10 页，不能多也不能少");
  assert.equal(truncated, true);
  assert.deepEqual(tasks, [], "全是别的定义，过滤后为空");
});

test("分页：到上限前已扫到的本定义任务保留，且 truncated=true", async () => {
  const pages: Record<string, any> = {
    "": { tasks: [{ task_id: "t1", process_id: "IC1", title: "本定义", definition_code: "AC" }], has_more: true, page_token: "p1" },
  };
  for (let i = 1; i < 10; i++) pages[`p${i}`] = { tasks: [], has_more: true, page_token: `p${i + 1}` };
  const { calls, api } = pagedApi(pages);
  const { tasks, truncated } = await listPendingTasks(api, "ou_approver", "AC");
  assert.equal(calls.length, 10);
  assert.equal(truncated, true);
  assert.deepEqual(tasks.map((t) => t.instanceCode), ["IC1"]);
});

test("分页：空列表 / has_more=false 单页 → 只请求一次，truncated=false（行为不变）", async () => {
  const { calls, api } = pagedApi({ "": { tasks: [], has_more: false } });
  const { tasks, truncated } = await listPendingTasks(api, "ou_approver", "AC");
  assert.equal(calls.length, 1);
  assert.deepEqual(tasks, []);
  assert.equal(truncated, false);
});

test("分页：has_more=true 却不返回新 page_token → 停下且 truncated=true（不静默、不死循环）", async () => {
  const { calls, api } = pagedApi({ "": { tasks: [], has_more: true } });
  const { tasks, truncated } = await listPendingTasks(api, "ou_approver", "AC");
  assert.equal(calls.length, 1);
  assert.deepEqual(tasks, []);
  assert.equal(truncated, true);
});

test("分页：page_token 原地踏步（服务端异常）→ 不重复拉同一页，truncated=true", async () => {
  const { calls, api } = pagedApi({
    "": { tasks: [], has_more: true, page_token: "same" },
    same: { tasks: [], has_more: true, page_token: "same" },
  });
  const { truncated } = await listPendingTasks(api, "ou_approver", "AC");
  assert.equal(calls.length, 2);
  assert.equal(truncated, true);
});

test("业务失败（code!=0）抛 ApprovalApiError 且保留 code/msg", async () => {
  const api = { request: async () => ({ code: 99991672, msg: "Access denied. One of the following scopes is required: [approval:approval]" }) };
  await assert.rejects(
    () => approveTask(api, { approvalCode: "AC", instanceCode: "IC", taskId: "t", operatorOpenId: "ou" }),
    (error: unknown) => error instanceof ApprovalApiError && error.code === 99991672,
  );
});

/* ---------------- 错误提取与分类 ---------------- */

test("错误提取：axios 4xx 的 body 在 response.data；普通错误取 message", () => {
  assert.deepEqual(
    extractApprovalError({ response: { data: { code: 99991672, msg: "Access denied" } } }),
    { code: 99991672, msg: "Access denied" },
  );
  assert.deepEqual(extractApprovalError({ code: 1390003, msg: "instance code not found" }), { code: 1390003, msg: "instance code not found" });
  assert.deepEqual(extractApprovalError(new Error("network down")), { msg: "network down" });
});

test("分类：99991672 / Access denied → scope，且抠出权限名", () => {
  const kind = classifyApprovalFailure({ code: 99991672, msg: "Access denied. One of the following scopes is required: [approval:approval, approval:task]." });
  assert.equal(kind.kind, "scope");
  assert.deepEqual((kind as any).scopes.sort(), ["approval:approval", "approval:task"]);
  const byMsg = classifyApprovalFailure({ msg: "permission denied: approval:instance:write" });
  assert.equal(byMsg.kind, "scope");
  assert.deepEqual((byMsg as any).scopes, ["approval:instance:write"]);
});

test("分类：撤销规则未开 → revoke；其余 → other", () => {
  assert.equal(classifyApprovalFailure({ msg: "该审批不允许撤销" }).kind, "revoke");
  assert.equal(classifyApprovalFailure({ msg: "revoke is not allowed" }).kind, "revoke");
  assert.equal(classifyApprovalFailure({ code: 1390003, msg: "instance code not found" }).kind, "other");
});