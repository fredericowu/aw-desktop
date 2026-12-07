// Captures the README screenshots from the REAL packaged AW Desktop.app against mock-backend.mjs.
// Usage: NODE_TLS_REJECT_UNAUTHORIZED=0 node readme-shots.mjs <AW Desktop.app> <workdir> <port>
// Run ONLY on a Mac, with HOME pointed at a scratch dir (no ~/.awd, no local-workspaces.json) and a fresh
// --user-data-dir: a second instance on the owner's profile stops the owner's engine VM. Never clicks Create.
import { _electron as electron } from "playwright-core";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const [appPath, work, port] = process.argv.slice(2);
const shots = join(work, "shots"); mkdirSync(shots, { recursive: true });
const app = await electron.launch({
  executablePath: join(appPath, "Contents/MacOS/AW Desktop"),
  args: [`--user-data-dir=${join(work, "userdata")}`, "--ignore-certificate-errors"],
  env: { ...process.env, AW_DESKTOP_APEX: `127.0.0.1.nip.io:${port}`, NODE_TLS_REJECT_UNAUTHORIZED: "0" },
});
// Same harness-only stubs as run.mjs: a headless Mac cannot answer the Keychain prompt, and the apex carries a port.
await app.evaluate(({ session, safeStorage }) => {
  const c = session.defaultSession.cookies; c.set = async () => {}; c.remove = async () => {};
  safeStorage.encryptString = (s) => Buffer.from(s); safeStorage.decryptString = (b) => b.toString(); safeStorage.isEncryptionAvailable = () => true;
});
const authPage = async () => { for (let i = 0; i < 50; i++) { const w = app.windows().find((x) => !x.url().includes(".workspace.")); if (w) return w; await new Promise((r) => setTimeout(r, 200)); } throw new Error("no auth window"); };
const snap = async (page, name) => { await page.screenshot({ path: join(shots, name + ".png") }); console.log("SHOT", name); };
const menu = (label) => app.evaluate(({ Menu }, l) => { const ws = Menu.getApplicationMenu().items.find((i) => i.label === "Workspace"); ws.submenu.items.find((i) => i.label.startsWith(l)).click(); return true; }, label);

const page = await authPage();
await page.waitForSelector('input[type="email"]', { timeout: 15000 });
await page.waitForTimeout(800);
await snap(page, "sign-in");
await page.fill('input[type="email"]', "demo@example.com");
await page.fill('input[type="password"]', "demo-password");
await page.keyboard.press("Enter");
await page.waitForSelector('[data-testid="local-block"]', { timeout: 15000 });
await page.waitForTimeout(1200);
await snap(page, "sandbox-picker");

await app.close();
process.exit(0);
