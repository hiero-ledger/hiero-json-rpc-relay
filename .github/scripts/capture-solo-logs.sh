#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
#
# Copies the logs and pod descriptions needed to diagnose a Solo network that is not working into a directory.
# Best effort: it never fails, so it cannot hide the failure it is capturing.
#
# Usage: capture-solo-logs.sh <output-dir>
set -uo pipefail

OUT="${1:?usage: capture-solo-logs.sh <output-dir>}"

NS="$(kubectl get ns -o name | sed 's|^namespace/||' | grep 'hiero' | head -n1)"
mkdir -p "${OUT}"
kubectl get pods -n "${NS}" -o wide > "${OUT}/pods.txt" 2>&1 || true

# block-node and network-node (consensus) are included so a mirror node importer that cannot get a block
# from the block node can be explained from the block node's side, not only from the importer's
for pod in $(kubectl get pods -n "${NS}" --no-headers -o custom-columns=:metadata.name | grep -E 'mirror|web3|block-node|network-node'); do
  kubectl logs -n "${NS}" "${pod}" --all-containers --tail=5000 > "${OUT}/${pod}.log" 2>&1 || true
  kubectl describe pod -n "${NS}" "${pod}" > "${OUT}/${pod}.describe.txt" 2>&1 || true
done

# The consensus node writes its real logs to files in root-container, not stdout, so `kubectl logs` only
# returns the s6 init output. Best effort: the log paths are discovered, not assumed.
for pod in $(kubectl get pods -n "${NS}" --no-headers -o custom-columns=:metadata.name | grep -E 'network-node'); do
  kubectl exec -n "${NS}" "${pod}" -c root-container -- sh -c \
    'for f in $(find /opt/hgcapp -name "*.log" -size +0 2>/dev/null | head -n 10); do echo "=== $f"; tail -n 3000 "$f"; done' \
    > "${OUT}/${pod}.consensus-files.log" 2>&1 || true
done
