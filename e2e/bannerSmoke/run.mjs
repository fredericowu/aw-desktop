#!/usr/bin/env node
// Low-storage banner smoke (card 4285bf3b). Drives the PUBLISHED, packaged AW Desktop (macOS arm64) on a disposable
// GitHub-hosted runner with a seeded registry, a fully fake podman (fakeEngine.mjs) and a mock core (mockCore.mjs),
// and asserts what the shipped binary does when the open local workspace is below its storage floor:
//   1. the banner view does not intersect the workspace menu (geometry),
//   2. a real click on the menu opens it while the banner is displayed,
//   3. Dismiss removes the banner view.
// If the bundled UI cannot render its menu against the mock core, only geometry is recorded and the menu interaction is
// reported OPEN (verdict PARTIAL), never passed.
//
//   node e2e/bannerSmoke/run.mjs --app <AW Desktop.app> --cert <pem> --key <pem> --out <dir> [--expect-tag v0.1.23]
//
// Exit 0 = verdict PASS or PARTIAL (see verdict.json), 1 = a check failed, 2 = refused to start (isolation not proven).
import { _electron as electron } from "playwright-core";
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { classifyCalls, prepareFakeEngine } from "./fakeEngine.mjs";
import { startMockCore } from "./mockCore.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : d; };
const appPath = arg("app");
const cert = arg("cert");
const key = arg("key");
const out = arg("out", "banner-smoke-out");
const expectTag = arg("expect-tag", "");
if (!appPath || !cert || !key) { console.error("usage: run.mjs --app X --cert PEM --key PEM [--out DIR] [--expect-tag vX.Y.Z]"); process.exit(2); }
mkdirSync(out, { recursive: true });

const results = [];
const rec = (name, ok, detail = "") => { results.push({ name, ok, detail }); console.log(ok ? "PASS" : "FAIL", name, detail); };
const note = (s) => { console.log("NOTE", s); appendFileSync(join(out, "notes.txt"), s + "\n"); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (what, fn, ms = 60_000, step = 500) => {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`timed out: ${what}`); await sleep(step); }
};
const freePort = () => new Promise((res, rej) => { const s = createServer(); s.once("error", rej); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });
const rectsIntersect = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

// ---- isolation: refuse unless this is provably a disposable environment ----
const hosted = process.env.GITHUB_ACTIONS === "true" && process.env.RUNNER_ENVIRONMENT === "github-hosted";
if (!(hosted || process.env.AW_BANNER_SMOKE_ISOLATED === "1")) { console.error("REFUSED: not a GitHub-hosted runner and AW_BANNER_SMOKE_ISOLATED=1 is not set"); process.exit(2); }
if (process.platform !== "darwin" || process.arch !== "arm64") { console.error(`REFUSED: needs macOS arm64, got ${process.platform}/${process.arch}`); process.exit(2); }
const running = spawnSync("pgrep", ["-f", "MacOS/AW Desktop"], { encoding: "utf8" }).stdout.trim();
if (running) { console.error(`REFUSED: an AW Desktop process already runs (pids ${running.split("\n").join(",")})`); process.exit(2); }

const work = mkdtempSync(join(process.env.RUNNER_TEMP || tmpdir(), "banner-smoke-"));
const home = join(work, "home");
const userData = join(work, "userdata");
const engineDir = join(work, "engine");
const fakeWork = join(work, "fake");
for (const d of [home, userData]) mkdirSync(d, { recursive: true });
const wsId = "e2ebanner";
const [uiPort, apiPort, backendPort] = [await freePort(), await freePort(), await freePort()];
const registryFile = join(userData, "local-workspaces.json");
writeFileSync(join(out, "isolation.txt"), [
  `runner=${process.env.RUNNER_ENVIRONMENT ?? "local-explicit"} os=${process.platform}/${process.arch} no AW Desktop process before launch`,
  `work=${work}`, `HOME=${home}`, `userData=${userData}`, `engineDir=${engineDir} (fake only, no real podman in it)`,
  `ports ui=${uiPort} api=${apiPort} backend=${backendPort}`, "",
].join("\n"));

// ---- identify the packaged revision ----
const res = join(appPath, "Contents", "Resources");
const buildInfo = JSON.parse(readFileSync(join(res, "build-info.json"), "utf8"));
const plist = spawnSync("/usr/bin/defaults", ["read", join(appPath, "Contents", "Info"), "CFBundleShortVersionString"], { encoding: "utf8" }).stdout.trim();
writeFileSync(join(out, "revision.json"), JSON.stringify({ appVersion: plist, ...buildInfo }, null, 2));
console.log(`packaged revision: ${JSON.stringify({ appVersion: plist, ...buildInfo })}`);
if (expectTag) rec(`packaged app is ${expectTag}`, buildInfo.tag === expectTag && plist === expectTag.replace(/^v/, ""), `tag=${buildInfo.tag} version=${plist}`);
if (existsSync(join(res, "engine"))) note("the packaged engine dir is present but unused: AW_DESKTOP_ENGINE_DIR points at the fake");

