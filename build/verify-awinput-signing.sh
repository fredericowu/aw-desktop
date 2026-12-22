#!/usr/bin/env bash
# Assert the nested AWInput.app in a built AW Desktop.app is Developer ID signed with the pinned identity and the
# pinned (empty) entitlement set. Drift fails the release. Also records the evidence acceptance 4 needs.
# usage: verify-awinput-signing.sh "/path/AW Desktop.app" [--notarized]
set -euo pipefail
app="${1:?usage: verify-awinput-signing.sh <app> [--notarized]}"
h="$app/Contents/Helpers/AWInput.app"
fail=0
bad() { echo "FAIL: $*" >&2; fail=1; }
[ -d "$h" ] || { echo "FAIL: missing $h" >&2; exit 1; }
d="$(codesign -dvvv "$h" 2>&1)" || { echo "FAIL: AWInput not signed" >&2; exit 1; }
req="$(codesign -d -r- "$h" 2>&1)"
echo "$d" | grep -q "^Identifier=com.fredericowu.awdesktop.awinput$" || bad "identifier is not com.fredericowu.awdesktop.awinput"
echo "$d" | grep -q "Authority=Developer ID Application" || bad "not Developer ID signed"
echo "$d" | grep -q "TeamIdentifier=WX89ETH2Z3" || bad "team is not WX89ETH2Z3"
echo "$d" | grep -Eq "flags=0x[0-9a-f]+\(.*runtime" || bad "hardened runtime off"
echo "$d" | grep -q "^Timestamp=" || bad "no secure timestamp"
# The grant survives an update only while this requirement is identical and holds no cdhash.
echo "$req" | grep -q 'designated => identifier "com.fredericowu.awdesktop.awinput" and anchor apple generic' || bad "designated requirement is not identifier + anchor apple generic"
echo "$req" | grep -q 'certificate leaf\[subject.OU\] = WX89ETH2Z3' || bad "designated requirement lacks the team OU"
echo "$req" | grep -qi "cdhash" && bad "designated requirement pins a cdhash (grants would reset on every build)"
ents="$(codesign -d --entitlements - --xml "$h" 2>/dev/null || true)"
keys="$(printf '%s' "$ents" | grep -c "<key>" || true)"
[ "$keys" = 0 ] || bad "AWInput carries $keys entitlement(s); the pinned set is empty"
codesign --verify --strict "$h" || bad "AWInput signature does not verify"
codesign --verify --deep --strict "$app" || bad "app deep verify failed"
if [ "${2:-}" = "--notarized" ]; then
  xcrun stapler validate "$app" || bad "app not stapled"
  spctl --assess --type execute -vv "$app" || bad "Gatekeeper rejects the app"
fi
echo "--- evidence ---"; echo "$d" | grep -E "^(Identifier|TeamIdentifier|CDHash)="; echo "$req"
[ "$fail" = 0 ] && echo "awinput signing OK: $h" || exit 1
