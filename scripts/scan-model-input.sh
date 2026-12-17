#!/usr/bin/env bash
# Scan exactly one file before sending it to an external model.
# Exit 0: clean; 1: findings; 2: unable to scan. Never print matched values.
set -euo pipefail
if [[ $# -ne 1 || ! -f ${1-} ]]; then
  echo '[model-input-scan] BLOCK: expected one regular input file' >&2
  exit 2
fi
if ! command -v gitleaks >/dev/null 2>&1; then
  echo '[model-input-scan] BLOCK: gitleaks unavailable' >&2
  exit 2
fi
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
status=0
gitleaks detect --no-git --source "$1" --no-banner --redact --report-format json --report-path "$scratch/report.json" --exit-code 1 >/dev/null 2>&1 || status=$?
if [[ ! -f "$scratch/report.json" || -L "$scratch/report.json" || ! -s "$scratch/report.json" ]]; then
  echo '[model-input-scan] BLOCK: scanner produced no regular report; input was not cleared' >&2
  exit 2
fi
report_count=$(node - "$scratch/report.json" <<'JS'
const fs = require('node:fs');
try {
  const value = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  if (!Array.isArray(value)) process.exit(1);
  process.stdout.write(String(value.length));
} catch {
  process.exit(1);
}
JS
) || {
  echo '[model-input-scan] BLOCK: scanner report is invalid; input was not cleared' >&2
  exit 2
}
if [[ "$status" -eq 0 && "$report_count" -ne 0 ]] || [[ "$status" -eq 1 && "$report_count" -eq 0 ]]; then
  echo '[model-input-scan] BLOCK: scanner report does not match status; input was not cleared' >&2
  exit 2
fi
case "$status" in
  0) echo '[model-input-scan] PASS'; exit 0 ;;
  1) echo '[model-input-scan] BLOCK: findings detected (values redacted)' >&2; exit 1 ;;
  *) echo '[model-input-scan] BLOCK: scanner failed' >&2; exit 2 ;;
esac
