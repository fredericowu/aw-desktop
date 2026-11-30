// Fully fake container engine for the banner smoke (card 4285bf3b). Pure helpers, no Electron/Playwright imports, so
// test/bannerSmoke.test.ts can import this file directly.
//
// Unlike e2e/phaseE/shim.mjs this NEVER execs a real binary: the engine dir holds only `bin/podman`, a bash script that
// logs every call to <workDir>/calls.log and answers the exact probes LocalRuntime.start/engineStorage make, as a healthy
// engine whose graph-root store is nearly full (below the 10 GiB install floor), so the low-storage banner is raised by
// the shipped code path itself. Every answer is read-only; the harness asserts no mutating verb was ever called.
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const GIB = 1024 ** 3;
/** What the fake `df` reports: a 40 GiB store with 2.7 GiB free (the owner's reported numbers). Floor default is 10 GiB. */
export const FAKE_SIZE_BYTES = 40 * GIB;
export const FAKE_AVAIL_BYTES = Math.round(2.7 * GIB);

/** podman verbs the fake must never see (any of them means the start path tried to build or change an engine). */
export const MUTATING = ["run", "pull", "create", "cp", "rm", "restart", "start", "network create"];
/** `stop` and `machine stop` are expected exactly once per resource at launch cleanup, and are inert here. */
export const EXPECTED_INERT = ["stop", "machine stop"];

const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/** bash source of the fake podman. `registryFile` is read for the workspace's current apiPort (reconcilePorts may move it). */
export function fakePodmanScript({ workDir, registryFile, machine }) {
  return `#!/bin/bash
# fake podman (banner smoke): never runs an engine.
D=${q(workDir)}; REG=${q(registryFile)}; M=${q(machine)}
echo "$*" >> "$D/calls.log"
a=("$@")
[ "\${a[0]}" = "--connection" ] && a=("\${a[@]:2}")
ALL=" \${a[*]} "
port=$(grep -o '"apiPort": *[0-9]*' "$REG" 2>/dev/null | head -1 | grep -o '[0-9]*$')
case "\${a[0]} \${a[1]}" in
  "machine list")
    case "$ALL" in
      *"{{.Running}}"*) echo "$M true";;
      *) echo "$M";;
    esac
    exit 0;;
  "machine ssh")
    script="\${a[3]}"
    case "$script" in
      *"df -B1"*) echo "${FAKE_SIZE_BYTES} ${FAKE_AVAIL_BYTES} $((${FAKE_SIZE_BYTES} - ${FAKE_AVAIL_BYTES}))";;
      *"podman.sock"*) printf %s "/run/user/501/podman/podman.sock";;
    esac
    exit 0;;
  "machine stop"|"machine inspect") exit 0;;
  "container exists"|"network exists"|"image exists") exit 0;;
  "system df") echo '[{"Type":"Images","RawReclaimable":0}]'; exit 0;;
esac
case "\${a[0]}" in
  inspect)
    case "$ALL" in
      *"{{.State.Running}}"*) echo true;;
      *"PortBindings"*) echo "{\\"8080/tcp\\":[{\\"HostIp\\":\\"127.0.0.1\\",\\"HostPort\\":\\"$port\\"}]}";;
    esac
    exit 0;;
  exec)
    case "$ALL" in *"FROM pg_database"*) echo 1;; esac
    exit 0;;
  info)
    case "$ALL" in
      *"--format json"*) echo '{"version":{"Version":"fake","APIVersion":"fake"},"host":{"security":{"rootless":true}}}';;
      *"CgroupControllers"*) echo "memory pids";;
    esac
    exit 0;;
  stop) exit 0;;
esac
exit 0
`;
}

/** Create <engineDir>/bin/podman (the only file there) plus an empty calls.log. Returns the paths. */
export function prepareFakeEngine({ engineDir, workDir, registryFile, machine }) {
  const bin = join(engineDir, "bin");
  mkdirSync(bin, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  const podman = join(bin, "podman");
  writeFileSync(podman, fakePodmanScript({ workDir, registryFile, machine }));
  chmodSync(podman, 0o755);
  writeFileSync(join(workDir, "calls.log"), "");
  return { podman, calls: join(workDir, "calls.log") };
}

/** Classify the logged calls (each line is the raw argv). `bad` = any mutating verb, `inert` = the expected stop calls. */
export function classifyCalls(lines) {
  const bad = [];
  const inert = [];
  for (const raw of lines) {
    const argv = raw.trim().split(/\s+/).filter(Boolean);
    const a = argv[0] === "--connection" ? argv.slice(2) : argv;
    const verb2 = `${a[0] ?? ""} ${a[1] ?? ""}`.trim();
    if (a[0] === "stop" || verb2 === "machine stop") inert.push(raw);
    else if (a[0] === "machine" && ["init", "start", "rm"].includes(a[1])) bad.push(raw);
    else if (["run", "pull", "create", "cp", "rm", "restart", "start"].includes(a[0]) || verb2 === "network create") bad.push(raw);
  }
  return { bad, inert };
}
