import test from "node:test";
import assert from "node:assert/strict";
import { extractLastAssistantFailure } from "../src/adapters/pi/PiConversationRuntime.ts";

const session = (messages: unknown[]) => ({ messages }) as any;

test("returns undefined when the last assistant turn finished normally", () => {
  const s = session([
    { role: "user", content: "hi" },
    { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] },
  ]);
  assert.equal(extractLastAssistantFailure(s), undefined);
});

test("returns the errorMessage when the last assistant turn errored out", () => {
  const s = session([
    { role: "user", content: "hi" },
    {
      role: "assistant",
      stopReason: "error",
      content: [],
      errorMessage:
        "Cannot find module '/home/u/.pi/agent/install/releases/1.8.0/node_modules/@earendil-works/pi-coding-agent/dist/bundle/chunks/openai-responses-AVMLOXIQ.js'",
    },
  ]);
  const notice = extractLastAssistantFailure(s);
  assert.ok(notice);
  assert.match(notice!, /Cannot find module/);
  assert.match(notice!, /openai-responses-AVMLOXIQ\.js/);
});

test("falls back to a generic notice when the error carries no message", () => {
  const s = session([{ role: "assistant", stopReason: "error", content: [] }]);
  assert.equal(extractLastAssistantFailure(s), "模型调用失败（未返回错误详情）");
});

test("caps very long error messages so they stay readable in a Feishu card", () => {
  const s = session([
    { role: "assistant", stopReason: "error", content: [], errorMessage: "x".repeat(2000) },
  ]);
  const notice = extractLastAssistantFailure(s)!;
  assert.equal(notice.length, 500 + "…（已截断）".length);
  assert.match(notice, /已截断/);
});

test("ignores tool results and keeps looking for the last assistant message", () => {
  const s = session([
    { role: "assistant", stopReason: "error", content: [], errorMessage: "boom" },
    { role: "toolResult", content: "ignored" },
  ]);
  assert.equal(extractLastAssistantFailure(s), "boom");
});
