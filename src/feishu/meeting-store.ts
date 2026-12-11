/**
 * 会议机器人状态持久化（跟 bridge-store / schedule-store / setup-wizard-store 同套路）：
 * 一个实例目录一份 `<实例目录>/meeting.pi.json`，daemon 重启后 leave/status 可恢复。
 * 读写走 config.ts 的 readJson/writeJson（后者 chmod 0600）。
 * 状态形状不对整份丢弃（normalizeMeetingState fail-closed），不带坏状态跑写操作。
 */
import { dirname, join } from "node:path";
import { getRuntimeSource, readJson, removePath, writeJson } from "./config.ts";
import { normalizeMeetingState, type MeetingState } from "./meeting.ts";

function meetingPath(): string {
  return join(dirname(getRuntimeSource().configPath), "meeting.pi.json");
}

export class MeetingStore {
  private readonly path: string;

  constructor(path = meetingPath()) {
    this.path = path;
  }

  get(): MeetingState | undefined {
    return normalizeMeetingState(readJson<unknown>(this.path, undefined));
  }

  save(state: MeetingState): MeetingState {
    const next: MeetingState = { ...state, version: 1, updatedAt: Date.now() };
    writeJson(this.path, next);
    return next;
  }

  clear(): void {
    removePath(this.path);
  }

  get pathUsed(): string {
    return this.path;
  }
}