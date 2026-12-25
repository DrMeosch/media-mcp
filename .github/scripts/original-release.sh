#!/bin/bash
# Keeps one open issue while the original has a newer release than this copy: usage original-release.sh
# The version of this copy is that of package.json, which a merged release brings with it. Needs GH_TOKEN and
# GITHUB_REPOSITORY. Never write an issue or pull request of the original here, nor copy its release notes: GitHub would
# show the mention on the original's pages.
set -euo pipefail

original=bardesss/arr-mcp
label="original-release"
ours=$(jq -r .version package.json)
tag=$(gh api "repos/$original/releases/latest" --jq .tag_name)
[[ $tag =~ ^v([0-9]+\.[0-9]+\.[0-9]+)$ ]] || { echo "::error::unexpected release tag of the original: $tag"; exit 1; }
latest=${BASH_REMATCH[1]}

gh label create "$label" --repo "$GITHUB_REPOSITORY" --force --color 1d76db \
    --description "The original has a release this copy does not have" > /dev/null
open=$(gh issue list --repo "$GITHUB_REPOSITORY" --label "$label" --state open --json number --jq '.[0].number // empty')

# Up to date, or ahead: the newer of the two is ours
if [[ $(printf '%s\n%s\n' "$latest" "$ours" | sort -V | tail -n 1) == "$ours" ]]; then
    echo "this copy is at $ours, the original's latest release is $latest"
    [[ -z $open ]] || gh issue close "$open" --repo "$GITHUB_REPOSITORY" --comment "This copy is at $ours." > /dev/null
    exit 0
fi

title="The original has released arr-mcp $latest"
body="This copy is at $ours. The original's releases: https://github.com/$original/releases

To take $latest over, merge its tag \`$tag\` as [CONTRIBUTING.md](https://github.com/$GITHUB_REPOSITORY/blob/main/CONTRIBUTING.md#taking-over-a-new-version-of-the-original) describes, and merge the pull request with a merge commit."
if [[ -n $open ]]; then
    gh issue edit "$open" --repo "$GITHUB_REPOSITORY" --title "$title" --body "$body" > /dev/null
else
    gh issue create --repo "$GITHUB_REPOSITORY" --label "$label" --title "$title" --body "$body" > /dev/null
fi
echo "$title"
