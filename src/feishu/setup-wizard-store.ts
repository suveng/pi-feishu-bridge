/**
 * /setup 引导向导的持久化存储（跟 bridge-store / schedule-store 同一套路）：
 * 一个实例目录一份 `<实例目录>/setup-wizard.pi.json`，daemon 重启后向导可恢复。
 * 读写走 config.ts 的 readJson/writeJson（后者 chmod 0600）。
 * 状态形状不对整份丢弃（normalizeWizardState fail-closed），不带坏状态跑写操作。
 */
import { dirname, join } from "node:path";
import { getRuntimeSource, readJson, removePath, writeJson } from "./config.ts";
import { normalizeWizardState, type SetupWizardState } from "./setup-wizard.ts";

function wizardPath(): string {
  return join(dirname(getRuntimeSource().configPath), "setup-wizard.pi.json");
}

export class SetupWizardStore {
  private readonly path: string;

  constructor(path = wizardPath()) {
    this.path = path;
  }

  get(): SetupWizardState | undefined {
    return normalizeWizardState(readJson<unknown>(this.path, undefined));
  }

  save(state: SetupWizardState): SetupWizardState {
    const next: SetupWizardState = { ...state, version: 1, updatedAt: Date.now() };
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