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
