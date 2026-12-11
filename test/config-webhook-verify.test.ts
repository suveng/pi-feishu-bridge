/**
 * webhook 签名校验凭据（verificationToken/encryptKey）的配置解析测试。
 * 两条既有路径都要通：config.pi.json 字段 与 FEISHU_* 环境变量覆盖。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PI_SOURCE, loadBaseConfig, setRuntimeSource } from "../src/feishu/config.ts";

function withConfig(raw: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), "feishu-cfg-verify-"));
  const configPath = join(dir, "config.pi.json");
  writeFileSync(configPath, JSON.stringify({ appId: "cli_test", appSecret: "s", ...raw }));
  setRuntimeSource({ ...PI_SOURCE, configPath });
  return loadBaseConfig();
}

test("config.pi.json 的 verificationToken/encryptKey 会被读取并去空白", () => {
  try {
    const cfg = withConfig({ verificationToken: " vt-1 ", encryptKey: " ek-1 " });
    assert.equal(cfg?.verificationToken, "vt-1");
    assert.equal(cfg?.encryptKey, "ek-1");
  } finally {
    setRuntimeSource(PI_SOURCE);
  }
});

test("空串/非字符串当作未设（webhook 保持旧行为并打警告）", () => {
  try {
    const cfg = withConfig({ verificationToken: "   ", encryptKey: 123 });
    assert.equal(cfg?.verificationToken, undefined);
    assert.equal(cfg?.encryptKey, undefined);
  } finally {
    setRuntimeSource(PI_SOURCE);
  }
});

test("环境变量 FEISHU_VERIFICATION_TOKEN / FEISHU_ENCRYPT_KEY 走 env 分支", () => {
  const saved = { vt: process.env.FEISHU_VERIFICATION_TOKEN, ek: process.env.FEISHU_ENCRYPT_KEY, id: process.env.FEISHU_APP_ID, sec: process.env.FEISHU_APP_SECRET };
  try {
    process.env.FEISHU_APP_ID = "cli_env";
    process.env.FEISHU_APP_SECRET = "s";
    process.env.FEISHU_VERIFICATION_TOKEN = " vt-env ";
    process.env.FEISHU_ENCRYPT_KEY = "ek-env";
    const cfg = loadBaseConfig();
    assert.equal(cfg?.verificationToken, "vt-env");
    assert.equal(cfg?.encryptKey, "ek-env");
  } finally {
    for (const [key, value] of Object.entries({ FEISHU_VERIFICATION_TOKEN: saved.vt, FEISHU_ENCRYPT_KEY: saved.ek, FEISHU_APP_ID: saved.id, FEISHU_APP_SECRET: saved.sec })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

// B4：重放新鲜度窗口/时钟偏差也是显式白名单字段，两条配置通路都要能读
test("B4 config.pi.json 的 cardActionReplayWindowMs/cardActionClockSkewMs 会被读取；非法值回默认", () => {
  try {
    const cfg = withConfig({ cardActionReplayWindowMs: 60000, cardActionClockSkewMs: 5000 });
    assert.equal(cfg?.cardActionReplayWindowMs, 60000);
    assert.equal(cfg?.cardActionClockSkewMs, 5000);
    const dflt = withConfig({});
    assert.equal(dflt?.cardActionReplayWindowMs, 300000, "默认 5 分钟窗口");
    assert.equal(dflt?.cardActionClockSkewMs, 60000, "默认 60s 时钟偏差");
    const bad = withConfig({ cardActionReplayWindowMs: -1, cardActionClockSkewMs: "abc" });
    assert.equal(bad?.cardActionReplayWindowMs, 300000, "非法值回默认");
    assert.equal(bad?.cardActionClockSkewMs, 60000);
  } finally {
    setRuntimeSource(PI_SOURCE);
  }
});

test("B4 环境变量 FEISHU_CARD_ACTION_REPLAY_WINDOW_MS / FEISHU_CARD_ACTION_CLOCK_SKEW_MS 走 env 分支", () => {
  const saved = {
    win: process.env.FEISHU_CARD_ACTION_REPLAY_WINDOW_MS,
    skew: process.env.FEISHU_CARD_ACTION_CLOCK_SKEW_MS,
    id: process.env.FEISHU_APP_ID,
    sec: process.env.FEISHU_APP_SECRET,
  };
  try {
    process.env.FEISHU_APP_ID = "cli_env";
    process.env.FEISHU_APP_SECRET = "s";
    process.env.FEISHU_CARD_ACTION_REPLAY_WINDOW_MS = "120000";
    process.env.FEISHU_CARD_ACTION_CLOCK_SKEW_MS = "15000";
    const cfg = loadBaseConfig();
    assert.equal(cfg?.cardActionReplayWindowMs, 120000);
    assert.equal(cfg?.cardActionClockSkewMs, 15000);
  } finally {
    for (const [key, value] of Object.entries({
      FEISHU_CARD_ACTION_REPLAY_WINDOW_MS: saved.win,
      FEISHU_CARD_ACTION_CLOCK_SKEW_MS: saved.skew,
      FEISHU_APP_ID: saved.id,
      FEISHU_APP_SECRET: saved.sec,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

// 2026-12-11 踩过的坑：loadBaseConfig 是**显式字段白名单**，新字段不在那里搬一次，
// config.pi.json 里写了也会被静默丢弃（审查汇总会以为「没配 webhook」而只回到会话）。
test("TC-F-RELEASE-002-45 config.pi.json 的 devNotifyWebhook 会被读取并去空白", () => {
  try {
    const cfg = withConfig({ devNotifyWebhook: " https://open.feishu.cn/open-apis/bot/v2/hook/abc " });
    assert.equal(cfg?.devNotifyWebhook, "https://open.feishu.cn/open-apis/bot/v2/hook/abc");
    assert.equal(withConfig({ devNotifyWebhook: "   " })?.devNotifyWebhook, undefined, "空串当未设，不要拿空地址发请求");
    assert.equal(withConfig({ devNotifyWebhook: 123 })?.devNotifyWebhook, undefined, "非字符串当未设");
  } finally {
    setRuntimeSource(PI_SOURCE);
  }
});

// 用 FEISHU_APP_ID/SECRET 启的实例走 env 分支，那条通路也得能配同一个出口
test("TC-F-RELEASE-002-46 环境变量 FEISHU_DEV_NOTIFY_WEBHOOK 走 env 分支", () => {
  const saved = {
    hook: process.env.FEISHU_DEV_NOTIFY_WEBHOOK,
    id: process.env.FEISHU_APP_ID,
    sec: process.env.FEISHU_APP_SECRET,
  };
  try {
    process.env.FEISHU_APP_ID = "cli_env";
    process.env.FEISHU_APP_SECRET = "s";
    process.env.FEISHU_DEV_NOTIFY_WEBHOOK = " https://open.feishu.cn/open-apis/bot/v2/hook/env ";
    assert.equal(loadBaseConfig()?.devNotifyWebhook, "https://open.feishu.cn/open-apis/bot/v2/hook/env");
  } finally {
    for (const [key, value] of Object.entries({
      FEISHU_DEV_NOTIFY_WEBHOOK: saved.hook,
      FEISHU_APP_ID: saved.id,
      FEISHU_APP_SECRET: saved.sec,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
