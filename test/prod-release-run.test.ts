/**
 * 「发版并关闭任务集」执行器用例：假 transport + 假命令，不跑任何真实发版。
 *
 * 三条命门各一条：① 任一端失败即停且**不关集**；② 全端成功才调 completeCollection；
 * ③ 同一时刻只允许一个发版（锁），残留锁（进程已死）能被回收。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireReleaseLock,
  formatFailureText,
  releaseReleaseLock,
  releaseStateDir,
  runProdRelease,
  type RunCommand,
  type ReleaseStepResult,
} from "../src/feishu/prod-release-run.ts";
import type { ProdReleasePlan, ReleaseTarget } from "../src/feishu/prod-release-plan.ts";
import type { FeishuTransport } from "../src/feishu/transport.ts";

const roots: string[] = [];

test.after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

function makeRepo(): string {
  const base = mkdtempSync(join(tmpdir(), "pi-prod-release-run-"));
  roots.push(base);
  return base;
}

function target(key: ReleaseTarget["key"]): ReleaseTarget {
  return {
    key,
    label: key === "rust_server" ? "服务端 rust_server" : `端 ${key}`,
    ends: ["Rust"],
    cwdRel: key === "rust_server" ? "rust_server" : "",
    commands: [["./deploy_prd.sh"]],
    kind: "deploy",
  };
}

function planOf(repoRoot: string, targets: ReleaseTarget[]): ProdReleasePlan {
  return {
    ok: true,
    collection: "v1.3.7",
    poolRoot: join(repoRoot, "知识库", "需求池"),
    repoRoot,
    tasks: [{ id: "R-1", name: "需求一", stage: "待发布", ends: ["Rust"] }],
    blockers: [],
    reasons: [],
    targets,
    head: "abcdef1234567890",
    branch: "main",
    dirty: [],
    migrations: [],
    migrationsBase: "prod/rust_server-20261208",
    inWindow: true,
    estimateMinutes: 10,
  };
}

function fakeTransport(): { transport: FeishuTransport; texts: string[] } {
  const texts: string[] = [];
  const transport = {
    async sendText(_chatId: string, text: string) {
      texts.push(text);
    },
    async updateCard() {
      return;
    },
  } as unknown as FeishuTransport;
  return { transport, texts };
}

test("任一端失败立即停下、后面的端不跑、任务集不关", async () => {
  const repo = makeRepo();
  const { transport, texts } = fakeTransport();
  const ran: string[] = [];
  let completeCalled = 0;
  const runCommand: RunCommand = async (cmd, cwd) => {
    ran.push(`${cwd}::${cmd.join(" ")}`);
    return { code: cmd[0] === "./deploy_prd.sh" && ran.length === 1 ? 3 : 0, tail: "boom" };
  };
  const result = await runProdRelease({
    transport,
    chatId: "oc_x",
    plan: planOf(repo, [target("rust_server"), target("quasar")]),
    runCommand,
    complete: async () => {
      completeCalled += 1;
      return { ok: true, text: "关了" };
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.steps.length, 1, "失败后不应继续跑第二个端");
  assert.equal(result.failed?.key, "rust_server");
  assert.equal(completeCalled, 0, "失败绝不能归档关集");
  assert.ok(texts.some((t) => t.includes("没有关闭")), texts.join("\n"));
  assert.ok(texts.some((t) => t.includes("boom")), "失败回执要带最后输出");
});

test("全端成功才调 completeCollection，并把关集结果发给用户", async () => {
  const repo = makeRepo();
  const { transport, texts } = fakeTransport();
  const completeArgs: string[] = [];
  const result = await runProdRelease({
    transport,
    chatId: "oc_x",
    plan: planOf(repo, [target("rust_server"), target("quasar")]),
    runCommand: async () => ({ code: 0, tail: "ok" }),
    complete: async ({ collection }) => {
      completeArgs.push(collection);
      return { ok: true, text: "任务集 v1.3.7 已关闭" };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.steps.length, 2);
  assert.deepEqual(completeArgs, ["v1.3.7"]);
  assert.ok(texts.some((t) => t.includes("已关闭")), texts.join("\n"));
  // 每端完成各报一次：开始 + 2 端 + 汇总
  assert.ok(texts.filter((t) => t.startsWith("✅")).length >= 2, texts.join("\n"));
});

test("计划不通过时一个命令都不跑", async () => {
  const repo = makeRepo();
  const { transport, texts } = fakeTransport();
  let ran = 0;
  const plan = { ...planOf(repo, [target("rust_server")]), ok: false, reasons: ["工作区有未提交改动"] };
  const result = await runProdRelease({
    transport,
    chatId: "oc_x",
    plan,
    runCommand: async () => {
      ran += 1;
      return { code: 0, tail: "" };
    },
  });
  assert.equal(result.ok, false);
  assert.equal(ran, 0);
  assert.ok(texts.some((t) => t.includes("工作区有未提交改动")), texts.join("\n"));
});

test("发版锁：占用中拒绝第二次，进程已死的残留锁可回收", async () => {
  const repo = makeRepo();
  // 自己拿一把（process.pid 活着）
  assert.equal(acquireReleaseLock(repo, "v1.3.7").ok, true);
  const second = acquireReleaseLock(repo, "v1.3.8");
  assert.equal(second.ok, false, "同一个进程持锁期间不允许再发一次");
  assert.ok((second.error ?? "").includes("v1.3.7"), second.error);
  releaseReleaseLock(repo);
  assert.equal(existsSync(join(releaseStateDir(repo), "lock.json")), false);

  // 残留锁：pid 已死
  mkdirSync(releaseStateDir(repo), { recursive: true });
  writeFileSync(
    join(releaseStateDir(repo), "lock.json"),
    JSON.stringify({ pid: 999999, startedAt: new Date().toISOString(), collection: "旧的" }),
    "utf8",
  );
  assert.equal(acquireReleaseLock(repo, "v1.3.9").ok, true);
  const payload = JSON.parse(readFileSync(join(releaseStateDir(repo), "lock.json"), "utf8")) as { pid: number };
  assert.equal(payload.pid, process.pid);
  releaseReleaseLock(repo);
});

test("锁被别处占用时 runProdRelease 不执行任何端", async () => {
  const repo = makeRepo();
  const { transport, texts } = fakeTransport();
  acquireReleaseLock(repo, "别的集");
  let ran = 0;
  const result = await runProdRelease({
    transport,
    chatId: "oc_x",
    plan: planOf(repo, [target("rust_server")]),
    runCommand: async () => {
      ran += 1;
      return { code: 0, tail: "" };
    },
  });
  assert.equal(result.ok, false);
  assert.equal(ran, 0);
  assert.ok(texts.some((t) => t.includes("还在跑")), texts.join("\n"));
  releaseReleaseLock(repo);
});

test("失败回执文案：点明已完成的端与日志位置", () => {
  const step: ReleaseStepResult = {
    key: "quasar_h5",
    label: "H5 quasar_h5",
    ok: false,
    code: 1,
    durationMs: 42_000,
    logFile: "/tmp/x.log",
    tail: "line1\nline2",
  };
  const done: ReleaseStepResult = { ...step, key: "rust_server", label: "服务端 rust_server", ok: true, code: 0 };
  const text = formatFailureText(step, "v1.3.7", [done]);
  assert.ok(text.includes("任务集「v1.3.7」没有关闭"), text);
  assert.ok(text.includes("服务端 rust_server"), text);
  assert.ok(text.includes("/tmp/x.log"), text);
  assert.ok(text.includes("line2"), text);
});
