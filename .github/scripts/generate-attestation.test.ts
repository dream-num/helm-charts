import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  formatImageDigests,
  formatSha256Sums,
  inspectImageDigestWithRetry,
  isFirstPartyImage,
  parseComposeImagesOutput,
} from "./generate-attestation.ts";

describe("generate-attestation", () => {
  it("identifies first-party ACR images vs third-party images", () => {
    assert.equal(isFirstPartyImage("univer-acr-registry.cn-shenzhen.cr.aliyuncs.com/release/universer:1.7.0"), true);
    assert.equal(isFirstPartyImage("univer-acr-eastus-registry.us-east-1.cr.aliyuncs.com/release/universer-sql:0.0.27"), true);
    assert.equal(isFirstPartyImage("postgres:15"), false);
    assert.equal(isFirstPartyImage("nginx:alpine-slim"), false);
  });

  it("formats sorted SHA256SUMS with standard two-space separator", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "attest-test-"));
    try {
      const f1 = path.join(dir, "b.tar.gz");
      const f2 = path.join(dir, "a.tar.gz");
      fs.writeFileSync(f1, "hello");
      fs.writeFileSync(f2, "world");
      const out = formatSha256Sums([f1, f2]);
      const lines = out.trim().split("\n");
      assert.equal(lines.length, 2);
      assert.match(lines[0], /^[0-9a-f]{64}  a\.tar\.gz$/);
      assert.match(lines[1], /^[0-9a-f]{64}  b\.tar\.gz$/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("deduplicates and sorts compose --images output", () => {
    const out = parseComposeImagesOutput("nginx:alpine\npostgres:15\nnginx:alpine\n\n");
    assert.deepEqual(out, ["nginx:alpine", "postgres:15"]);
  });

  it("fails fast on first-party image errors and gracefully marks third-party 429 as rate-limited", () => {
    const validDigest = "sha256:" + "a".repeat(64);
    const ok = inspectImageDigestWithRetry(
      "univer-acr-registry.cn-shenzhen.cr.aliyuncs.com/release/universer:1.7.0",
      () => validDigest,
      { maxAttempts: 2, sleepMs: () => {} },
    );
    assert.equal(ok.digest, validDigest);
    assert.equal(ok.firstParty, true);

    assert.throws(
      () =>
        inspectImageDigestWithRetry(
          "univer-acr-registry.cn-shenzhen.cr.aliyuncs.com/release/universer:1.7.0",
          () => {
            throw new Error("manifest unknown");
          },
          { maxAttempts: 2, sleepMs: () => {} },
        ),
      /first-party image/,
    );

    const thirdParty = inspectImageDigestWithRetry(
      "postgres:15",
      () => {
        throw new Error("toomanyrequests: 429");
      },
      { maxAttempts: 2, sleepMs: () => {} },
    );
    assert.equal(thirdParty.digest, "rate-limited");
    assert.equal(thirdParty.firstParty, false);

    const formatted = formatImageDigests([thirdParty, ok]);
    const lines = formatted.trim().split("\n");
    assert.ok(lines[0].startsWith("univer-acr-registry."));
    assert.ok(lines[1].startsWith("postgres:15  rate-limited"));
  });
});
