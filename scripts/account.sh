#!/usr/bin/env bash
# The administrator's account: makes it, or a new link if the password was forgotten.
#   scripts/account.sh <name>            on this PC
set -euo pipefail
D="$(dirname "${BASH_SOURCE[0]}")/docker.sh"
exec "$D" node --no-warnings server/admin.ts "$@"
