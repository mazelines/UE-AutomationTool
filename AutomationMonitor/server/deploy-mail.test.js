import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { notifyDrive, setRecipient } from "./deploy-mail.js";

test("per-repo recipient, no fixed From, no folder ID and no duplicate delivery", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "mail-test-"));
  const old = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = root;
  t.after(async () => {
    if (old) process.env.LOCALAPPDATA = old; else delete process.env.LOCALAPPDATA;
    await rm(root, {recursive:true,force:true});
  });
  const entry = {ok:true,targetId:"gdrive",delivery:"cloud-upload",action:"Deployed 6.123",at:new Date().toISOString(),destination:"gdrive:private-folder/Engine.7z"};
  let calls = 0;
  const send = async raw => {
    calls++;
    const [head, body] = Buffer.from(raw,"base64url").toString().split("\r\n\r\n");
    assert.match(head, /^To: ops@example.com/);
    assert.doesNotMatch(head, /^From:/mi);
    const text = Buffer.from(body,"base64").toString();
    assert.match(text, /Engine\.7z/);
    assert.doesNotMatch(text, /private-folder/);
    return "message-id";
  };
  await assert.rejects(setRecipient(root, "ops@example.com\r\nBcc: x@example.com"));
  await setRecipient(root, "ops@example.com");
  assert.equal(await notifyDrive(root, {...entry,ok:false}, send), "skipped");
  assert.equal(await notifyDrive(root, {...entry,targetId:"smb"}, send), "skipped");
  assert.equal(await notifyDrive(root, entry, send), "sent");
  assert.equal(await notifyDrive(root, entry, send), "duplicate");
  await setRecipient(root, "");
  assert.equal(await notifyDrive(root, entry, send), "disabled");
  assert.equal(calls, 1);
});
