import { describe, expect, it } from "vitest";
import { APEX } from "../src/main/config";
import { isChildNavAllowed, isPopoutTarget } from "../src/main/navPolicy";

const L = "http://127.0.0.1:4100";

describe("isPopoutTarget", () => {
  const hosted: [string, boolean][] = [
    [`https://acme.workspace.${APEX}/terminal.html?session=1`, true],
    [`https://x.app.acme.workspace.${APEX}/`, true],
    [`http://acme.workspace.${APEX}/terminal.html`, false],
    [`https://console.${APEX}/login`, false],
    [`https://${APEX}/`, false],
    [`https://api.${APEX}/api/x`, false],
    [`https://workspace.${APEX}.evil.com/`, false],
    [`https://evilworkspace.${APEX}/`, false],
    ["https://example.com/", false],
    ["not a url", false],
    ["", false],
  ];
  it.each(hosted)("hosted %s -> %s", (u, want) => expect(isPopoutTarget(u)).toBe(want));

  const local: [string, boolean][] = [
    ["http://127.0.0.1:4100/terminal.html?session=1", true],
    ["http://127.0.0.1:4101/", false],
    ["http://localhost:4100/", false],
    ["http://kali.app.localhost:4100/vnc", true],
    ["http://a-b1.app.localhost:4100/", true],
    ["http://kali.app.localhost:4101/", false],
    ["http://a.b.app.localhost:4100/", false],
    ["https://kali.app.localhost:4100/", false],
    [`https://acme.workspace.${APEX}/`, false],
    ["https://example.com/", false],
  ];
  it.each(local)("local %s -> %s", (u, want) => expect(isPopoutTarget(u, L)).toBe(want));
});

describe("isPopoutTarget with the LAN fast-path active", () => {
  // The UI's LAN fast-path (apiBase.js, `<opaque-name>:8443`) only reroutes fetch/WebSocket API traffic. Page URLs, including the
  // relative /terminal.html a pop-out opens, still resolve against the hosted workspace origin, so a pop-out stays a native window.
  it("a relative pop-out URL resolves to the hosted origin and is a native pop-out", () => {
    const page = `https://acme.workspace.${APEX}/`;
    expect(isPopoutTarget(new URL("/terminal.html?session=1&name=x", page).href)).toBe(true);
  });
  it("the LAN API origin itself is not a pop-out target (API only, no pages)", () => {
    expect(isPopoutTarget("https://0a1b2c3d.lan.example.test:8443/terminal.html")).toBe(false);
    expect(isPopoutTarget("https://192.168.1.20:8443/terminal.html")).toBe(false);
  });
});

describe("isChildNavAllowed", () => {
  it("lets a local app-host child navigate in-app (the shell rule alone would not)", () => {
    expect(isChildNavAllowed("http://kali.app.localhost:4100/vnc", L)).toBe(true);
    expect(isChildNavAllowed("http://127.0.0.1:4100/terminal.html", L)).toBe(true);
  });
  it("still sends foreign URLs out", () => {
    expect(isChildNavAllowed("https://example.com/", L)).toBe(false);
    expect(isChildNavAllowed("http://kali.app.localhost:4101/", L)).toBe(false);
    expect(isChildNavAllowed("https://example.com/")).toBe(false);
  });
});
