import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ENGINE_PREFLIGHT_COPY, FAILURE_COPY, PHASE_LABEL, SUPERVISOR_COPY, enginePreflightMessage, failureCopy, lowDiskCopy, lowSpaceCopy, reclaimedCopy } from "../src/shared/errorCopy";
import { STEP_LABEL } from "../src/shared/bootstrapState";
import { runPreflight } from "../src/main/preflightCore";

// ADR 0001: user-facing copy never names the engine, a VM, a container or an image.
const BANNED = /podman|\bVMs?\b|virtual machine|containers?|\bimages?\b|\bmachines?\b|\bengine\b|vfkit|gvproxy/i;

describe("user-facing wording", () => {
  const strings = [
    ...Object.values(FAILURE_COPY),
    ...Object.values(PHASE_LABEL),
    ...Object.values(SUPERVISOR_COPY),
    ...Object.values(STEP_LABEL),
    lowDiskCopy(),
    lowDiskCopy(12),
    ...Object.values(ENGINE_PREFLIGHT_COPY.actions),
    ENGINE_PREFLIGHT_COPY.engine_unreachable,
    ENGINE_PREFLIGHT_COPY.engine_pull_failed,
    ENGINE_PREFLIGHT_COPY.banner,
    ENGINE_PREFLIGHT_COPY.bannerAction,
    ENGINE_PREFLIGHT_COPY.bannerWorking,
    ENGINE_PREFLIGHT_COPY.reclaimFailed,
    lowSpaceCopy(4 * 1024 ** 3, 10 * 1024 ** 3),
    lowSpaceCopy(0, 0),
    reclaimedCopy(0),
    reclaimedCopy(18 * 1024 ** 3),
    ...(["engine_unreachable", "engine_low_space", "engine_pull_failed"] as const).map((c) => enginePreflightMessage(c, 1, 10)),
  ];
  it.each(strings.map((s) => [s]))("%s has no engine wording", (s) => {
    expect(s).not.toMatch(BANNED);
  });

  it("preflight reuses the shared copy", async () => {
    const r = await runPreflight({
      platform: "darwin", arch: "arm64", totalMemBytes: 16 * 1024 ** 3, freeDiskBytes: 1024 ** 3,
      homesRoot: "/Users/a/.awd", engineRuns: true, hypervisorSupported: async () => true,
    });
    expect(r.message).toBe(failureCopy("low_disk", 24));
  });

  it("low space copy gives the measured and the required numbers", () => {
    expect(lowSpaceCopy(4.1 * 1024 ** 3, 10 * 1024 ** 3)).toBe("This workspace has 4 GB of storage left and apps need at least 10 GB to install safely (about 6 GB more). Free up space, then try again.");
  });

  it("free and required never render the same when blocked (QA: 43.92 GiB vs a 44 floor)", () => {
    const G = 1024 ** 3;
    const m = /has (.+?) of storage left and apps need at least (.+?) to install safely \(about (.+?) more\)/;
    const pair = (free: number, req: number) => m.exec(lowSpaceCopy(free, req))!.slice(1, 4);
    expect(pair(43.92 * G, 44 * G)).toEqual(["43.9 GB", "44.0 GB", "0.1 GB"]);
    expect(pair(46_796_341_248, 46_796_341_248 + 0.3 * G)).toEqual(["43.5 GB", "43.9 GB", "0.3 GB"]);
    expect(pair(43.999 * G, 44 * G)).toEqual(["45054 MB", "45056 MB", "2 MB"]);
    expect(pair(44 * G - 4 * 1024 ** 2, 44 * G)).toEqual(["45052 MB", "45056 MB", "4 MB"]);
  });

  it("reclaim message follows the measured change and never claims success on zero", () => {
    expect(reclaimedCopy(0)).toBe("Nothing more could be freed.");
    expect(reclaimedCopy(0, 5 * 1024 ** 3)).toBe("Nothing more could be freed. Apps still need about 5 GB more free storage to install.");
    expect(reclaimedCopy(1024 ** 2 - 1)).toBe("Nothing more could be freed.");
    expect(reclaimedCopy(300 * 1024 ** 2)).toBe("Freed up 300 MB.");
    expect(reclaimedCopy(1.55 * 1024 ** 3)).toBe("Freed up 1.5 GB.");
    expect(reclaimedCopy(0)).not.toMatch(/Freed up/);
  });

  it("all five ADR codes have copy", () => {
    for (const c of ["virtualization_unavailable", "low_disk", "low_memory", "download_failed", "start_failed"] as const) {
      expect(failureCopy(c, 3).length).toBeGreaterThan(10);
    }
  });

  // "Machine" is allowed only as "this Mac"-style hardware wording; renderer strings are scanned for the rest.
  const dir = join(__dirname, "../src/renderer/screens");
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".tsx"))) {
    it(`${f} has no engine wording in string literals or JSX text`, () => {
      const src = readFileSync(join(dir, f), "utf8")
        .split("\n")
        .filter((l) => !/^\s*(\/\/|\/?\*)/.test(l))
        .filter((l) => !/import |data-testid|className|window\.aw\./.test(l) || /["'>].*(podman|\bVM\b)/i.test(l));
      const bad = src.filter((l) => /podman|\bVMs?\b|virtual machine|\bcontainers?\b|\bengine\b/i.test(l));
      expect(bad).toEqual([]);
    });
  }
});