// ---- fixtures: fake engine, seeded registry, seeded (non-empty) workspace dir ----
const { calls } = prepareFakeEngine({ engineDir, workDir: fakeWork, registryFile, machine: `aw-${wsId}` });
writeFileSync(registryFile, JSON.stringify({
  version: 1,
  workspaces: [{ id: wsId, name: "Banner smoke", sub: "1", uiPort, apiPort, createdAt: new Date().toISOString(), cloud: "none" }],
}, null, 2));
// A non-empty workspace dir stops seedWorkspaceDir from running create/cp, so the fake never has to mutate anything.
mkdirSync(join(home, "aw-workspaces", wsId, "workspace"), { recursive: true });
writeFileSync(join(home, "aw-workspaces", wsId, "workspace", ".seeded"), "e2e\n");

// ---- mock backend (https, nip.io apex) ----
const backendLog = join(work, "backend.jsonl");
writeFileSync(backendLog, "");
const backend = spawn(process.execPath, [join(here, "..", "mock-backend.mjs"), String(backendPort), cert, key, backendLog], { stdio: "inherit" });
await until("mock backend", async () => { try { return (await fetch(`https://127.0.0.1:${backendPort}/api/identity/me`).then((r) => r.ok).catch(() => false)); } catch { return false; } }, 15_000).catch(() => undefined);

