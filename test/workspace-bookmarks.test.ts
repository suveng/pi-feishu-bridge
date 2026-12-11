import test from "node:test";
import assert from "node:assert/strict";
import { buildWorkspaceCard, parseWorkspaceSelectActionValue } from "../src/feishu/cards.ts";
import { createCardActionHandler } from "../src/feishu/card-actions.ts";
import type { ConversationRuntime } from "../src/feishu/runtime.ts";

function makeMockRuntime(overrides: Partial<ConversationRuntime> = {}): ConversationRuntime {
  let currentWorkspace = "D:/workspace/project-a";
  const recent = ["D:/workspace/project-a", "D:/workspace/project-b"];

  return {
    getStatus: () => ({ cwd: currentWorkspace, hasActiveRun: false }),
    getActualModel: async () => "cursor/auto",
    getThinkingStatus: async () => ({ available: true, currentLevel: "medium", supportedLevels: ["off", "low", "medium", "high"] }),
    getContextStatus: async () => ({ tokens: 1200, contextWindow: 128000, percent: 0.9 }),
    prompt: async () => {},
    promptWithImages: async () => {},
    stopConversation: async (_key, onReply) => {
      await onReply("已停止当前处理。");
    },
    newConversation: async (_key, onReply) => {
      await onReply("已创建新会话。");
    },
    renameConversation: async () => {},
    listResumeSessions: async (key, scope, page) => ({
      key,
      workspacePath: currentWorkspace,
      scope,
      page,
      total: 0,
      totalPages: 1,
      items: [],
    }),
    resumeConversation: async () => {},
    switchWorkspace: async (_key, input, onReply) => {
      if (input) {
        currentWorkspace = input;
        if (!recent.includes(input)) recent.unshift(input);
        await onReply(`已切换到工作区：${input}`);
      }
    },
    getWorkspaceSummary: () => ({
      current: currentWorkspace,
      recent: [...recent],
    }),
    getAvailableModels: async () => [],
    selectModel: async () => {},
    selectThinkingLevel: async () => {},
    getSelectedModel: async () => undefined,
    resetMemory: () => {},
    ...overrides,
  };
}

test("buildWorkspaceCard 与 parseWorkspaceSelectActionValue：展示当前工作区并解析按钮回调", () => {
  const card = buildWorkspaceCard("p2p:ou_123", {
    current: "D:/workspace/a",
    recent: ["D:/workspace/a", "D:/workspace/b"],
  });

  assert.equal(card.header.title.content, "切换工作区");
  const actionRows = card.elements.filter((el: any) => el.tag === "action");
  assert.equal(actionRows.length, 2);
  assert.equal(actionRows[0].actions[0].type, "primary");
  assert.equal(actionRows[0].actions[0].text.content, "当前 D:/workspace/a");
  assert.equal(actionRows[1].actions[0].type, "default");
  assert.equal(actionRows[1].actions[0].text.content, "D:/workspace/b");

  const parsed = parseWorkspaceSelectActionValue(actionRows[1].actions[0].value);
  assert.deepEqual(parsed, { key: "p2p:ou_123", workspace: "D:/workspace/b" });
  assert.equal(parseWorkspaceSelectActionValue({ action: "other" }), undefined);
});

test("createCardActionHandler：点击工作区书签按钮会切换工作区并原地刷新卡片", async () => {
  const runtime = makeMockRuntime();
  const replies: Array<{ messageId: string; text: string }> = [];
  const fakeTransport = {
    replyText: async (messageId: string, text: string) => {
      replies.push({ messageId, text });
    },
  } as any;

  const handler = createCardActionHandler(runtime, () => fakeTransport);
  const updatedCard: any = await handler({
    messageId: "om_1",
    operatorOpenId: "ou_123",
    value: {
      action: "pi_feishu_workspace_select",
      key: "p2p:ou_123",
      workspace: "D:/workspace/project-b",
    },
  });

  assert.equal(replies.length, 1);
  assert.match(replies[0].text, /project-b/);
  assert.equal(updatedCard.header.title.content, "切换工作区");
  const actionRows = updatedCard.elements.filter((el: any) => el.tag === "action");
  assert.equal(actionRows[0].actions[0].text.content, "当前 D:/workspace/project-b");
  assert.equal(actionRows[0].actions[0].type, "primary");
});
