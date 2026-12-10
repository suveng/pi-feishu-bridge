/**
 * 卡片回调 webhook 通道的签名校验测试（真 HTTP + 真 SDK，不连飞书）。
 *
 * 安全关键（必红自检对象）：
 *   - 配了 verificationToken：旧版卡片回调按 sha1(timestamp+nonce+token+body) 校验，
 *     签名错/缺签名一律不进 onCardAction（审批同意/拒绝也走这条通道，不能被伪造）；
 *   - 配了 encryptKey：schema 2.0 回调按 sha256(timestamp+nonce+encryptKey+body) 校验；
 *   - 两者都没配：保持旧行为（不校验），但 debug 日志必须有 unverified 警告。
 * 把 card-action-webhook.ts 里的 { verificationToken, encryptKey } 改回 {} 跑本文件，必须变红。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataDir = mkdtempSync(join(tmpdir(), "feishu-card-webhook-"));
process.env.FEISHU_DATA_DIR = dataDir;
const { FeishuCardActionWebhook } = await import("../src/feishu/card-action-webhook.ts");

test.after(() => rmSync(dataDir, { recursive: true, force: true }));

/** 旧版（无 schema）卡片回调 payload：normalizeCardAction 认平铺字段 */
const LEGACY_PAYLOAD = {
  open_id: "ou_approver",
  open_message_id: "om_1",
  open_chat_id: "oc_1",
  action: { value: { action: "pi_feishu_appr_pass", code: "IC" } },
};

/** schema 2.0 卡片回调 payload：SDK parse 后字段平铺到 context/operator */
const SCHEMA2_PAYLOAD = {
  schema: "2.0",
  header: { event_id: "e1", event_type: "card.action.trigger", create_time: "1", token: "vt" },
  event: {
    operator: { open_id: "ou_approver" },
    context: { open_message_id: "om_1", open_chat_id: "oc_1" },
    action: { value: { action: "pi_feishu_appr_pass", code: "IC" } },
  },
};

let portSeq = 33000 + Math.floor(Math.random() * 2000);

async function startWebhook(config: Record<string, unknown>) {
  const received: any[] = [];
  const port = portSeq++;
  const webhook = new FeishuCardActionWebhook(
    {
      appId: "cli_test",
      appSecret: "secret",
      domain: "feishu",
      cardActionWebhookHost: "127.0.0.1",
      cardActionWebhookPort: port,
      cardActionWebhookPath: "/webhook/card",
      ...config,
    } as any,
    async (action) => {
      received.push(action);
      return { toast: { type: "success", content: "ok" } };
    },
  );
  await webhook.start();
  const post = async (payload: unknown, headers: Record<string, string> = {}) => {
    const body = JSON.stringify(payload);
    const res = await fetch(`http://127.0.0.1:${port}/webhook/card`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body,
    });
    return { status: res.status, text: await res.text() };
  };
  return { webhook, received, post };
}

function sha1Headers(payload: unknown, token: string, signature?: string) {
  const timestamp = "1700000000";
  const nonce = "nonce-1";
  const sig = signature ?? createHash("sha1").update(timestamp + nonce + token + JSON.stringify(payload)).digest("hex");
  return { "x-lark-request-timestamp": timestamp, "x-lark-request-nonce": nonce, "x-lark-signature": sig };
}

function sha256Headers(payload: unknown, encryptKey: string, signature?: string) {
  const timestamp = "1700000000";
  const nonce = "nonce-2";
  const sig = signature ?? createHash("sha256").update(timestamp + nonce + encryptKey + JSON.stringify(payload)).digest("hex");
  return { "x-lark-request-timestamp": timestamp, "x-lark-request-nonce": nonce, "x-lark-signature": sig };
}

test("verificationToken：签名正确的旧版回调进 handler，value 完整透传", async () => {
  const { webhook, received, post } = await startWebhook({ verificationToken: "vt-secret" });
  try {
    const res = await post(LEGACY_PAYLOAD, sha1Headers(LEGACY_PAYLOAD, "vt-secret"));
    assert.equal(res.status, 200);
    assert.equal(received.length, 1);
    assert.deepEqual(received[0].value, { action: "pi_feishu_appr_pass", code: "IC" });
    assert.ok(res.text.includes("ok"), "toast 应原样透传");
  } finally {
    await webhook.stop();
  }
});

test("安全：verificationToken 签名错误/缺签名 → 绝不进 handler（伪造审批动作被挡）", async () => {
  const { webhook, received, post } = await startWebhook({ verificationToken: "vt-secret" });
  try {
    await post(LEGACY_PAYLOAD, sha1Headers(LEGACY_PAYLOAD, "vt-secret", "deadbeef"));
    assert.equal(received.length, 0, "错误签名不能触发卡片动作");
    await post(LEGACY_PAYLOAD); // 无任何签名头
    assert.equal(received.length, 0, "缺签名不能触发卡片动作");
    // 用别的 token 算的合法形状签名也不行
    await post(LEGACY_PAYLOAD, sha1Headers(LEGACY_PAYLOAD, "attacker-guess"));
    assert.equal(received.length, 0);
  } finally {
    await webhook.stop();
  }
});

test("encryptKey：schema 2.0 回调按 sha256 校验，签名错不进 handler", async () => {
  const { webhook, received, post } = await startWebhook({ encryptKey: "ek-secret" });
  try {
    await post(SCHEMA2_PAYLOAD, sha256Headers(SCHEMA2_PAYLOAD, "ek-secret"));
    assert.equal(received.length, 1);
    assert.deepEqual(received[0].value, { action: "pi_feishu_appr_pass", code: "IC" });
    await post(SCHEMA2_PAYLOAD, sha256Headers(SCHEMA2_PAYLOAD, "ek-secret", "deadbeef"));
    assert.equal(received.length, 1, "错误签名不能追加触发");
    await post(SCHEMA2_PAYLOAD);
    assert.equal(received.length, 1, "缺签名不能追加触发");
  } finally {
    await webhook.stop();
  }
});

test("未配置 verificationToken/encryptKey：保持旧行为（不校验）但记录 unverified 警告", async () => {
  const { webhook, received, post } = await startWebhook({});
  try {
    await post(LEGACY_PAYLOAD); // 无签名也放行（兼容旧部署）
    assert.equal(received.length, 1);
    const log = readFileSync(join(dataDir, "debug.pi.log"), "utf8");
    assert.ok(log.includes("feishu.card.webhook.unverified"), "必须留下 webhook 未校验的警告日志");
  } finally {
    await webhook.stop();
  }
});
