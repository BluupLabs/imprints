// scripts/update-amiibo.mjs
//
// Syncs the amiibo base data and images with the upstream AmiiboAPI
// (https://amiiboapi.org):
//   - resources/base/amiibo/tagBase.json    <- GET /api/amiibo/
//   - resources/base/amiibo/usageBase.json  <- GET /api/amiibo/?showusage
//   - resources/images/icon_<head>-<tail>.png        (missing PNGs only)
//   - resources/images/webp/icon_<head>-<tail>.webp  (missing WebPs only)
//
// Existing entries keep their position, new amiibo are appended, and amiibo
// that no longer exist upstream are removed. Every change is logged.
//
// Usage:
//   node scripts/update-amiibo.mjs            # update files in place
//   node scripts/update-amiibo.mjs --dry-run  # report changes, write nothing
//   node scripts/update-amiibo.mjs --force    # write even if a safety check fails
//
// Env:
//   AMIIBO_API_URL  override the API base URL (default https://amiiboapi.org)

import fs from "node:fs/promises";
import path from "node:path";

const API_BASE = (process.env.AMIIBO_API_URL ?? "https://amiiboapi.org").replace(/\/+$/, "");
const TAGS_URL = `${API_BASE}/api/amiibo/`;
const USAGE_URL = `${API_BASE}/api/amiibo/?showusage`;

const ROOT = process.cwd();
const AMIIBO_DIR = path.join(ROOT, "resources", "base", "amiibo");
const TAG_BASE_PATH = path.join(AMIIBO_DIR, "tagBase.json");
const USAGE_BASE_PATH = path.join(AMIIBO_DIR, "usageBase.json");
const IMAGES_DIR = path.join(ROOT, "resources", "images");
const WEBP_DIR = path.join(IMAGES_DIR, "webp");

const args = new Set(process.argv.slice(2));
const DRY_RUN = args.has("--dry-run");
const FORCE = args.has("--force");

// Refuse to write if upstream suddenly has far fewer amiibo than we do;
// that is far more likely a broken API response than mass deletions.
const MIN_UPSTREAM_RATIO = 0.9;

const IMAGE_CONCURRENCY = 6;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const HEX8 = /^[0-9a-f]{8}$/i;

// Identify image bytes so we never save an HTML error page as an image.
// Upstream occasionally serves other formats under a .png name.
function sniffImageFormat(buf) {
  if (buf.subarray(0, 8).equals(PNG_SIGNATURE)) return "png";
  if (buf.toString("latin1", 0, 4) === "RIFF" && buf.toString("latin1", 8, 12) === "WEBP") return "webp";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpeg";
  return null;
}

