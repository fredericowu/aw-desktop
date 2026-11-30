import { describe, expect, it } from "vitest";
import { decideActivate } from "../src/main/dockActivate";

describe("decideActivate", () => {
  it("shows the shell when it is alive, even with a hidden picker", () => {
    expect(decideActivate({ shellAlive: true, authAlive: true, stage: "loading-workspace" })).toBe("show-shell");
    expect(decideActivate({ shellAlive: true, authAlive: false, stage: "picker" })).toBe("show-shell");
  });
  it("reveals the hidden picker as the picker after the shell was closed", () => {
    expect(decideActivate({ shellAlive: false, authAlive: true, stage: "loading-workspace" })).toBe("show-auth-as-picker");
  });
  it("keeps the loading screen while a workspace open is pending", () => {
    expect(decideActivate({ shellAlive: false, authAlive: true, stage: "loading-workspace", openPending: true })).toBe("show-auth");
  });
  it("just shows the auth window when it is already in another stage", () => {
    for (const stage of ["picker", "login", "splash"]) {
      expect(decideActivate({ shellAlive: false, authAlive: true, stage })).toBe("show-auth");
    }
  });
  it("bootstraps only when no window is alive", () => {
    expect(decideActivate({ shellAlive: false, authAlive: false, stage: "picker" })).toBe("bootstrap");
  });
});
