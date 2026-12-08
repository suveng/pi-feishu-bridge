import test from "node:test";
import assert from "node:assert/strict";
import { FeishuTransport } from "../src/feishu/transport.ts";

/**
 * 引用（@机器人 + 引用某条消息）展开的附件必须带**父消息 id**：
 * 资源下载靠 (messageId, fileKey) 换临时链接，用当前消息 id 必然 404。
 * 另外引用文件/图片时正文为空，必须补一句说明，否则上游按「无文本」把整条引用丢掉。
 */

/** 造一个只实现 getMessage / getBotOpenId 的轻量 transport，避开真实网络初始化 */
function makeTransport(parent: { msgType: string; content: string } | undefined) {
  const transport = Object.create(FeishuTransport.prototype) as FeishuTransport;
  (transport as unknown as { getMessage: (id: string) => Promise<unknown> }).getMessage = async (id: string) =>
    parent ? { messageId: id, msgType: parent.msgType, content: parent.content, chatId: "oc_test" } : undefined;
  (transport as unknown as { getBotOpenId: () => string | undefined }).getBotOpenId = () => undefined;
  return transport;
}

test("引用文件消息：附件带上父消息 id，并补出说明文字", async () => {
  const parentId = "om_parent_file";
  const transport = makeTransport({
    msgType: "file",
    content: JSON.stringify({ file_key: "file_v3_abc", file_name: "app_logs.zip" }),
  });

  const quoted = await transport.getQuotedContext({ parentId });
  assert.ok(quoted, "引用文件消息应返回上下文而不是 null");
  assert.equal(quoted!.attachments.length, 1);
  assert.equal(quoted!.attachments[0].kind, "file");
  assert.equal(quoted!.attachments[0].fileKey, "file_v3_abc");
  assert.equal(quoted!.attachments[0].messageId, parentId, "下载资源必须用父消息 id");
  assert.match(quoted!.text, /引用了一条 file 消息/);
});

test("引用图片消息：附件带上父消息 id，并补出说明文字", async () => {
  const parentId = "om_parent_image";
  const transport = makeTransport({
    msgType: "image",
    content: JSON.stringify({ image_key: "img_v3_abc" }),
  });

  const quoted = await transport.getQuotedContext({ parentId, rootId: "om_root" });
  assert.ok(quoted);
  assert.equal(quoted!.attachments.length, 1);
  assert.equal(quoted!.attachments[0].kind, "image");
  assert.equal(quoted!.attachments[0].messageId, parentId, "parentId 优先于 rootId");
  assert.match(quoted!.text, /引用了一条 image 消息/);
});

test("引用文本消息：正文原样返回，不产生附件", async () => {
  const transport = makeTransport({
    msgType: "text",
    content: JSON.stringify({ text: "这条是要引用的正文" }),
  });

  const quoted = await transport.getQuotedContext({ parentId: "om_parent_text" });
  assert.ok(quoted);
  assert.equal(quoted!.text, "这条是要引用的正文");
  assert.deepEqual(quoted!.attachments, []);
});

test("没有引用关系时不展开父消息", async () => {
  const transport = makeTransport({
    msgType: "file",
    content: JSON.stringify({ file_key: "file_v3_abc" }),
  });

  assert.equal(await transport.getQuotedContext({}), null);
});

test("父消息取不到时返回 null，不抛错", async () => {
  const transport = makeTransport(undefined);
  assert.equal(await transport.getQuotedContext({ parentId: "om_missing" }), null);
});

test("引用 CardKit 2.0 卡片消息：传 card_msg_content_type=user_card_content 并还原正文", async () => {
  const calls: unknown[] = [];
  const transport = Object.create(FeishuTransport.prototype) as FeishuTransport & {
    sdkClient: unknown;
    config: { sendMaxRetries?: number };
    getBotOpenId: () => string | undefined;
  };
  transport.config = { sendMaxRetries: 0 };
  transport.getBotOpenId = () => undefined;
  transport.sdkClient = {
    im: {
      message: {
        get: async (req: unknown) => {
          calls.push(req);
          return {
            data: {
              items: [
                {
                  message_id: "om_card_v2",
                  msg_type: "interactive",
                  body: {
                    content: JSON.stringify({
                      schema: "2.0",
                      header: { title: { tag: "plain_text", content: "回复" } },
                      body: {
                        elements: [
                          { tag: "markdown", content: "这是 CardKit 2.0 卡片里的完整正文。" },
                        ],
                      },
                    }),
                  },
                },
              ],
            },
          };
        },
      },
    },
  };

  const quoted = await transport.getQuotedContext({ parentId: "om_card_v2" });
  assert.deepEqual(calls, [
    { path: { message_id: "om_card_v2" }, params: { card_msg_content_type: "user_card_content" } },
  ]);
  assert.ok(quoted);
  assert.equal(quoted!.msgType, "interactive");
  assert.match(quoted!.text, /这是 CardKit 2\.0 卡片里的完整正文。/);
});