const idOf = (e) => `${e.head}-${e.tail}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchWithRetry(url, attempts = 3) {
  let lastErr;
  for (let i = 1; i <= attempts; i++) {
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": "imprints-data-sync" },
        signal: AbortSignal.timeout(60_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
      return res;
    } catch (err) {
      lastErr = err;
      if (i < attempts) await sleep(1000 * 2 ** (i - 1));
    }
  }
  throw new Error(`GET ${url} failed after ${attempts} attempts: ${lastErr.message}`);
}

async function fetchUpstream(url) {
  const body = await (await fetchWithRetry(url)).json();
  const list = body?.amiibo;
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error(`Unexpected response from ${url}: no "amiibo" array`);
  }

  const seen = new Set();
  for (const e of list) {
    const where = `${url}: ${JSON.stringify(e).slice(0, 200)}`;
    if (!HEX8.test(e?.head ?? "") || !HEX8.test(e?.tail ?? "")) {
      throw new Error(`Invalid head/tail in upstream entry ${where}`);
    }
    if (typeof e.name !== "string" || !e.name) throw new Error(`Missing name in ${where}`);
    if (typeof e.image !== "string" || !e.image) throw new Error(`Missing image in ${where}`);
    if (e.imgwebp != null && typeof e.imgwebp !== "string") throw new Error(`Invalid imgwebp in ${where}`);
    if (seen.has(idOf(e))) throw new Error(`Duplicate upstream amiibo ${idOf(e)} in ${url}`);
    seen.add(idOf(e));
  }
  return list;
}

async function readBase(filePath) {
  const parsed = JSON.parse(await fs.readFile(filePath, "utf8"));
  if (!Array.isArray(parsed?.amiibo)) {
    throw new Error(`${filePath} must be an object with an "amiibo" array`);
  }
  return parsed.amiibo;
}

// Matches the existing files: tab-indented, no trailing newline.
const serialize = (list) => JSON.stringify({ amiibo: list }, null, "\t");

function changedFields(a, b) {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]));
}

function merge(existing, upstream) {
  const upstreamById = new Map(upstream.map((e) => [idOf(e), e]));
  const existingIds = new Set(existing.map(idOf));

  const merged = [];
  const updated = [];
  const removed = [];
  for (const old of existing) {
    const next = upstreamById.get(idOf(old));
    if (!next) {
      removed.push(old);
      continue;
    }
    const fields = changedFields(old, next);
    if (fields.length) updated.push({ old, next, fields });
    merged.push(next);
  }

  const added = upstream.filter((e) => !existingIds.has(idOf(e)));
  merged.push(...added);
  return { merged, added, removed, updated };
}

// Where each image is stored locally. Must agree with build-data.mjs, which
// serves entry.image as images/<basename> and entry.imgwebp as
// images/webp/<basename>.
function imageJobs(entries) {
  const jobs = new Map();
  for (const e of entries) {
    for (const [url, dir] of [[e.image, IMAGES_DIR], [e.imgwebp, WEBP_DIR]]) {
      if (!url) continue;
      jobs.set(path.join(dir, path.posix.basename(new URL(url).pathname)), url);
    }
  }
  return [...jobs].map(([dest, url]) => ({ dest, url }));
}

async function exists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function writeFileAtomic(filePath, data) {
  const tmp = `${filePath}.tmp`;
  await fs.writeFile(tmp, data);
  await fs.rename(tmp, filePath);
}

async function syncImages(entries) {
  const missing = [];
  for (const job of imageJobs(entries)) {
    if (!(await exists(job.dest))) missing.push(job);
  }

  if (DRY_RUN) return { missing, downloaded: [], failed: [], mislabeled: [] };
  await fs.mkdir(WEBP_DIR, { recursive: true });

  const downloaded = [];
  const failed = [];
  const mislabeled = [];
  let next = 0;
  const worker = async () => {
    while (next < missing.length) {
      const { dest, url } = missing[next++];
      const file = path.relative(IMAGES_DIR, dest);
      try {
        const buf = Buffer.from(await (await fetchWithRetry(url)).arrayBuffer());
        const format = sniffImageFormat(buf);
        if (!format) throw new Error("response is not an image");
        const ext = path.extname(dest).slice(1).toLowerCase().replace("jpg", "jpeg");
        if (format !== ext) mislabeled.push({ file, format });
        await writeFileAtomic(dest, buf);
        downloaded.push(dest);
      } catch (err) {
        failed.push({ file, url, error: err.message });
      }
    }
  };
  await Promise.all(Array.from({ length: IMAGE_CONCURRENCY }, worker));
  return { missing, downloaded, failed, mislabeled };
}

const IMAGE_FIELDS = new Set(["image", "imgwebp"]);

function describe(label, result, { details }) {
  const { added, removed, updated } = result;
  const imageOnly = updated.filter((u) => u.fields.every((f) => IMAGE_FIELDS.has(f)));
  const lines = [
    `${label}: +${added.length} added, -${removed.length} removed, ${updated.length} updated` +
      (imageOnly.length ? ` (${imageOnly.length} image URLs only)` : ""),
  ];
  if (!details) return lines;
  for (const e of added) lines.push(`  + ${idOf(e)}  ${e.name} [${e.amiiboSeries}, ${e.type}]`);
  for (const e of removed) lines.push(`  - ${idOf(e)}  ${e.name} [${e.amiiboSeries}, ${e.type}]`);
  for (const { old, next, fields } of updated) {
    for (const f of fields) {
      if (IMAGE_FIELDS.has(f)) continue;
      lines.push(`  ~ ${idOf(next)}  ${f}: ${JSON.stringify(old[f])} -> ${JSON.stringify(next[f])}`);
    }
  }
  return lines;
}

function countByType(paths) {
  const webp = paths.filter((p) => path.dirname(p) === WEBP_DIR).length;
  return `${paths.length - webp} PNG + ${webp} WebP`;
}

function checkSafety(existing, upstream, label) {
  if (upstream.length >= existing.length * MIN_UPSTREAM_RATIO) return null;
  return `${label}: upstream has ${upstream.length} amiibo but we have ${existing.length}`;
}

async function main() {
  console.log(`Fetching amiibo from ${API_BASE}${DRY_RUN ? " (dry run)" : ""}...`);
  const [upstreamTags, upstreamUsage] = await Promise.all([
    fetchUpstream(TAGS_URL),
    fetchUpstream(USAGE_URL),
  ]);

  const tagIds = new Set(upstreamTags.map(idOf));
  if (upstreamUsage.length !== tagIds.size || !upstreamUsage.every((e) => tagIds.has(idOf(e)))) {
    throw new Error("Upstream /api/amiibo/ and /api/amiibo/?showusage disagree on the amiibo list; try again later.");
  }

  const [existingTags, existingUsage] = await Promise.all([
    readBase(TAG_BASE_PATH),
    readBase(USAGE_BASE_PATH),
  ]);

  const problems = [
    checkSafety(existingTags, upstreamTags, "tagBase.json"),
    checkSafety(existingUsage, upstreamUsage, "usageBase.json"),
  ].filter(Boolean);

  const tags = merge(existingTags, upstreamTags);
  const usage = merge(existingUsage, upstreamUsage);

  // Images go first so the JSON never references an image we couldn't fetch.
  const images = await syncImages(tags.merged);
  if (images.failed.length) {
    problems.push(
      `${images.failed.length} image(s) failed to download:\n` +
        images.failed.map((f) => `    ${f.file} (${f.url}): ${f.error}`).join("\n")
    );
  }

  const report = [
    `Upstream: ${upstreamTags.length} amiibo`,
    ...describe("tagBase.json", tags, { details: true }),
    ...describe("usageBase.json", usage, { details: false }),
    DRY_RUN
      ? `Images: ${countByType(images.missing.map((j) => j.dest))} missing (would download)`
      : `Images: ${countByType(images.downloaded)} downloaded, ${images.failed.length} failed`,
    ...images.mislabeled.map(
      ({ file, format }) =>
        `  ! ${file} is actually ${format.toUpperCase()} data (saved as-is; consider converting it)`
    ),
  ];
  console.log(report.join("\n"));

  if (problems.length) {
    const msg = `Safety check failed:\n  ${problems.join("\n  ")}`;
    if (!FORCE) throw new Error(`${msg}\nNo JSON files were written. Re-run with --force to write anyway.`);
    console.warn(`${msg}\n--force given, writing anyway.`);
  }

  const writes = [
    [TAG_BASE_PATH, serialize(tags.merged), await fs.readFile(TAG_BASE_PATH, "utf8")],
    [USAGE_BASE_PATH, serialize(usage.merged), await fs.readFile(USAGE_BASE_PATH, "utf8")],
  ].filter(([, next, current]) => next !== current);

  if (!DRY_RUN) {
    for (const [file, data] of writes) await writeFileAtomic(file, data);
  }

  const verb = DRY_RUN ? "Would write" : "Wrote";
  console.log(
    writes.length
      ? `${verb}: ${writes.map(([f]) => path.relative(ROOT, f)).join(", ")}`
      : "Amiibo data already up to date."
  );

  if (process.env.GITHUB_STEP_SUMMARY) {
    await fs.appendFile(
      process.env.GITHUB_STEP_SUMMARY,
      `## Amiibo sync\n\n\`\`\`\n${report.join("\n")}\n\`\`\`\n`
    );
  }
}

main().catch((err) => {
  console.error(err.message ?? err);
  process.exit(1);
});
