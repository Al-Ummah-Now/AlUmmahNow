#!/usr/bin/env bash
# Names the relay's program as of a commit by what goes into its image, so that a changed README or test is not a new relay.
# The image has the tag src-<this>.   ./source-id.sh <commit>
set -euo pipefail
cd "$(dirname "$0")/.."
files=$(git ls-tree -r "${1:?}" -- . | grep -E $'\t(Dockerfile|\\.dockerignore|go\\.(mod|sum)|[^/]*\\.go)$' | grep -v '_test\.go$')
[ -n "$files" ]
git hash-object --stdin <<<"$files" | cut -c1-20