let app = null;
let core = null;
let verdict = "FAIL";
let menuRendered = false;
let nativeWorked = null;
const evidence = {};
try {
  app = await electron.launch({
    executablePath: join(appPath, "Contents/MacOS/AW Desktop"),
    args: [`--user-data-dir=${userData}`, "--ignore-certificate-errors"],
    env: { ...process.env, HOME: home, AW_DESKTOP_APEX: `127.0.0.1.nip.io:${backendPort}`, AW_DESKTOP_ENGINE_DIR: engineDir, NODE_TLS_REJECT_UNAUTHORIZED: "0" },
  });
  // The runner session has no Keychain prompt answer; stub safeStorage for the harness only (same as e2e/run.mjs).
  await app.evaluate(({ safeStorage }) => { safeStorage.encryptString = (s) => Buffer.from(s); safeStorage.decryptString = (b) => b.toString(); safeStorage.isEncryptionAvailable = () => true; });
  const auth = await until("auth window", () => app.windows().find((w) => !w.url().startsWith(`http://127.0.0.1:${uiPort}`) && !w.url().startsWith("data:")), 30_000);
  await auth.waitForLoadState("domcontentloaded");
  await auth.waitForSelector('input[type="email"], input[type="password"]', { timeout: 20_000 });
  await auth.fill('input[type="email"]', "e2e@example.invalid");
  await auth.fill('input[type="password"]', "correct-horse");
  await auth.keyboard.press("Enter");
  await auth.waitForSelector('[data-testid="local-block"]', { timeout: 30_000 });
  rec("signed in; picker shows the seeded local workspace", true);
  await auth.screenshot({ path: join(out, "01-picker.png") });

  // Open it through the app's own bridge (the picker's Open/Start button calls exactly this).
  const opening = auth.evaluate((id) => window.aw.pickWorkspace(id), wsId);
  // The core must not hold apiPort before the registry's port check: bring it up once the engine reports the container.
  await until("start path reached the core container", () => existsSync(calls) && readFileSync(calls, "utf8").includes("PortBindings"), 90_000);
  const regPort = JSON.parse(readFileSync(registryFile, "utf8")).workspaces[0].apiPort;
  core = await startMockCore(regPort);
  note(`mock core listening on ${regPort} (registry apiPort ${apiPort})`);
  const picked = await opening;
  rec("pickWorkspace accepted", picked?.ok === true, JSON.stringify(picked));

  const shellInfo = () => app.evaluate(({ BrowserWindow }, port) => {
    const w = BrowserWindow.getAllWindows().find((x) => x.webContents.getURL().startsWith(`http://127.0.0.1:${port}/`));
    if (!w) return null;
    return {
      id: w.id, url: w.webContents.getURL(), content: w.getContentBounds(), window: w.getBounds(),
      children: w.contentView.children.map((c) => ({ bounds: c.getBounds(), url: (c.webContents?.getURL() ?? "").slice(0, 60) })),
    };
  }, uiPort);
  const shell = await until("shell window on the local UI port", shellInfo, 120_000);
  const shellPage = await until("shell page", () => app.windows().find((w) => w.url().startsWith(`http://127.0.0.1:${uiPort}/`)), 30_000);

  // Banner raised by the shipped lowSpace path (fake df: 2.7 GiB free < 10 GiB floor).
  const withBanner = await until("banner view attached", async () => { const s = await shellInfo(); return s && s.children.length > 0 ? s : null; }, 60_000);
  evidence.windowGeometry = withBanner;
  const banner = withBanner.children[0].bounds;
  const bannerPage = await until("banner page", () => app.windows().find((w) => w.url().startsWith("data:text/html")), 15_000);
  const bannerText = (await bannerPage.innerText("body")).replace(/\s+/g, " ").trim();
  rec("low-storage banner is displayed", /storage|space/i.test(bannerText), JSON.stringify(bannerText.slice(0, 160)));
  const cw = withBanner.content.width;
  const ch = withBanner.content.height;
  rec("banner is the bottom card, not a top strip", banner.y > ch / 2 && banner.y + banner.height <= ch && banner.height <= 64 && banner.width <= 640, `banner=${JSON.stringify(banner)} content=${cw}x${ch}`);

  // The workspace menu: the bundled UI's "❯ aw" button.
  const menuBtn = shellPage.locator('button[aria-label="Workspace menu"]');
  menuRendered = await menuBtn.first().waitFor({ state: "visible", timeout: 60_000 }).then(() => true, () => false);
  await sleep(800);
  await shellPage.screenshot({ path: join(out, "02-shell-with-banner.png") }).catch(() => undefined);
  await bannerPage.screenshot({ path: join(out, "02b-banner-view.png") }).catch(() => undefined);
  spawnSync("screencapture", ["-x", join(out, "02c-screen-with-banner.png")]);
  writeFileSync(join(out, "shell-dom.html"), await shellPage.content().catch(() => ""));

  if (!menuRendered) {
    const top = await shellPage.evaluate(() => ({ title: document.title, text: document.body.innerText.slice(0, 400), buttons: [...document.querySelectorAll("button")].slice(0, 20).map((b) => ({ label: b.getAttribute("aria-label"), text: b.innerText.slice(0, 30), r: b.getBoundingClientRect().toJSON() })) })).catch(() => ({}));
    evidence.shellWithoutMenu = top;
    note(`workspace menu did not render against the mock core; geometry only. shell state: ${JSON.stringify(top).slice(0, 600)}`);
    // Geometry fallback: the banner is a bottom card whose rect is disjoint from the whole top band the menu lives in.
    const topBand = { x: 0, y: 0, width: cw, height: Math.max(0, banner.y) };
    rec("banner stays below the top band that holds the AW menu (geometry only; menu not rendered)", banner.y > 0 && !rectsIntersect(banner, { x: 0, y: 0, width: cw, height: 56 }), `banner=${JSON.stringify(banner)} topBand56=0,0,${cw}x56 topBand=${JSON.stringify(topBand)}`);
  } else {
    const box = await menuBtn.first().boundingBox();
    evidence.menuRect = box;
    rec("banner does not intersect the AW menu", !rectsIntersect(banner, box), `banner=${JSON.stringify(banner)} menu=${JSON.stringify(box)}`);
    // Real OS-level click on the menu while the banner is displayed.
    await app.evaluate(({ BrowserWindow, app: a }) => { const w = BrowserWindow.getAllWindows().find((x) => x.webContents.getURL().startsWith("http://127.0.0.1:")); w?.show(); w?.focus(); a.focus({ steal: true }); });
    await sleep(800);
    const fresh = await shellInfo();
    const sx = Math.round(fresh.content.x + box.x + box.width / 2);
    const sy = Math.round(fresh.content.y + box.y + box.height / 2);
    // Record what the page itself receives, so "the OS click never arrived" and "it arrived but did not open the menu" are told apart.
    await shellPage.evaluate(() => {
      window.__evts = [];
      for (const t of ["mousemove", "mousedown", "mouseup", "click"]) {
        document.addEventListener(t, (e) => window.__evts.push({ t, trusted: e.isTrusted, x: e.clientX, y: e.clientY, onMenu: !!e.target?.closest?.('button[aria-label="Workspace menu"]') }), true);
      }
    });
    const nat = spawnSync("swift", [join(here, "nativeClick.swift"), String(sx), String(sy)], { encoding: "utf8", timeout: 120_000 });
    note(`native click at screen (${sx},${sy}): exit=${nat.status} ${nat.stderr?.slice(0, 200) ?? ""}`);
    const samples = [];
    for (let i = 0; i < 6; i++) { await sleep(250); samples.push(await menuBtn.first().getAttribute("aria-expanded")); }
    const evts = await shellPage.evaluate(() => window.__evts);
    evidence.nativeClick = { screen: [sx, sy], exit: nat.status, expandedSamples: samples, pageEvents: evts.filter((e) => e.t !== "mousemove" || e.onMenu).slice(0, 20) };
    note(`page saw after the native click: ${JSON.stringify(evidence.nativeClick)}`);
    spawnSync("screencapture", ["-x", join(out, "03-screen-after-native-click.png")]);
    // Delivered = the page got a TRUSTED mousedown+click on the menu button, i.e. the window server routed the click past the banner.
    const delivered = evts.some((e) => e.t === "mousedown" && e.trusted && e.onMenu) && evts.some((e) => e.t === "click" && e.trusted && e.onMenu);
    let expanded = await menuBtn.first().getAttribute("aria-expanded");
    nativeWorked = nat.status === 0 && delivered;
    if (delivered) {
      rec("OS-level click reaches the AW menu while the banner is displayed", true, `trusted mousedown+click on the menu button at (${sx},${sy})`);
      rec("OS-level click leaves the AW menu open", samples.includes("true") || expanded === "true", `aria-expanded samples=${JSON.stringify(samples)}`);
    } else {
      note(`native click NOT delivered to the page (exit ${nat.status}); falling back to a CDP click, which proves the menu works but NOT window-server hit-testing`);
      await menuBtn.first().click();
      await sleep(500);
      expanded = await menuBtn.first().getAttribute("aria-expanded");
      rec("CDP click opens the AW menu while the banner is displayed (OS-level click not delivered)", expanded === "true", `aria-expanded=${expanded}`);
    }
    await shellPage.screenshot({ path: join(out, "03-shell-menu-open.png") }).catch(() => undefined);
    if ((await menuBtn.first().getAttribute("aria-expanded")) === "true") await menuBtn.first().click().catch(() => undefined); // close it again so the Dismiss step starts clean
    const still = await shellInfo();
    rec("banner still displayed after the menu click", still.children.length === withBanner.children.length, `children=${still.children.length}`);
  }

  // Dismiss: the banner's own button.
  const dismissBox = await bannerPage.locator("#x").boundingBox().catch(() => null);
  rec("banner has a Dismiss button", !!dismissBox, JSON.stringify(dismissBox));
  if (dismissBox) {
    await bannerPage.locator("#x").click();
    const gone = await until("banner removed", async () => ((await shellInfo()).children.length === 0), 15_000).then(() => true, () => false);
    rec("Dismiss removes the banner view", gone, `children after=${(await shellInfo())?.children.length}`);
    spawnSync("screencapture", ["-x", join(out, "04-screen-after-dismiss.png")]);
  }

  // The fake engine only ever saw read-only probes (plus the launch-cleanup stop, which is inert against a static fake).
  const lines = readFileSync(calls, "utf8").split("\n").filter(Boolean);
  const { bad, inert } = classifyCalls(lines);
  rec("fake engine saw no mutating podman call", bad.length === 0, `${lines.length} calls, ${inert.length} inert stop calls, bad=${JSON.stringify(bad)}`);

  const failed = results.filter((r) => !r.ok);
  verdict = failed.length > 0 ? "FAIL" : menuRendered && nativeWorked ? "PASS" : menuRendered ? "PARTIAL: menu opens (CDP click), OS-level click unverified" : "PARTIAL: geometry only, menu interaction OPEN";
} catch (e) {
  rec("harness ran to completion", false, String(e?.stack ?? e).slice(0, 600));
  verdict = "FAIL";
} finally {
  try { app?.process().kill("SIGKILL"); } catch { /* gone */ }
  try { await core?.close(); } catch { /* gone */ }
  backend.kill("SIGKILL");
  try { writeFileSync(join(out, "calls.log"), readFileSync(calls, "utf8")); } catch { /* none */ }
  try { writeFileSync(join(out, "registry-after.json"), readFileSync(registryFile, "utf8")); } catch { /* none */ }
  try { writeFileSync(join(out, "diagnostics.log"), readFileSync(join(userData, "diagnostics.log"), "utf8")); } catch { writeFileSync(join(out, "diagnostics.log"), "(none)\n"); }
  if (core) writeFileSync(join(out, "core-requests.log"), core.log.join("\n") + "\n");
  writeFileSync(join(out, "verdict.json"), JSON.stringify({ verdict, menuRendered, nativeClickWorked: nativeWorked, results, evidence }, null, 2));
  console.log(`VERDICT: ${verdict}`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Banner smoke: ${verdict}\n\n${results.map((r) => `- ${r.ok ? "PASS" : "FAIL"} ${r.name} ${r.detail ? "(" + r.detail.slice(0, 200) + ")" : ""}`).join("\n")}\n`);
}
process.exit(verdict.startsWith("FAIL") ? 1 : 0);
