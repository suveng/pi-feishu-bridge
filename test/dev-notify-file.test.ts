/**
 * 发版审查结论 .md 文件出口（dev-notify-file）用例。
 *
 * 2026-12-11 黄智样定：结论改为「完整 .md 文件」发到开发通知群（之前 webhook 纯文本被压成 320 字/套）。
 * 这里守三件事：md 内容完整不截断、发送走「上传 + msg_type=file」两步、失败必须报出可读原因。
 * 全部假 transport：不连飞书、不发网络请求。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import {
  DEV_NOTIFY_GROUP_NAME,
  buildReviewMarkdown,
  reviewMarkdownFileName,
  sendReviewMarkdownToGroup,
} from "../src/feishu/dev-notify-file.ts";
import { resetAnnounceChatCache } from "../src/feishu/announce-chat.ts";
import type { FeishuTransport } from "../src/feishu/transport.ts";

type ApiCall = { url: string; method: string; params?: unknown; data?: unknown };

/** 假 transport：聊天列表可配、上传可配失败，所有 API 调用记进 calls */
function fakeTransport(options: { chats?: Array<{ chat_id: string; name: string }>; uploadOk?: boolean } = {}) {
  const calls: ApiCall[] = [];
  const uploads: string[] = [];
  const transport = {
    async requestApi(args: ApiCall) {
      calls.push(args);
      if (args.url === "/open-apis/im/v1/chats") {
        return {
          code: 0,
          data: {
            items: options.chats ?? [{ chat_id: "oc_dev_notify", name: DEV_NOTIFY_GROUP_NAME }],
            has_more: false,
          },
        };
      }
      if (args.url === "/open-apis/im/v1/messages") return { code: 0, data: { message_id: "om_x" } };
      throw new Error(`未知 API：${args.url}`);
    },
    async uploadFileResource(filePath: string) {
      uploads.push(filePath);
      return options.uploadOk === false ? undefined : "file_key_dev";
    },
  } as unknown as FeishuTransport;
  return { transport, calls, uploads };
}

const longAnswer = ["## 结论", "1. 首次进入白屏", "2. 兼容无问题", ...Array.from({ length: 40 }, (_, i) => `补充说明第 ${i + 1} 行`)].join("\n");

test("TC-F-RELEASE-002-53 md 文档内容完整：长结论不被截断，含汇总表与失败原因块", () => {
  const markdown = buildReviewMarkdown({
    version: "v1.3.6",
    needCount: 9,
    results: [
      { kind: "experience", kindName: "用例与体验", ok: true, answer: longAnswer },
      { kind: "google", kindName: "Google 审核风险", ok: false, error: "模型超时\n第二行原因" },
    ],
    operator: "黄智样",
    at: new Date("2026-12-11T02:45:00Z"),
  });
  assert.match(markdown, /^# 发版审查结果 · v1\.3\.6/m);
  assert.match(markdown, /- 待发布需求：9 条/);
  assert.match(markdown, /- 审查套数：2（通过 1，失败 1）/);
  assert.match(markdown, /- 操作人：黄智样/);
  assert.match(markdown, /- 生成时间：2026-12-11 10:45/, "时间按上海时区展示");
  // 完整保留：40 行补充说明一行不少（旧实现只留 320 字）
  assert.match(markdown, /补充说明第 40 行/);
  assert.match(markdown, /## 结论/, "模型原文标题保留");
  assert.match(markdown, /\| 1 \| 用例与体验 \| ✅ 通过 \|/);
  assert.match(markdown, /\| 2 \| Google 审核风险 \| ❌ 失败 \|/);
  assert.match(markdown, /失败原因：[\s\S]*模型超时[\s\S]*第二行原因/, "失败原因原文要进文档");
});

test("TC-F-RELEASE-002-54 md 文件名带版本与时间，不含路径非法字符", () => {
  const name = reviewMarkdownFileName("v1.3.6", new Date("2026-12-11T02:45:00Z"));
  assert.equal(name, "发版审查-v1.3.6-202612111045.md");
  const dirty = reviewMarkdownFileName("v1.3.6/rc:1", new Date("2026-12-11T02:45:00Z"));
  assert.ok(!/[/:]/.test(dirty), `文件名不许含路径分隔符：${dirty}`);
  assert.match(dirty, /\.md$/);
});

test("TC-F-RELEASE-002-55 发送成功：上传文件后按 msg_type=file 发到开发通知群，临时文件清理干净", async () => {
  resetAnnounceChatCache();
  const { transport, calls, uploads } = fakeTransport();
  const sent = await sendReviewMarkdownToGroup({
    transport,
    markdown: "# 审查\n内容",
    fileName: "发版审查-v1.3.6-202612111045.md",
  });
  assert.equal(sent.ok, true, sent.error);
  assert.equal(sent.chatId, "oc_dev_notify");
  assert.equal(uploads.length, 1, "必须真的上传一次");
  assert.ok(uploads[0].endsWith("发版审查-v1.3.6-202612111045.md"), "上传的是带版本号的 md");
  assert.equal(existsSync(uploads[0]), false, "发完要删临时文件，不许在 /tmp 堆成品");
  const message = calls.find((call) => call.url === "/open-apis/im/v1/messages");
  assert.ok(message, "要调发消息接口");
  const data = message?.data as { receive_id: string; msg_type: string; content: string };
  assert.equal(data.msg_type, "file");
  assert.equal(data.receive_id, "oc_dev_notify");
  assert.match(data.content, /file_key_dev/, "content 里带上传拿到的 file_key");
});

test("TC-F-RELEASE-002-56 机器人不在开发通知群：报出可读原因，不上传也不发消息", async () => {
  resetAnnounceChatCache();
  const { transport, calls, uploads } = fakeTransport({ chats: [{ chat_id: "oc_other", name: "别的群" }] });
  const sent = await sendReviewMarkdownToGroup({ transport, markdown: "# x", fileName: "a.md" });
  assert.equal(sent.ok, false);
  assert.match(String(sent.error), new RegExp(`机器人不在【${DEV_NOTIFY_GROUP_NAME}】里`));
  assert.equal(uploads.length, 0);
  assert.equal(calls.filter((call) => call.url === "/open-apis/im/v1/messages").length, 0);
});

test("TC-F-RELEASE-002-57 上传失败（缺权限/网络）：明确说上传失败，不静默当成功", async () => {
  resetAnnounceChatCache();
  const { transport, calls } = fakeTransport({ uploadOk: false });
  const sent = await sendReviewMarkdownToGroup({ transport, markdown: "# x", fileName: "a.md" });
  assert.equal(sent.ok, false);
  assert.match(String(sent.error), /上传 \.md 文件失败/);
  assert.equal(calls.filter((call) => call.url === "/open-apis/im/v1/messages").length, 0);
});

test("TC-F-RELEASE-002-58 配了 devNotifyChatId：直接用 chat_id 发，不再翻群列表", async () => {
  resetAnnounceChatCache();
  const { transport, calls } = fakeTransport({ chats: [] });
  const sent = await sendReviewMarkdownToGroup({
    transport,
    markdown: "# x",
    fileName: "a.md",
    chatId: "oc_configured",
  });
  assert.equal(sent.ok, true, sent.error);
  assert.equal(sent.chatId, "oc_configured");
  assert.equal(calls.filter((call) => call.url === "/open-apis/im/v1/chats").length, 0, "配了 chat_id 就不该再查群");
  const message = calls.find((call) => call.url === "/open-apis/im/v1/messages");
  assert.equal((message?.data as { receive_id: string }).receive_id, "oc_configured");
});
