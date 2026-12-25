#!/bin/bash
# Sets the image reference the deployment repository pins: usage update-pin.sh <checkout> <reference> [<pending>]
# <reference> is ghcr.io/drmeosch/media-mcp:<version>-<short commit>@sha256:<digest> of a build of this repository,
# <pending> the commit of a still open pull request that proposes a build. Edits only the image line in the file of the
# arr services and leaves it uncommitted; no change means there is nothing to propose. The logs of this repository are
# public and the deployment repository is not: never print a line of the checkout.
# Needs GITHUB_REPOSITORY and GH_TOKEN to compare commits.
set -euo pipefail

checkout=${1:?usage: update-pin.sh <checkout> <reference> [<pending>]}
reference=${2:?usage: update-pin.sh <checkout> <reference> [<pending>]}
pending=${3:-}
# Only this file: another service of the deployment used an image of the same name
file=src/compose/utile/arr/compose.yml
pattern='^ *image: ghcr\.io/drmeosch/media-mcp:[0-9]+\.[0-9]+\.[0-9]+-[0-9a-f]{7}@sha256:[0-9a-f]{64}$'
fail() { echo "::error::$*"; exit 1; }

[[ $reference =~ ^ghcr\.io/drmeosch/media-mcp:[0-9]+\.[0-9]+\.[0-9]+-([0-9a-f]{7})@sha256:[0-9a-f]{64}$ ]] ||
  fail "$reference is not a pinned reference"
tag=${BASH_REMATCH[1]}

cd "$checkout"
[[ -f $file ]] || fail "the file of the arr services is gone"
if ! grep -qE "$pattern" "$file"; then
  # Until a person has made the first switch, the line names the original's image. Anything else is a surprise.
  grep -qE '^ *image: ghcr\.io/bardesss/arr-mcp:' "$file" || fail "no image line to update"
  echo "::notice::the deployment does not use this image yet, nothing to update"
  exit 0
fi

# Running an old workflow run again must not move the deployment or the open pull request back
builds() { sed -nE "\\#$pattern#s#.*-([0-9a-f]{7})@.*#\\1#p" "$@" | sort -u; }
stop_if() { # statuses of $tag against a pinned build (read from stdin) that leave nothing to do
  while read -r current; do
    status=$(gh api "repos/$GITHUB_REPOSITORY/compare/$current...$tag" --jq .status)
    [[ $status =~ ^(ahead|identical|behind)$ ]] || fail "cannot order the builds $current and $tag: $status"
    if [[ $status =~ ^($1)$ ]]; then
      echo "::notice::build $current is already pinned or proposed, $tag is $status"
      exit 0
    fi
  done
}
stop_if 'identical|behind' < <(builds "$file")
if [[ -n $pending ]]; then
  lines=$(git show "$pending:$file" | grep -E "$pattern") || fail "the open pull request pins no build"
  # The same build goes on: an earlier run may have failed before it switched auto-merge on
  stop_if behind < <(builds <<< "$lines")
fi

sed -i -E "\\#$pattern#s#ghcr\\.io/.*#$reference#" "$file"
