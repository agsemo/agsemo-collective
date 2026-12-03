#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 1 ]]; then
  echo "Usage: $0 DESTINATION_WORKTREE" >&2
  exit 2
fi

repo_root="$(git rev-parse --show-toplevel)"
destination="$1"
destination="$(realpath -m "$destination")"
base_revision='52df87c70d99056464007727a23aa661bfa8e1a0'
protocol_sha256='a6fa343fd145ec643d0ba4a62b57bb958e434f2e7165c76c07ecdced3b34fb48'
archive="$repo_root/experiments/issue-6/frozen-baseline"
output="${destination}.run"

if [[ -e "$destination" ]]; then
  echo "Destination already exists: $destination" >&2
  exit 1
fi
if [[ -e "$output" ]]; then
  echo "Output path already exists: $output" >&2
  exit 1
fi

actual_protocol_sha256="$(sha256sum "$archive/preregistration-v1.md" | cut -d ' ' -f 1)"
if [[ "$actual_protocol_sha256" != "$protocol_sha256" ]]; then
  echo "Frozen protocol SHA-256 mismatch" >&2
  exit 1
fi

# Fail before creating a worktree if archived source no longer matches preregistration.
# shellcheck disable=SC2016
mapfile -t frozen_entries < <(sed -n 's/^- `\([^`]*\)` SHA-256 `\([a-f0-9]*\)`$/\1 \2/p' "$archive/preregistration-v1.md")
if [[ "${#frozen_entries[@]}" -ne 5 ]]; then
  echo "Frozen preregistration must list exactly five source files" >&2
  exit 1
fi
for entry in "${frozen_entries[@]}"; do
  IFS=' ' read -r path expected <<< "$entry"
  [[ -n "$path" ]] || continue
  actual="$(sha256sum "$archive/$path" | cut -d ' ' -f 1)"
  if [[ "$actual" != "$expected" ]]; then
    echo "Frozen source hash mismatch: $path" >&2
    exit 1
  fi
done

git -C "$repo_root" worktree add --detach "$destination" "$base_revision"
install -D "$archive/src/model-pair-families.mts" "$destination/src/model-pair-families.mts"
install -D "$archive/test/model-pair-families.test.mts" "$destination/test/model-pair-families.test.mts"
install -D "$archive/src/model-pair-multifamily.mts" "$destination/src/model-pair-multifamily.mts"
install -D "$archive/test/model-pair-multifamily.test.mts" "$destination/test/model-pair-multifamily.test.mts"
install -D "$archive/scripts/model-pair-multifamily.mts" "$destination/scripts/model-pair-multifamily.mts"
install -D "$archive/preregistration-v1.md" "$destination/preregistration-v1.md"

reconstructed_protocol_sha256="$(sha256sum "$destination/preregistration-v1.md" | cut -d ' ' -f 1)"
if [[ "$reconstructed_protocol_sha256" != "$protocol_sha256" ]]; then
  echo "Reconstructed protocol SHA-256 mismatch" >&2
  exit 1
fi
printf 'Frozen baseline reconstructed at %s\n' "$destination"
printf 'No model or network requests were made. To run the explicitly approved local experiment after installing the pinned project dependencies:\n'
printf 'node %q/scripts/model-pair-multifamily.mts --output %q --protocol %q/preregistration-v1.md --protocol-sha256 %s\n' "$destination" "$output" "$destination" "$protocol_sha256"
