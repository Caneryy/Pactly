import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";

import { buildPolicy, deployedPolicy, inlineScriptHashes, policyProblems, VERCEL_CONFIG_PATH } from "../csp";
import { ANCHOR_HOME_DOMAIN, RPC_URL, WALLET_INDEXER_URL } from "../src/wallet/endpoints";

const deployed = deployedPolicy(readFileSync(VERCEL_CONFIG_PATH, "utf8"));
const directive = (policy: string, name: string) =>
  policy.split("; ").find((part) => part.startsWith(`${name} `))?.split(" ").slice(1);

test("vercel.json allows neither inline scripts nor eval", () => {
  assert.deepEqual(directive(deployed, "script-src"), ["'self'"]);
  assert.ok(!deployed.includes("'unsafe-eval'"));
  assert.ok(!directive(deployed, "default-src")?.some((source) => source.startsWith("'unsafe")));
});

test("vercel.json matches the configured hosts", () => {
  assert.equal(deployed, buildPolicy());
  assert.deepEqual(directive(deployed, "connect-src"), ["'self'", RPC_URL, `https://${ANCHOR_HOME_DOMAIN}`, WALLET_INDEXER_URL]);
});

test("another anchor domain changes the expected policy", () => {
  const page = [{ name: "index.html", html: "<script type=module src=/a.js></script>" }];
  assert.deepEqual(policyProblems(deployed, page), []);
  const [problem] = policyProblems(deployed, page, { anchorHomeDomain: "anchor.example" });
  assert.match(problem ?? "", /https:\/\/anchor\.example/);
});

test("an inline script passes only with its hash in the policy", () => {
  const html = `<script>alert(1)</script><script type="application/ld+json">{}</script><script src="/a.js"></script>`;
  // printf 'alert(1)' | openssl dgst -sha256 -binary | base64
  const hash = "'sha256-bhHHL3z2vDgxUt0W3dWQOrprscmda2Y5pLsLg4GF+pI='";
  assert.deepEqual(inlineScriptHashes(html), [hash]);
  const page = [{ name: "index.html", html }];
  assert.match(policyProblems(deployed, page).join(), /inline script the policy does not allow/);
  assert.deepEqual(policyProblems(buildPolicy({ scriptHashes: [hash] }), page), []);
});

test("an inline event handler is reported", () => {
  const page = [{ name: "index.html", html: `<body onload="go()"></body>` }];
  assert.match(policyProblems(deployed, page).join(), /event handler/);
});
