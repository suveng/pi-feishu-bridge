import test from "node:test";
import assert from "node:assert/strict";
import { detectInstallDrift, releaseDirFromPath, versionOfRelease } from "../src/feishu/install-watch.ts";

const AGENT = "/home/u/.pi/agent";

test("releaseDirFromPath extracts the managed release directory", () => {
  const p = `${AGENT}/install/releases/1.9.1/node_modules/@earendil-works/pi-coding-agent/dist/index.js`;
  assert.equal(
    releaseDirFromPath(p),
    `${AGENT}/install/releases/1.9.1`,
  );
});

test("releaseDirFromPath ignores paths outside a managed install", () => {
  assert.equal(releaseDirFromPath("/usr/lib/node_modules/@earendil-works/pi-coding-agent/dist/index.js"), undefined);
  assert.equal(releaseDirFromPath(undefined), undefined);
  assert.equal(releaseDirFromPath(`${AGENT}/install/releases/../node_modules/x.js`), undefined);
});

test("versionOfRelease reads the version segment", () => {
  assert.equal(versionOfRelease(`${AGENT}/install/releases/1.9.1`), "1.9.1");
  assert.equal(versionOfRelease(undefined), undefined);
});

test("no drift when the running release matches current-version", () => {
  const drift = detectInstallDrift({
    agentDir: AGENT,
    resolvePiPackage: () => `${AGENT}/install/releases/1.9.1/node_modules/@earendil-works/pi-coding-agent/dist/index.js`,
    readCurrentVersion: () => "1.9.1",
  });
  assert.equal(drift.drifted, false);
  assert.equal(versionOfRelease(drift.runningRelease), "1.9.1");
});

test("drift is reported when the daemon still runs the previous release", () => {
  const drift = detectInstallDrift({
    agentDir: AGENT,
    resolvePiPackage: () => `${AGENT}/install/releases/1.8.0/node_modules/@earendil-works/pi-coding-agent/dist/index.js`,
    readCurrentVersion: () => "1.9.1",
  });
  assert.equal(drift.drifted, true);
  assert.equal(versionOfRelease(drift.runningRelease), "1.8.0");
  assert.equal(versionOfRelease(drift.installedRelease), "1.9.1");
});

test("an unknown side never reports drift", () => {
  const noVersion = detectInstallDrift({
    agentDir: AGENT,
    resolvePiPackage: () => `${AGENT}/install/releases/1.8.0/node_modules/x/dist/index.js`,
    readCurrentVersion: () => undefined,
  });
  assert.equal(noVersion.drifted, false);

  const noRunning = detectInstallDrift({
    agentDir: AGENT,
    resolvePiPackage: () => undefined,
    readCurrentVersion: () => "1.9.1",
  });
  assert.equal(noRunning.drifted, false);
});
