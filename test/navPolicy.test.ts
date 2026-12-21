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
