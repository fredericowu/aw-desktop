#!/usr/bin/env node
// Packaged-updater smoke (card 4275bf3b). Launches the PACKAGED app once on a disposable profile and
// asserts what src/main/updater.ts wrote to diagnostics.log. Read-only: no secrets, no publish, no
// download. Dependency-free on purpose (the workflow runs it from a separate checkout of the harness).
//
//   node e2e/updater-smoke.mjs --app <exe|.app> --resources <dir holding app-update.yml>
//        --user-data <fresh dir> --out <artifact dir> --app-version <x.y.z> [--expect pass|typeerror]
//        [--timeout-s 150]
//
// Exit 0 = the expectation held. Exit 1 = it did not (including the app never logging anything: a
// startup/Keychain hang is a HARNESS failure, never a pass). Exit 2 = refused to launch, because the
// configured feed could offer a downloadable update (electron-updater autoDownload is on).
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const TYPEERROR_RE = /TypeError: Cannot set properties of undefined \(setting 'logger'\)/;
const DOWNLOAD_RE = /Downloading update|update-downloaded|download-progress|installs on restart/i;

/** Entries written by appendDiagnostic: "[iso] updater code=<code> acct=<tag>\n<body>", blank-line separated. */
export function parseEntries(text) {
  const out = [];
  for (const chunk of text.split(/\r?\n\r?\n/)) {
    const m = /^\[([^\]]+)\] (\S+) code=(\S+) acct=\S*\r?\n?([\s\S]*)$/.exec(chunk.trim());
    if (m) out.push({ ts: m[1], context: m[2], code: m[3], raw: m[4] });
  }
  return out;
}

/** Judge the updater entries. Returns { ok, reasons[], settled }. `settled` = a result or error was seen. */
export function evaluate(entries, expectMode) {
  const u = entries.filter((e) => e.context === "updater");
  const reasons = [];
  const idx = (code) => u.findIndex((e) => e.code === code);
  const errors = u.filter((e) => e.code === "error");
  const settled = idx("result") >= 0 || errors.length > 0;
  if (u.some((e) => e.code === "downloaded" || DOWNLOAD_RE.test(e.raw))) reasons.push("an update download started: refusing to continue");
  if (expectMode === "typeerror") {
    if (!errors.some((e) => TYPEERROR_RE.test(e.raw))) reasons.push("expected the logger TypeError in an updater error entry, none found");
    if (idx("result") >= 0) reasons.push("a result was recorded, so the pre-fix build did not fail as expected");
  } else {
    const check = idx("check");
    const result = idx("result");
    if (check < 0) reasons.push("no `updater code=check` entry");
    if (result < 0) reasons.push("no `updater code=result` entry");
    if (check >= 0 && result >= 0 && result < check) reasons.push("`result` precedes `check`");
    if (u.some((e) => TYPEERROR_RE.test(e.raw))) reasons.push("logger TypeError present");
    for (const e of errors) reasons.push(`updater error: ${e.raw.split("\n")[0].slice(0, 200)}`);
  }
  return { ok: reasons.length === 0, reasons, settled };
}

