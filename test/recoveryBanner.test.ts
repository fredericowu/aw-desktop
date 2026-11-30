import { describe, expect, it } from "vitest";
import { BANNER_COPY, RecoveryBanner, bannerBounds, bannerFor, bannerHtml, type BannerState } from "../src/main/recoveryBanner";
import { ENGINE_PREFLIGHT_COPY } from "../src/shared/errorCopy";
import type { SupervisedStatus } from "../src/main/supervisorCore";

function mk(initial: Record<string, SupervisedStatus | null> = {}, retryImpl?: (id: string) => Promise<boolean>) {
  const status: Record<string, SupervisedStatus | null> = { ...initial };
  const renders: BannerState[] = [];
  const retries: string[] = [];
  const b = new RecoveryBanner({
    view: { render: (s) => void renders.push(s) },
    statusOf: (id) => status[id] ?? null,
    retry: async (id) => {
      retries.push(id);
      return retryImpl ? retryImpl(id) : true;
    },
  });
  return { b, status, renders, retries };
}

describe("bannerFor", () => {
  it("maps statuses", () => {
    expect(bannerFor("running").kind).toBe("hidden");
    expect(bannerFor(null).kind).toBe("hidden");
    expect(bannerFor("starting")).toEqual({ kind: "recovering", text: BANNER_COPY.recovering });
    expect(bannerFor("needs_attention")).toEqual({ kind: "attention", title: "Needs attention", text: "We couldn't restart this workspace. Try again.", canRetry: true });
  });
});

describe("RecoveryBanner state machine", () => {
  it("shows progress, then Needs attention, then auto-dismisses on recovered", () => {
    const { b, renders } = mk();
    b.setOpen("w");
    b.onStatus("w", "starting");
    expect(b.state().kind).toBe("recovering");
    b.onStatus("w", "needs_attention");
    expect(b.state().kind).toBe("attention");
    b.onStatus("w", "running");
    expect(b.state().kind).toBe("hidden");
    expect(renders.map((r) => r.kind)).toEqual(["recovering", "attention", "hidden"]);
  });

  it("ignores other workspaces and a closed window", () => {
    const { b, renders } = mk();
    b.setOpen("w");
    b.onStatus("other", "needs_attention");
    expect(renders).toEqual([]);
    b.setOpen(null);
    b.onStatus("w", "starting");
    expect(b.state().kind).toBe("hidden");
  });

  it("a window opened mid-recovery shows the current status at once", () => {
    const { b } = mk({ w: "starting" });
    b.setOpen("w");
    expect(b.state().kind).toBe("recovering");
  });

  it("Retry shows progress, uses the retry action, and dismisses when recovered", async () => {
    const { b, status, retries, renders } = mk({ w: "needs_attention" }, async (id) => ((status_ref.s[id] = "running"), true));
    const status_ref = { s: status };
    b.setOpen("w");
    await b.retry();
    expect(retries).toEqual(["w"]);
    expect(renders.map((r) => r.kind)).toEqual(["attention", "recovering", "hidden"]);
  });

  it("failed Retry returns to Needs attention with Retry available", async () => {
    const { b, renders } = mk({ w: "needs_attention" }, async () => false);
    b.setOpen("w");
    await b.retry();
    expect(renders.map((r) => r.kind)).toEqual(["attention", "recovering", "attention"]);
    expect(b.state()).toMatchObject({ kind: "attention", canRetry: true });
  });

  it("Retry is ignored unless Needs attention, and not re-entered while running", async () => {
    const { b, retries } = mk({ w: "starting" });
    b.setOpen("w");
    await b.retry();
    expect(retries).toEqual([]);
    const m = mk({ w: "needs_attention" }, () => new Promise(() => undefined));
    m.b.setOpen("w");
    void m.b.retry();
    await m.b.retry();
    expect(m.retries).toEqual(["w"]);
  });
});

