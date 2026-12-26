/**
 * Issue #239: the page's Content-Security-Policy. `vercel.json` has to hold the
 * policy as text, so this module builds the expected text and `vite build`
 * fails when the two differ, or when the built page has an inline script whose
 * hash the policy does not list.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";

import { ANCHOR_HOME_DOMAIN, ANCHOR_INTERACTIVE_DOMAIN, RPC_URL, WALLET_INDEXER_URL } from "./src/wallet/endpoints";

export const VERCEL_CONFIG_PATH = fileURLToPath(new URL("../vercel.json", import.meta.url));

export interface PolicyInput {
  rpcUrl?: string;
  indexerUrl?: string;
  /** A bare domain, as in the backend's `ANCHOR_HOME_DOMAIN`. */
  anchorHomeDomain?: string;
  /** Issue #254: the SEP-24 interactive page's host, when it differs. */
  anchorInteractiveDomain?: string;
  /** `'sha256-…'` sources for inline scripts the build produces. */
  scriptHashes?: string[];
}

export function buildPolicy(input: PolicyInput = {}): string {
  const hosts = [
    input.rpcUrl ?? RPC_URL,
    `https://${input.anchorHomeDomain ?? ANCHOR_HOME_DOMAIN}`,
    `https://${input.anchorInteractiveDomain ?? ANCHOR_INTERACTIVE_DOMAIN}`,
    input.indexerUrl ?? WALLET_INDEXER_URL,
  ].map((url) => new URL(url).origin);
  return [
    "default-src 'self'",
    ["script-src 'self'", ...(input.scriptHashes ?? [])].join(" "),
    // React writes style attributes, which cannot be hashed.
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: https:",
    `connect-src 'self' ${[...new Set(hosts)].join(" ")}`,
    "frame-ancestors 'none'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join("; ");
}

/** The policy `vercel.json` sends with every page. */
export function deployedPolicy(vercelConfig: string): string {
  const config = JSON.parse(vercelConfig) as { headers?: { headers: { key: string; value: string }[] }[] };
  const policies = (config.headers ?? [])
    .flatMap((rule) => rule.headers)
    .filter((header) => header.key.toLowerCase() === "content-security-policy");
  if (policies.length !== 1) throw new Error(`vercel.json must set one Content-Security-Policy, found ${policies.length}`);
  return policies[0]!.value;
}

/** Script types the browser runs; anything else, such as JSON-LD, is data. */
const RUNNABLE_TYPE = /^(|module|importmap|speculationrules|(text|application)\/(java|ecma)script)$/i;

/** CSP hashes of the runnable inline scripts in `html`. */
export function inlineScriptHashes(html: string): string[] {
  const hashes: string[] = [];
  for (const [, attributes = "", body = ""] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    const type = attributes.match(/\btype\s*=\s*["']?([^"'\s>]*)/i)?.[1] ?? "";
    if (/(^|\s)src\s*=/i.test(attributes) || !RUNNABLE_TYPE.test(type)) continue;
    hashes.push(`'sha256-${createHash("sha256").update(body, "utf8").digest("base64")}'`);
  }
  return hashes;
}

/** Why `policy` would not suit the built pages; empty when it does. */
export function policyProblems(policy: string, pages: { name: string; html: string }[], input: PolicyInput = {}): string[] {
  const problems: string[] = [];
  const scriptHashes: string[] = [];
  const allowed = policy.split(";").find((directive) => directive.trim().startsWith("script-src "))?.trim().split(/\s+/) ?? [];
  for (const { name, html } of pages) {
    for (const hash of inlineScriptHashes(html)) {
      scriptHashes.push(hash);
      if (!allowed.includes(hash)) problems.push(`${name} has an inline script the policy does not allow: add ${hash} to script-src`);
    }
    if (/<[^>]+\son[a-z]+\s*=/i.test(html)) problems.push(`${name} has an inline event handler, which the policy blocks`);
  }
  const expected = buildPolicy({ ...input, scriptHashes: [...new Set(scriptHashes)] });
  if (policy !== expected) problems.push(`the policy in vercel.json should be:\n${expected}`);
  return problems;
}

/** Fails `vite build` when `vercel.json`'s policy does not fit the output. */
export function cspGuard(): Plugin {
  return {
    name: "pactly-csp-guard",
    apply: "build",
    enforce: "post",
    generateBundle: {
      order: "post",
      handler(_options, bundle) {
        const pages = Object.values(bundle).flatMap((file) =>
          file.type === "asset" && file.fileName.endsWith(".html")
            ? [{ name: file.fileName, html: typeof file.source === "string" ? file.source : new TextDecoder().decode(file.source) }]
            : [],
        );
        if (pages.length === 0) this.error("[csp] the build produced no HTML page to check");
        const anchorHomeDomain = process.env.ANCHOR_HOME_DOMAIN?.trim() || undefined;
        const anchorInteractiveDomain = process.env.ANCHOR_INTERACTIVE_DOMAIN?.trim() || undefined;
        const problems = policyProblems(deployedPolicy(readFileSync(VERCEL_CONFIG_PATH, "utf8")), pages, {
          anchorHomeDomain,
          anchorInteractiveDomain,
        });
        if (problems.length > 0) this.error(`[csp] ${problems.join("\n[csp] ")}`);
      },
    },
  };
}