export function parseAppUpdateYml(text) {
  const get = (k) => new RegExp(`^${k}:\\s*(.+?)\\s*$`, "m").exec(text)?.[1]?.replace(/^["']|["']$/g, "");
  return { provider: get("provider"), owner: get("owner"), repo: get("repo") };
}

const core = (v) => (/^v?(\d+)\.(\d+)\.(\d+)/.exec(v) ?? []).slice(1, 4).map(Number);
/** True only when the feed core version is strictly older than the app's, so nothing can be offered.
 * Equal or newer (or unparseable) is unsafe: electron-updater would download it. */
export function feedIsOlder(feedTag, appVersion) {
  const f = core(feedTag);
  const a = core(appVersion);
  if (f.length !== 3 || a.length !== 3) return false;
  for (let i = 0; i < 3; i++) if (f[i] !== a[i]) return f[i] < a[i];
  return false;
}

async function latestTag(owner, repo) {
  // /releases/latest redirects to /releases/tag/<tag>; the redirect needs no API quota and no token.
  const res = await fetch(`https://github.com/${owner}/${repo}/releases/latest`, { redirect: "manual", signal: AbortSignal.timeout(30_000) });
  const loc = res.headers.get("location") ?? "";
  const m = /\/releases\/tag\/([^/?#]+)/.exec(loc);
  if (!m) throw new Error(`could not resolve releases/latest (HTTP ${res.status}, location=${loc || "none"})`);
  return decodeURIComponent(m[1]);
}

/** The version electron-updater actually compares is the one INSIDE the platform manifest, not the tag. */
async function manifestVersion(owner, repo, tag) {
  const name = process.platform === "darwin" ? "latest-mac.yml" : "latest.yml";
  const res = await fetch(`https://github.com/${owner}/${repo}/releases/download/${encodeURIComponent(tag)}/${name}`, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`${name} for ${tag}: HTTP ${res.status}`);
  const v = /^version:\s*["']?([^\s"']+)/m.exec(await res.text())?.[1];
  if (!v) throw new Error(`${name} for ${tag} has no version`);
  return v;
}

function arg(argv, name, dflt) {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : dflt;
}

function killTree(child) {
  if (!child.pid) return;
  if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  else {
    try { process.kill(child.pid, "SIGKILL"); } catch { /* already gone */ }
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const app = arg(argv, "app");
  const resources = arg(argv, "resources");
  const userData = arg(argv, "user-data");
  const out = arg(argv, "out", "updater-smoke-out");
  const appVersion = arg(argv, "app-version");
  const expectMode = arg(argv, "expect", "pass");
  const timeoutMs = Number(arg(argv, "timeout-s", "150")) * 1000;
  if (!app || !resources || !userData || !appVersion || !["pass", "typeerror"].includes(expectMode)) {
    console.error("usage: updater-smoke.mjs --app X --resources DIR --user-data DIR --app-version V [--out DIR] [--expect pass|typeerror] [--timeout-s N]");
    return 1;
  }
  mkdirSync(out, { recursive: true });
  const ymlPath = join(resources, "app-update.yml");
  if (!existsSync(ymlPath)) { console.error(`HARNESS FAILURE: ${ymlPath} missing`); return 1; }
  copyFileSync(ymlPath, join(out, "app-update.yml"));
  const cfg = parseAppUpdateYml(readFileSync(ymlPath, "utf8"));
  console.log(`feed config: ${JSON.stringify(cfg)}`);
  if (cfg.provider !== "github" || !cfg.owner || !cfg.repo) { console.error("HARNESS FAILURE: unexpected feed config"); return 1; }

  // Fail safe BEFORE launching: if the feed could offer this build an update, autoDownload would fetch it.
  let tag;
  try { tag = await latestTag(cfg.owner, cfg.repo); } catch (e) { console.error(`HARNESS FAILURE (cannot prove the feed is safe): ${e.message}`); return 1; }
  let feedVersion;
  try { feedVersion = await manifestVersion(cfg.owner, cfg.repo, tag); } catch (e) { console.error(`HARNESS FAILURE (cannot prove the feed is safe): ${e.message}`); return 1; }
  console.log(`releases/latest = ${tag}; manifest version = ${feedVersion}; app = ${appVersion}`);
  writeFileSync(join(out, "feed.txt"), `latest=${tag}\nmanifest=${feedVersion}\napp=${appVersion}\n`);
  if (!feedIsOlder(tag, appVersion) || !feedIsOlder(feedVersion, appVersion)) { console.error(`REFUSED: feed ${tag} (manifest ${feedVersion}) is not older than ${appVersion}; the app could download an update`); return 2; }

  mkdirSync(userData, { recursive: true });
  const logFile = join(userData, "diagnostics.log");
  if (existsSync(logFile)) { console.error(`HARNESS FAILURE: ${logFile} already exists; --user-data must be a fresh profile`); return 1; }
  // Exactly one instance: index.ts quits any second instance on the single-instance lock.
  const launch = process.platform === "darwin" ? ["open", ["-n", "-W", app, "--args", `--user-data-dir=${userData}`]] : [app, [`--user-data-dir=${userData}`]];
  // Read by src/main/updater.ts: the check still reaches the live feed, but autoDownload is switched off.
  const smokeEnv = { ...process.env, AW_UPDATER_NO_DOWNLOAD: "1" };
  let child = null;
  let verdict = { ok: false, reasons: ["timed out with no updater result or error: startup/Keychain hang is a harness failure"], settled: false };
  let entries = [];
  const started = Date.now();
  if (process.platform === "darwin") {
    // `open` detaches the app; run the Mach-O directly so we own the PID.
    child = spawn(join(app, "Contents", "MacOS", "AW Desktop"), [`--user-data-dir=${userData}`], { stdio: "ignore", env: smokeEnv });
  } else {
    child = spawn(launch[0], launch[1], { stdio: "ignore", env: smokeEnv });
  }
  let exited = null;
  child.on("exit", (code, sig) => { exited = `${code ?? sig}`; });
  try {
    while (Date.now() - started < timeoutMs) {
      await new Promise((r) => setTimeout(r, 1000));
      entries = existsSync(logFile) ? parseEntries(readFileSync(logFile, "utf8")) : [];
      const v = evaluate(entries, expectMode);
      if (v.settled) { verdict = v; break; }
      if (exited !== null) { verdict = { ok: false, reasons: [`app exited (${exited}) before the updater recorded anything`], settled: false }; break; }
    }
  } finally {
    killTree(child);
  }
  if (existsSync(logFile)) copyFileSync(logFile, join(out, "diagnostics.log"));
  else writeFileSync(join(out, "diagnostics.log"), "(no diagnostics.log was written)\n");
  writeFileSync(join(out, "verdict.json"), JSON.stringify({ expect: expectMode, appVersion, feedLatest: tag, ...verdict, entries: entries.filter((e) => e.context === "updater").map((e) => ({ code: e.code, raw: e.raw.split("\n")[0] })) }, null, 2));
  console.log(verdict.ok ? `PASS (expect=${expectMode})` : `FAIL (expect=${expectMode}): ${verdict.reasons.join("; ")}`);
  for (const e of entries.filter((x) => x.context === "updater")) console.log(`  updater code=${e.code}: ${e.raw.split("\n")[0].slice(0, 200)}`);
  return verdict.ok ? 0 : 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main().then((c) => process.exit(c), (e) => { console.error(e); process.exit(1); });
