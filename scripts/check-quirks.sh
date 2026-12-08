#!/usr/bin/env bash
set -euo pipefail
# Cue is the canonical owner; other repositories compare to this file.
test -s KNOWN_QUIRKS.md
