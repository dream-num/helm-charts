import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const FIRST_PARTY_REGISTRY_RE = /^univer-acr(?:-eastus)?-registry\.[^/]+\.aliyuncs\.com\//;
const SHA256_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

export interface ImageDigestEntry {
  image: string;
  digest: string;
  firstParty: boolean;
}

export function isFirstPartyImage(image: string): boolean {
  return FIRST_PARTY_REGISTRY_RE.test(image.trim());
}

export function sha256File(filePath: string): string {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

export function formatSha256Sums(filePaths: string[]): string {
  const entries = filePaths
    .map((p) => ({
      name: path.basename(p),
      digest: sha256File(p),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  return entries.map((e) => `${e.digest}  ${e.name}`).join("\n") + "\n";
}

export function parseComposeImagesOutput(stdout: string): string[] {
  const seen = new Set<string>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const image = rawLine.trim();
    if (!image) continue;
    seen.add(image);
  }
  return Array.from(seen).sort((a, b) => a.localeCompare(b));
}

export function inspectImageDigestWithRetry(
  image: string,
  inspectFn: (img: string) => string,
  options: { maxAttempts?: number; sleepMs?: (ms: number) => void } = {},
): ImageDigestEntry {
  const firstParty = isFirstPartyImage(image);
  const maxAttempts = options.maxAttempts ?? 3;
  const sleep =
    options.sleepMs ??
    ((ms: number) => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    });

  let lastError = "";
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const digest = inspectFn(image).trim().replace(/^"|"$/g, "");
      if (!SHA256_DIGEST_RE.test(digest)) {
        throw new Error(`Unexpected digest format for ${image}: ${JSON.stringify(digest)}`);
      }
      return { image, digest, firstParty };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      if (attempt < maxAttempts) {
        sleep(attempt * 2000);
      }
    }
  }

  if (firstParty) {
    throw new Error(
      `Failed to resolve immutable digest for first-party image ${image} after ${maxAttempts} attempts: ${lastError}`,
    );
  }

  console.error(
    `::warning::Unable to inspect third-party image ${image} after ${maxAttempts} attempts (marking rate-limited): ${lastError}`,
  );
  return { image, digest: "rate-limited", firstParty: false };
}

export function formatImageDigests(entries: ImageDigestEntry[]): string {
  const sorted = [...entries].sort((a, b) => {
    if (a.firstParty !== b.firstParty) return a.firstParty ? -1 : 1;
    return a.image.localeCompare(b.image);
  });
  return sorted.map((e) => `${e.image}  ${e.digest}`).join("\n") + "\n";
}

function defaultInspect(image: string): string {
  return execFileSync(
    "docker",
    ["buildx", "imagetools", "inspect", image, "--format", "{{.Manifest.Digest}}"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
}

function resolveComposeImages(composeDir: string): string[] {
  const args = [
    "compose",
    "--env-file",
    path.join(composeDir, ".env"),
    "--profile",
    "*",
    "-f",
    path.join(composeDir, "docker-compose.yaml"),
  ];
  const infraFile = path.join(composeDir, "docker-compose-infra.yaml");
  if (fs.existsSync(infraFile)) {
    args.push("-f", infraFile);
  }
  args.push("config", "--images");

  const stdout = execFileSync("docker", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return parseComposeImagesOutput(stdout);
}

function parseCli(argv: string[]): { outDir: string; composeDir: string; tars: string[] } {
  let outDir = "";
  let composeDir = "";
  const tars: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--out-dir" && argv[i + 1]) {
      outDir = argv[++i];
    } else if (arg === "--compose-dir" && argv[i + 1]) {
      composeDir = argv[++i];
    } else if (arg === "--tar" && argv[i + 1]) {
      tars.push(argv[++i]);
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }

  if (!outDir || !composeDir || tars.length === 0) {
    throw new Error("Usage: generate-attestation.ts --out-dir <dir> --compose-dir <dir> --tar <file> [--tar <file>...]");
  }
  return { outDir, composeDir, tars };
}

function main(): void {
  const { outDir, composeDir, tars } = parseCli(process.argv.slice(2));
  fs.mkdirSync(outDir, { recursive: true });

  const sha256Sums = formatSha256Sums(tars);
  fs.writeFileSync(path.join(outDir, "SHA256SUMS"), sha256Sums, "utf8");

  const images = resolveComposeImages(composeDir);
  if (images.length === 0) {
    throw new Error(`No images resolved from ${composeDir}`);
  }

  const entries = images.map((img) => inspectImageDigestWithRetry(img, defaultInspect));
  const firstPartyCount = entries.filter((e) => e.firstParty).length;
  if (firstPartyCount === 0) {
    throw new Error("Expected at least one first-party ACR image in docker-compose configuration");
  }

  const imageDigests = formatImageDigests(entries);
  fs.writeFileSync(path.join(outDir, "IMAGE_DIGESTS.txt"), imageDigests, "utf8");

  console.log(
    JSON.stringify({
      ok: true,
      tarCount: tars.length,
      imageCount: entries.length,
      firstPartyCount,
      rateLimitedCount: entries.filter((e) => e.digest === "rate-limited").length,
    }),
  );
}

if (process.argv[1] && pathToFileURL(fs.realpathSync(process.argv[1])).href === import.meta.url) {
  main();
}