describe("banner copy", () => {
  it("is plain language: no engine wording, no raw errors, Retry only on attention", () => {
    const pages = [bannerFor("starting"), bannerFor("needs_attention")].map(bannerHtml).join(" ");
    expect(pages).not.toMatch(/podman|\bvm\b|container|image|stderr|exit code/i);
    expect(bannerHtml(bannerFor("starting"))).not.toContain("Retry");
    expect(bannerHtml(bannerFor("needs_attention"))).toContain("Retry");
    expect(bannerHtml({ kind: "hidden" })).not.toContain("role=\"status\"");
  });
  it("attention shows the Needs attention heading, the body and Retry", () => {
    const html = bannerHtml(bannerFor("needs_attention"));
    expect(html).toContain("<b>Needs attention</b>");
    expect(html).toContain("We couldn&#39;t restart this workspace. Try again.");
    expect(html).not.toContain("This workspace needs attention");
    expect(html).not.toContain('role="progressbar"');
  });
  it("Starting workspace shows a progress indicator; attention does not", () => {
    const html = bannerHtml(bannerFor("starting"));
    expect(html).toContain('role="progressbar"');
    expect(html).toContain("Starting workspace...");
    expect(html).toContain("animation");
  });
  it("escapes text", () => {
    expect(bannerHtml({ kind: "recovering", text: "<b>x</b>" })).not.toContain("<b>x");
  });
});

