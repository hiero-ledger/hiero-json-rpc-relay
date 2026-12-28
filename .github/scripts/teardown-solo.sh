#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
#
# Removes everything a failed `deploy-solo.sh` left behind so it can be run again on the same runner: the kind
# cluster, the port-forwards pointing into it, and Solo's local deployment state. Only for ephemeral CI runners.
set -uo pipefail

SOLO_CLUSTER_NAME="solo-cluster"

# A port-forward into the deleted cluster would make Solo think 5551/50211 are already forwarded.
pkill -f 'kubectl port-forward' || true
kind delete cluster --name "${SOLO_CLUSTER_NAME}"
rm -rf "${HOME}/.solo"
