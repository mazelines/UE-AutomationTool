import test from "node:test";
import assert from "node:assert/strict";
import { terminalArgs } from "./ai/qwen-terminal.js";
import { createWorkspace } from "./workspace.js";
import { resolveProviderOrder } from "./ai/providers.js";

test("Qwen starts interactively in plan mode with both selected log paths", () => {
  const args = terminalArgs({ logName: "run 1.log", buildLogName: "build.log" }, "logs");
  assert.deepEqual(args.slice(0, -1), ["--model", "qwen4-max", "--approval-mode", "plan", "-i"]);
  assert.match(args.at(-1), /run 1\.log/);
  assert.match(args.at(-1), /build\.log/);
  assert.throws(() => terminalArgs({ logName: "../outside.log" }, "logs"));
  assert.throws(() => terminalArgs({ logName: 'bad"name' }, "logs"));
});

test("old API credentials and provider choices never reach automatic diagnosis", () => {
  const ws = { ai: { primaryProviderId: "qwen", secondaryProviderId: "zai",
    providers: { qwen: { enabled: true, apiKey: "obsolete" }, zai: { enabled: true } } } };
  createWorkspace({}).applyAiDefaults(ws);
  assert.deepEqual(resolveProviderOrder(ws.ai).map(p => p.id), ["codex"]);
  assert.ok(!JSON.stringify(ws.ai).includes("obsolete"));
});
