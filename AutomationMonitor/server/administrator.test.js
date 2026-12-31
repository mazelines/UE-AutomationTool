import { test } from "node:test";
import assert from "node:assert/strict";
import { requireAdministrator } from "./administrator.js";
test("administrator token permits startup", async () => {
  await requireAdministrator({ platform: "win32", run: async () => ({ stdout: "True\r\n" }) });
});
test("non-admin is the default and starts with a warning", async () => {
  const warnings = [];
  await requireAdministrator({ platform: "win32", run: async () => ({ stdout: "False\r\n" }), warn: (message) => warnings.push(message) });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /without administrator privileges/);
});
test("opt-in strict mode blocks non-admin startup with launcher instructions", async () => {
  await assert.rejects(requireAdministrator({ platform: "win32", run: async () => ({ stdout: "False\r\n" }), requireAdmin: true }), /Start-Dev.cmd/);
});
test("permission probe failure does not block default startup", async () => {
  const warnings = [];
  await requireAdministrator({ platform: "win32", run: async () => { throw new Error("probe failed"); }, warn: (message) => warnings.push(message) });
  assert.match(warnings[0], /probe failed/);
});
test("opt-in strict mode still fails when the permission probe errors", async () => {
  await assert.rejects(requireAdministrator({ platform: "win32", run: async () => { throw new Error("probe failed"); }, requireAdmin: true }), /probe failed/);
});