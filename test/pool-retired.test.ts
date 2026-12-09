import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parsePoolCommand, RETIRED_POOL_COMMANDS, runPoolCommand } from "../src/feishu/requirement-pool.ts";

/**
 * 2026-12-09 收尾：池与版本并入任务集后，
 *   · 旧命令一律「退役 + 指路」，不再执行业务逻辑；
 *   · 新命令 /pool-migrate 作为启动迁移失败时的手动兜底。
 */

const roots: string[] = [];

test.afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeWorkspace(): string {
  const base = mkdtempSync(join(tmpdir(), "pi-pool-retired-"));
  roots.push(base);
  const root = join(base, "知识库", "需求池");
  for (const stage of ["规划中", "分析中", "开发中", "测试中", "待发布", "已发生产"]) {
    mkdirSync(join(root, stage), { recursive: true });
  }
  return base;
}

test("TC-POOL-165 退役命令只回指路，不再解析业务参数", () => {
  for (const name of Object.keys(RETIRED_POOL_COMMANDS)) {
    assert.deepEqual(parsePoolCommand(`/${name}`), { kind: "retired", name }, `${name} 必须退役`);
  }
  const base = makeWorkspace();
  const reply = runPoolCommand(base, { kind: "retired", name: "pool-push" });
  assert.ok(reply.includes("移入任务集"), `指路要给出替代做法：${reply}`);
  assert.ok(reply.includes("推进"), "要说明阶段推进怎么走");
});

test("TC-POOL-166 /pool-migrate 手动兜底：版本转任务集、任务归属迁移", () => {
  const base = makeWorkspace();
  const root = join(base, "知识库", "需求池");
  writeFileSync(
    join(root, "版本.json"),
    JSON.stringify([{ name: "1.3.6", state: "进行中", created_at: "2026-12-01T00:00:00.000Z" }]),
    "utf8",
  );
  const dir = join(root, "分析中", "R-20261209-迁移验证");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify({ id: "R-20261209-迁移验证", name: "迁移验证", stage: "分析中", version: "1.3.6" }),
    "utf8",
  );

  assert.deepEqual(parsePoolCommand("/pool-migrate"), { kind: "migrate" });
  assert.equal(parsePoolCommand("/pool-migrate 多余"), undefined, "不接受参数");

  const reply = runPoolCommand(base, { kind: "migrate" });
  // 新建 2 个 = 版本 1.3.6 + 自动补建的「临时任务集」
  assert.match(reply, /迁移完成：新建 2 个、冻结 0 个、迁移任务 1 个/, reply);

  const collections = JSON.parse(readFileSync(join(root, "任务集.json"), "utf8")) as Array<{ name: string }>;
  assert.ok(collections.some((item) => item.name === "1.3.6"), "版本要落成同名任务集");
  const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Record<string, unknown>;
  assert.equal(manifest.collection, "1.3.6", "任务归属要迁到任务集");
  assert.equal(manifest.version, "", "旧版本字段要清空");
});
