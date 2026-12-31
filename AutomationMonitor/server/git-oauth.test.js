import { test } from "node:test";
import assert from "node:assert/strict";
import { createGitOAuth } from "./git-oauth.js";

function fixture({ devicePolls = 1 } = {}) {
  let config = {};
  const stored = [];
  let clock = 1_000_000;
  let tokenCalls = 0;
  const fetchImpl = async (url) => {
    let payload = {};
    if (url.includes("login/device/code")) payload = { device_code: "dc", user_code: "ABCD-1234", verification_uri: "https://github.com/login/device", interval: 0, expires_in: 900 };
    else if (url.includes("login/oauth/access_token")) {
      tokenCalls++;
      payload = tokenCalls > devicePolls ? { access_token: "gh-token" } : { error: "authorization_pending" };
    } else if (url.includes("api.github.com/user")) payload = { login: "octocat" };
    else if (url.includes("/oauth/token")) payload = { access_token: "gl-token" };
    else if (url.includes("/api/v4/user")) payload = { username: "tanuki" };
    else if (url.includes("/api/v1/user")) payload = { login: "tea" };
    return { status: 200, text: async () => JSON.stringify(payload) };
  };
  const oauth = createGitOAuth({
    port: 4174,
    loadConfig: async () => config,
    saveConfig: async (next) => { config = next; },
    storeCredential: async (input) => { stored.push(input); return { ok: true, host: input.host }; },
    fetchImpl,
    now: () => clock,
    log: async () => {}
  });
  return { oauth, stored, setClock: (v) => { clock = v; }, getConfigRaw: () => config };
}

test("config requires client id and normalizes host", async () => {
  const f = fixture();
  assert.equal((await f.oauth.setConfig("gitlab", { clientId: "" })).ok, false);
  assert.equal((await f.oauth.setConfig("gitlab", { clientId: "abc", host: "https://GitLab.example.com/x" })).ok, true);
  const cfg = await f.oauth.getConfig();
  assert.equal(cfg.gitlab.clientId, "abc");
  assert.equal(cfg.gitlab.host, "gitlab.example.com");
  assert.equal(cfg.github.host, "github.com");
});

test("github device flow polls until authorized and stores the token", async () => {
  const f = fixture({ devicePolls: 1 });
  await f.oauth.setConfig("github", { clientId: "cid" });
  const start = await f.oauth.start("github");
  assert.equal(start.ok, true);
  assert.equal(start.mode, "device");
  assert.equal(start.userCode, "ABCD-1234");
  assert.equal(f.oauth.getState("github").phase, "pending");
  await new Promise((r) => setTimeout(r, 80));
  const state = f.oauth.getState("github");
  assert.equal(state.phase, "done");
  assert.equal(state.username, "octocat");
  assert.deepEqual(f.stored, [{ host: "github.com", username: "octocat", token: "gh-token" }]);
});

test("gitlab PKCE authorize url and callback exchange store credentials", async () => {
  const f = fixture();
  await f.oauth.setConfig("gitlab", { clientId: "cid" });
  const start = await f.oauth.start("gitlab");
  assert.equal(start.ok, true);
  assert.equal(start.mode, "authorize");
  const url = new URL(start.authorizeUrl);
  assert.equal(url.origin, "https://gitlab.com");
  assert.equal(url.pathname, "/oauth/authorize");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.searchParams.get("redirect_uri"), "http://127.0.0.1:4174/api/git-auth/oauth/callback/gitlab");
  const state = url.searchParams.get("state");
  assert.equal((await f.oauth.callback("gitlab", { code: "c", state: "wrong" })).ok, false);
  const done = await f.oauth.callback("gitlab", { code: "c", state });
  assert.equal(done.ok, true);
  assert.equal(f.oauth.getState("gitlab").phase, "done");
  assert.deepEqual(f.stored, [{ host: "gitlab.com", username: "tanuki", token: "gl-token" }]);
});

test("expired sessions fail and cancel clears pending", async () => {
  const f = fixture();
  await f.oauth.setConfig("gitea", { clientId: "cid", host: "gitea.example.com" });
  const start = await f.oauth.start("gitea");
  const state = new URL(start.authorizeUrl).searchParams.get("state");
  f.setClock(1_000_000 + 11 * 60 * 1000);
  assert.equal((await f.oauth.callback("gitea", { code: "c", state })).ok, false);
  assert.equal(f.oauth.getState("gitea").phase, "error");
  assert.equal((await f.oauth.cancel("gitea")).ok, true);
  assert.equal(f.oauth.getState("gitea").phase, "idle");
});

test("start without client id guides registration", async () => {
  const f = fixture();
  const result = await f.oauth.start("github");
  assert.equal(result.ok, false);
  assert.match(result.error, /Client ID/);
});