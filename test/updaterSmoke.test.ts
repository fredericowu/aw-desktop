import { describe, expect, it } from "vitest";
// @ts-expect-error plain .mjs harness, no types
import { evaluate, feedIsOlder, parseAppUpdateYml, parseEntries } from "../e2e/updater-smoke.mjs";

const e = (code: string, raw: string) => `[2026-11-29T00:00:00.000Z] updater code=${code} acct=abc123\n${raw}\n\n`;

describe("updater smoke harness", () => {
  it("passes check then result with no error", () => {
    const v = evaluate(parseEntries(e("check", "checking from 0.1.21") + e("result", "latest feed version 0.1.17-vm5.3")), "pass");
    expect(v.ok).toBe(true);
  });
  it("fails on the logger TypeError and on a missing result", () => {
    const log = e("error", "update check failed: TypeError: Cannot set properties of undefined (setting 'logger')");
    expect(evaluate(parseEntries(log), "pass").ok).toBe(false);
    expect(evaluate(parseEntries(log), "typeerror").ok).toBe(true);
  });
  it("typeerror control rejects an unrelated TypeError", () => {
    const log = e("error", "TypeError: Cannot set properties of undefined (setting 'autoDownload')");
    expect(evaluate(parseEntries(log), "typeerror").ok).toBe(false);
  });
  it("typeerror control fails if a result was recorded", () => {
    const log = e("error", "TypeError: Cannot set properties of undefined (setting 'logger')") + e("result", "latest feed version 1.0.0");
    expect(evaluate(parseEntries(log), "typeerror").ok).toBe(false);
  });
  it("fails when result precedes check or nothing is logged", () => {
    expect(evaluate(parseEntries(e("result", "x") + e("check", "y")), "pass").ok).toBe(false);
    const empty = evaluate([], "pass");
    expect(empty.ok).toBe(false);
    expect(empty.settled).toBe(false);
  });
  it("treats a download as failure", () => {
    const log = e("check", "c") + e("info", "Downloading update from x") + e("result", "r");
    expect(evaluate(parseEntries(log), "pass").ok).toBe(false);
  });
  it("only an older feed is safe", () => {
    expect(feedIsOlder("v0.1.17-vm5.3", "0.1.21")).toBe(true);
    expect(feedIsOlder("v0.1.21", "0.1.21")).toBe(false);
    expect(feedIsOlder("v0.1.22", "0.1.21")).toBe(false);
    expect(feedIsOlder("garbage", "0.1.21")).toBe(false);
  });
  it("parses app-update.yml", () => {
    expect(parseAppUpdateYml("provider: github\nowner: fredericowu\nrepo: aw-desktop\nreleaseType: prerelease\n")).toEqual({ provider: "github", owner: "fredericowu", repo: "aw-desktop" });
  });
});
