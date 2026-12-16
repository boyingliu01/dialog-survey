#!/usr/bin/env bash
# Scan exactly one file before sending it to an external model.
# Exit 0: clean; 1: findings; 2: unable to scan. Never print matched values.
set -euo pipefail
if [[ $# -ne 1 || ! -f ${1:-} ]]; then
  echo '[model-input-scan] BLOCK: expected one regular input file' >&2
  exit 2
fi
if ! command -v gitleaks >/dev/null 2>&1; then
  echo '[model-input-scan] BLOCK: gitleaks unavailable' >&2
  exit 2
fi
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
cp -- "$1" "$scratch/input.txt"
status=0
gitleaks dir --no-banner --redact --report-format json --report-path "$scratch/report.json" --exit-code 1 "$scratch/input.txt" >/dev/null 2>&1 || status=$?
if [[ ! -s "$scratch/report.json" ]]; then
  echo '[model-input-scan] BLOCK: scanner produced no report; input was not cleared' >&2
  exit 2
fi
case "$status" in
  0) echo '[model-input-scan] PASS'; exit 0 ;;
  1) echo '[model-input-scan] BLOCK: findings detected (values redacted)' >&2; exit 1 ;;
  *) echo '[model-input-scan] BLOCK: scanner failed' >&2; exit 2 ;;
esac
