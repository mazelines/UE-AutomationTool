import { test } from "node:test";
import assert from "node:assert/strict";
import { createGitAuth } from "./git-auth.js";

const CREDS = "C:/creds/git-credentials";

function fixture() {
  const calls = [];
  const windows = [];
  const auth = createGitAuth({
    credentialsFile: CREDS,
    run: async (args, options) => {
      calls.push({ args, input: options?.input });
      if (args.includes("fill")) return { stdout: "protocol=https\nhost=gitlab.com\nusername=user\npassword=secret\n" };
      return { stdout: "" };
    },
    openWindow: (command) => { windows.push(command); }
  });
  return { auth, calls, windows };
}

test("host normalization accepts URLs and bare hosts, rejects injection", () => {
  const { auth } = fixture();
  assert.equal(auth.normalizeHost("https://GitLab.com/group/repo"), "gitlab.com");
  assert.equal(auth.normalizeHost("gitea.example.com:3000"), "gitea.example.com:3000");
  assert.equal(auth.normalizeHost("bad host\n"), null);
  assert.equal(auth.normalizeHost(""), null);
});

test("server git calls use only the credential-store helper, never GCM", () => {
  const { auth } = fixture();
  assert.deepEqual(auth.helperArgs, ["-c", "credential.helper=", "-c", `credential.helper=store --file=${CREDS}`]);
});

test("store writes credential approve input and never returns the token", async () => {
  const { auth, calls } = fixture();
  const result = await auth.store({ host: "https://gitlab.com", username: "user", token: "tok123" });
  assert.equal(result.ok, true);
  assert.equal(result.host, "gitlab.com");
  assert.equal(JSON.stringify(result).includes("tok123"), false);
  assert.deepEqual(calls[0].args.slice(-2), ["credential", "approve"]);
  assert.ok(calls[0].args.includes(`credential.helper=store --file=${CREDS}`));
  assert.equal(calls[0].input, "protocol=https\nhost=gitlab.com\nusername=user\npassword=tok123\n\n");
});

test("store rejects missing fields and newline injection", async () => {
  const { auth, calls } = fixture();
  assert.equal((await auth.store({ host: "gitlab.com", username: "", token: "t" })).ok, false);
  assert.equal((await auth.store({ host: "gitlab.com", username: "u", token: "a\nb" })).ok, false);
  assert.equal(calls.length, 0);
});

test("check reports stored credentials without prompting", async () => {
  const { auth, calls } = fixture();
  const result = await auth.check("gitlab.com");
  assert.equal(result.ok, true);
  assert.ok(calls[0].args.includes("credential.interactive=false"));
  assert.equal(calls[0].input, "protocol=https\nhost=gitlab.com\n\n");
});

test("github login opens a visible window with the GCM browser flow", () => {
  const { auth, windows } = fixture();
  const result = auth.openGitHubLogin();
  assert.equal(result.ok, true);
  assert.equal(windows.length, 1);
  assert.match(windows[0], /credential-manager github login --browser/);
});