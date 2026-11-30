#!/usr/bin/env bash
# READ-ONLY. Which OCI Always Free compute shapes can be placed RIGHT NOW, per London AD, from OCI's
# own compute-capacity-report. The estate spends GBP 0 (founder, 2026-11-30): only Always Free
# shapes are asked about, so no answer here can lead an agent to a paid host.
#
#   VM.Standard.A1.Flex  4/24, 2/12, 1/6  -- the ARM k3s node (ADR 0048)
#   VM.Standard.E2.1.Micro                -- the free AMD fallback (1 OCPU, 1 GB)
#
# Prints one line per (shape, size, AD) with OCI's availability-status, then one verdict line:
#   exit 0  an A1.Flex placement is AVAILABLE  (build the k3s node)
#   exit 4  no A1, but an E2.1.Micro placement is AVAILABLE  (run the free fallback)
#   exit 3  nothing Always Free can be placed today
#   exit 2  BLIND: a read could not be parsed; never read as capacity
set -uo pipefail
T=$(awk -F= '/^tenancy/{print $2; exit}' "$HOME/.oci/config" 2>/dev/null | tr -d ' ')
[ -n "$T" ] || { echo "BLIND oci-free-capacity: no tenancy in ~/.oci/config"; exit 2; }

ask() {  # shape config-json-or-empty ad
  local spec
  if [ -n "$2" ]; then
    spec="[{\"instanceShape\":\"$1\",\"instanceShapeConfig\":$2}]"
  else
    spec="[{\"instanceShape\":\"$1\"}]"
  fi
  oci compute compute-capacity-report create --compartment-id "$T" \
    --availability-domain "lPOl:UK-LONDON-1-AD-$3" --shape-availabilities "$spec" \
    --query 'data."shape-availabilities"[0]."availability-status"' --raw-output 2>&1 | tail -1
}

# All 12 reads run in parallel: one read is ~16 s on a loaded client and the door's ceiling is 100 s.
D=$(mktemp -d); trap 'rm -rf "$D"' EXIT
for ad in 1 2 3; do ( ask VM.Standard.E2.1.Micro "" "$ad" > "$D/E2.1.Micro AD-$ad" ) & done
for size in "4 24" "2 12" "1 6"; do
  o=${size% *}; m=${size#* }
  for ad in 1 2 3; do ( ask VM.Standard.A1.Flex "{\"ocpus\":$o,\"memoryInGBs\":$m}" "$ad" > "$D/A1.Flex ${o}ocpu-${m}GB AD-$ad" ) & done
done
wait
a1=0 micro=0 blind=0 n=0
for f in "$D"/*; do
  r=$(cat "$f"); k=$(basename "$f"); n=$((n + 1)); echo "$k $r"
  case "$r" in
    AVAILABLE) case "$k" in A1*) a1=$((a1 + 1)) ;; *) micro=$((micro + 1)) ;; esac ;;
    OUT_OF_HOST_CAPACITY|HARDWARE_NOT_SUPPORTED) ;;
    *) blind=$((blind + 1)) ;;
  esac
done

if [ "$a1" -gt 0 ]; then echo "ok    oci-free-capacity  A1 placeable ($a1): build the k3s node"; exit 0; fi
if [ "$micro" -gt 0 ]; then echo "ok    oci-free-capacity  A1 full, E2.1.Micro placeable ($micro): run the free fallback"; exit 4; fi
if [ "$blind" -gt 0 ]; then echo "BLIND oci-free-capacity  $blind of $n reads unparseable"; exit 2; fi
echo "FULL  oci-free-capacity  0 of $n Always Free placements available"; exit 3
