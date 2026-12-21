#!/usr/bin/env bash
# Prints the section of CHANGELOG.md for one version, without its heading,
# for the GitHub release notes. Fails if the changelog has no such section.
# Usage: changelog-section.sh 2.3.0
set -euo pipefail
version="$1"
notes="$(awk -v heading="## [$version]" '
  index($0, heading) == 1 { found = 1; next }
  found && /^## \[/ { exit }
  found { print }
' "${CHANGELOG:-CHANGELOG.md}")"
# Drop blank lines at the start and the end.
notes="$(printf '%s\n' "$notes" | sed -e '/./,$!d' | sed -e ':a' -e '/^\n*$/{$d;N;ba' -e '}')"
if [ -z "$notes" ]; then
  echo "::error::CHANGELOG.md has no section for $version. Add '## [$version] - <date>' with the changes." >&2
  exit 1
fi
printf '%s\n' "$notes"