describe("low-space banner (card 4265bf3b)", () => {
  function mkSpace(opts: { low?: boolean | Error; reclaim?: () => Promise<boolean>; stillLow?: boolean; status?: SupervisedStatus | null } = {}) {
    const state = { low: opts.low ?? true, status: opts.status ?? ("running" as SupervisedStatus | null) };
    const renders: BannerState[] = [];
    const reclaims: string[] = [];
    const b = new RecoveryBanner({
      view: { render: (s) => void renders.push(s) },
      statusOf: () => state.status,
      retry: async () => true,
      lowSpace: async () => {
        if (state.low instanceof Error) throw state.low;
        return state.low;
      },
      reclaim: async (id) => {
        reclaims.push(id);
        const r = await (opts.reclaim ?? (async () => true))();
        if (r && !opts.stillLow) state.low = false;
        return r;
      },
    });
    return { b, state, renders, reclaims };
  }
  const tick = () => new Promise((r) => setTimeout(r, 0));

  it("shows when the open workspace is low, with an action; hidden when it is not", async () => {
    const { b } = mkSpace();
    b.setOpen("w");
    await tick();
    expect(b.state()).toEqual({ kind: "low_space", text: "This workspace is running low on storage.", working: false });
    const ok = mkSpace({ low: false });
    ok.b.setOpen("w");
    await tick();
    expect(ok.b.state().kind).toBe("hidden");
  });
  it("Dismiss closes the low-storage notice; it stays closed on later looks and returns after storage recovers", async () => {
    const { b, state, renders } = mkSpace();
    b.setOpen("w");
    await tick();
    b.dismissLowSpace();
    expect(b.state().kind).toBe("hidden");
    await b.checkSpace();
    expect(b.state().kind).toBe("hidden"); // still low, still dismissed
    state.low = false;
    await b.checkSpace();
    state.low = true;
    await b.checkSpace();
    expect(b.state().kind).toBe("low_space"); // a new dip is news again
    expect(renders.map((r) => r.kind)).toEqual(["low_space", "hidden", "low_space"]);
  });
  it("Dismiss is for the low-storage notice only: not while freeing, not on recovery or attention", async () => {
    const a = mkSpace({ status: "needs_attention" });
    a.b.setOpen("w");
    a.b.dismissLowSpace();
    expect(a.b.state().kind).toBe("attention");
    const w = mkSpace({ reclaim: () => new Promise<boolean>(() => {}) });
    w.b.setOpen("w");
    await tick();
    void w.b.freeSpace();
    w.b.dismissLowSpace();
    expect(w.b.state()).toMatchObject({ kind: "low_space", working: true });
  });
  it("an older storage look that resolves late cannot clear a dismissal", async () => {
    const pending: Array<(v: boolean) => void> = [];
    const b = new RecoveryBanner({
      view: { render: () => {} },
      statusOf: () => "running",
      retry: async () => true,
      lowSpace: () => new Promise<boolean>((r) => void pending.push(r)),
    });
    b.setOpen("w"); // look 1 (stays pending)
    const older = b.checkSpace(); // look 2
    const newer = b.checkSpace(); // look 3
    pending[2](true); // newest look: still low
    await newer;
    b.dismissLowSpace();
    expect(b.state().kind).toBe("hidden");
    pending[1](false); // an older look resolves AFTER: healthy, but stale
    await older;
    pending[0](true);
    await tick();
    expect(b.state().kind).toBe("hidden"); // dismissal survives; no reopen
  });
  it("a new window starts undismissed", async () => {
    const { b } = mkSpace();
    b.setOpen("w");
    await tick();
    b.dismissLowSpace();
    b.setOpen(null);
    b.setOpen("w");
    await tick();
    expect(b.state().kind).toBe("low_space");
  });
  it("the notice has a Dismiss control; the working state and other banners do not", () => {
    expect(bannerHtml({ kind: "low_space", text: "t", working: false })).toContain("window.awBanner.dismiss()");
    expect(bannerHtml({ kind: "low_space", text: "t", working: true })).not.toContain("dismiss()");
    expect(bannerHtml(bannerFor("needs_attention"))).not.toContain("dismiss()");
  });
  it("a failed look is not 'low': unknown never raises the banner", async () => {
    const { b } = mkSpace({ low: new Error("ssh down") });
    b.setOpen("w");
    await tick();
    expect(b.state().kind).toBe("hidden");
  });
  it("supervisor recovery wins over low space, and is not looked at while recovering", async () => {
    const { b, state } = mkSpace({ status: "starting" });
    b.setOpen("w");
    await tick();
    expect(b.state().kind).toBe("recovering");
    state.status = "running";
    b.onStatus("w", "running");
    await b.checkSpace();
    expect(b.state().kind).toBe("low_space");
    b.onStatus("w", "needs_attention");
    expect(b.state().kind).toBe("attention");
  });
  it("Free up space shows progress, calls reclaim for the open workspace only, then dismisses once space is back", async () => {
    let release!: () => void;
    const { b, renders, reclaims } = mkSpace({ reclaim: () => new Promise<boolean>((r) => (release = () => r(true))) });
    b.setOpen("w");
    await tick();
    const p = b.freeSpace();
    await tick();
    expect(b.state()).toEqual({ kind: "low_space", text: "Freeing up space...", working: true });
    await b.freeSpace(); // a second click while working does nothing
    release();
    await p;
    expect(reclaims).toEqual(["w"]);
    expect(b.state().kind).toBe("hidden");
    expect(renders.map((r) => r.kind)).toEqual(["low_space", "low_space", "hidden"]);
  });
  it("a failed reclaim keeps the action available", async () => {
    const { b, state } = mkSpace({ reclaim: async () => false });
    b.setOpen("w");
    await tick();
    await b.freeSpace();
    expect(state.low).toBe(true);
    expect(b.state()).toEqual({ kind: "low_space", text: ENGINE_PREFLIGHT_COPY.reclaimFailed, working: false });
    expect(b.state()).toMatchObject({ working: false }); // the button stays so the user can try again
  });
  it("a reclaim that ran but left space low shows the still-low text, not the failure or the first prompt", async () => {
    const { b, state } = mkSpace({ reclaim: async () => true, stillLow: true });
    b.setOpen("w");
    await tick();
    await b.freeSpace();
    expect(state.low).toBe(true);
    expect(b.state()).toEqual({ kind: "low_space", text: ENGINE_PREFLIGHT_COPY.bannerStillLow, working: false });
  });
  it("no action when nothing is low or no window is open", async () => {
    const { b, reclaims } = mkSpace({ low: false });
    b.setOpen("w");
    await tick();
    await b.freeSpace();
    b.setOpen(null);
    await b.freeSpace();
    expect(reclaims).toEqual([]);
  });
  it("the page has the Free up space button only when idle, and a progress spinner while working", () => {
    const idle = bannerHtml({ kind: "low_space", text: "t", working: false });
    expect(idle).toContain("window.awBanner.freeSpace()");
    expect(idle).toContain("Free up space");
    const busy = bannerHtml({ kind: "low_space", text: "t", working: true });
    expect(busy).not.toContain("freeSpace()");
    expect(busy).toContain("progressbar");
  });
});

describe("bannerBounds (never covers the top menu area)", () => {
  it("is a bottom-anchored centered card, not a full-width top strip", () => {
    const b = bannerBounds(1200, 800);
    expect(b.y).toBeGreaterThan(800 / 2);
    expect(b.y + b.height).toBeLessThanOrEqual(800);
    expect(b.width).toBeLessThan(1200);
    expect(b.x * 2 + b.width).toBe(1200);
  });
  it("stays within the window and out of the top half on tiny windows", () => {
    for (const [w, h] of [[300, 200], [100, 60], [0, 0], [1920, 1080]] as const) {
      const b = bannerBounds(w, h);
      expect(b.y).toBeGreaterThanOrEqual(0);
      expect(b.x).toBeGreaterThanOrEqual(0);
      expect(b.x + b.width).toBeLessThanOrEqual(w);
      expect(b.y + b.height).toBeLessThanOrEqual(h);
      expect(b.height).toBeLessThanOrEqual(h / 2);
    }
  });
});
