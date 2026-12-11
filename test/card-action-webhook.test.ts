/**
 * 卡片回调 webhook 通道的签名校验测试（真 HTTP + 真 SDK，不连飞书）。
 *
 * 校验矩阵（SDK 1.77 按 payload 形态路由 + 本仓补的交叉格式门）：
 *   - verificationToken：旧版平铺回调按 sha1(timestamp+nonce+token+body) 校验（SDK）；
 *     schema2.0 回调 SDK 只在配了 encryptKey 时才验签，所以本仓在包装层补 header.token 比对
 *     （B4 起用常量时间 timingSafeEqual），错/缺一律拒；加密回调没 encryptKey 解不开，自然被拒。
 *   - encryptKey：schema2.0/加密回调按 sha256(timestamp+nonce+encryptKey+body) 校验（SDK），
 *     加密 payload 走 AES 解密；**已知局限**：旧版平铺格式没有任何已配凭据能验，
 *     只配 encryptKey 时它仍不校验（启动警告 + README 已写明；拒绝会误伤解密后的旧版回调）。
 *   - 两者都没配：保持旧行为（不校验），但 debug 日志必须有 unverified 警告。
 * B4 起包装层另有重放新鲜度门（见 webhook-replay.test.ts），所以本文件的签名时间戳/
 * create_time 一律用**当前时间**构造，避免被新鲜度窗误拒。
 * 必红自检：把 card-action-webhook.ts 里的 { verificationToken, encryptKey } 改回 {}，
 * 或删掉包装层的 header.token 比对门，跑本文件必须变红。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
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

/** schema 2.0 卡片回调 payload：SDK parse 后字段平铺到 context/operator。
 *  create_time 官方口径是微秒级字符串；用当前时间构造（B4 新鲜度门默认 5 分钟窗口）。 */
const SCHEMA2_PAYLOAD = {
  schema: "2.0",
  header: { event_id: "e1", event_type: "card.action.trigger", create_time: String(Date.now() * 1000), token: "vt" },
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
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = "nonce-1";
  const sig = signature ?? createHash("sha1").update(timestamp + nonce + token + JSON.stringify(payload)).digest("hex");
  return { "x-lark-request-timestamp": timestamp, "x-lark-request-nonce": nonce, "x-lark-signature": sig };
}

function sha256Headers(payload: unknown, encryptKey: string, signature?: string) {
  const timestamp = String(Math.floor(Date.now() / 1000));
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

/* ---------------- M1 交叉格式：只配一项凭据时另一格式不能敞开着 ---------------- */

test("安全：只配 verificationToken × 无签名 schema2.0（header.token 错/缺）→ 拒绝", async () => {
  const { webhook, received, post } = await startWebhook({ verificationToken: "vt-secret" });
  try {
    // SCHEMA2_PAYLOAD 的 header.token 是 "vt"，与配置的 "vt-secret" 不等；无签名头。
    // SDK 对 schema2.0 只查 encryptKey（未配→放行），必须靠包装层的 token 比对拦住。
    await post(SCHEMA2_PAYLOAD);
    assert.equal(received.length, 0, "header.token 不等的无签名 schema2.0 不能触发卡片动作");
    const noToken = structuredClone(SCHEMA2_PAYLOAD);
    delete (noToken.header as any).token;
    await post(noToken);
    assert.equal(received.length, 0, "缺 header.token 的无签名 schema2.0 不能触发卡片动作");
  } finally {
    await webhook.stop();
  }
});

test("只配 verificationToken × schema2.0 带正确 header.token → 放行（合法回调不误伤）", async () => {
  const { webhook, received, post } = await startWebhook({ verificationToken: "vt" });
  try {
    await post(SCHEMA2_PAYLOAD); // header.token === "vt"，无签名头也认（token 即共享秘密）
    assert.equal(received.length, 1);
    assert.deepEqual(received[0].value, { action: "pi_feishu_appr_pass", code: "IC" });
  } finally {
    await webhook.stop();
  }
});

test("已知局限（文档化）：只配 encryptKey × 无签名旧版平铺 → 仍不校验，但启动警告必须点名", async () => {
  // 旧版平铺只能由 verificationToken 的 sha1 验；encryptKey 验不了它。
  // 不拒绝的原因：SDK 解密后的加密旧版回调与平铺格式无法区分，拒绝会误伤合法路径。
  // 处理口径：启动警告 + README 写明「只配 encryptKey 时旧版平铺仍不校验，建议两项都配」。
  // 捕获本次 start() 的 console.error（debug 日志跨用例共享，不能只靠它隔离）。
  const warnings: string[] = [];
  const origError = console.error;
  let hook: Awaited<ReturnType<typeof startWebhook>>;
  console.error = (...args: unknown[]) => { warnings.push(args.map(String).join(" ")); };
  try {
    hook = await startWebhook({ encryptKey: "ek-secret" });
  } finally {
    console.error = origError;
  }
  const { webhook, received, post } = hook;
  try {
    assert.ok(
      warnings.some((w) => w.includes("旧版平铺") && w.includes("仍不做校验")),
      "启动警告必须点名旧版平铺格式仍不校验",
    );
    await post(LEGACY_PAYLOAD);
    assert.equal(received.length, 1, "当前实现放行（已知局限，非安全承诺）；若改为拒绝，同步改警告/README/本用例");
    const log = readFileSync(join(dataDir, "debug.pi.log"), "utf8");
    assert.ok(log.includes("feishu.card.webhook.partial_verify"), "必须有 encryptKey-only 的部分覆盖警告");
    assert.ok(log.includes("legacy-flat"), "警告必须点名 unprotected 的格式");
  } finally {
    await webhook.stop();
  }
});

/* ---------------- 加密 payload（encrypt 字段）解密路径 ---------------- */

/** 按 SDK AESCipher 的逆操作构造加密 payload：key=sha256(encryptKey)，AES-256-CBC，前 16 字节 IV */
function encryptPayload(inner: unknown, encryptKey: string): string {
  const key = createHash("sha256").update(encryptKey).digest();
  const iv = randomBytes(16);
  const cipher = createCipheriv("aes-256-cbc", key, iv);
  const enc = Buffer.concat([cipher.update(JSON.stringify(inner), "utf8"), cipher.final()]);
  return Buffer.concat([iv, enc]).toString("base64");
}

test("encryptKey：加密 payload 正确签名 → AES 解密后进 handler；签名错 → 拒绝", async () => {
  const { webhook, received, post } = await startWebhook({ encryptKey: "ek-secret" });
  try {
    const outer = { encrypt: encryptPayload(LEGACY_PAYLOAD, "ek-secret") };
    await post(outer, sha256Headers(outer, "ek-secret"));
    assert.equal(received.length, 1, "合法加密回调应解密并分派");
    assert.deepEqual(received[0].value, { action: "pi_feishu_appr_pass", code: "IC" });
    const bad = { encrypt: encryptPayload(LEGACY_PAYLOAD, "ek-secret") };
    await post(bad, sha256Headers(bad, "ek-secret", "deadbeef"));
    assert.equal(received.length, 1, "签名错的加密回调不能追加触发");
  } finally {
    await webhook.stop();
  }
});
