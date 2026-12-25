#!/bin/bash
# Test of update-pin.sh against a made-up deployment checkout and a stand-in for gh.
set -euo pipefail

script=$(cd "$(dirname "$0")" && pwd)/update-pin.sh
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }

# GitHub's compare/<base>...<head> gives the status of head against base: $COMPARE for the deployed build aaaaaaa,
# $PENDING_COMPARE for the proposed build ccccccc, and no answer to any other request
mkdir "$work/bin"
cat > "$work/bin/gh" <<'EOF'
#!/bin/sh
case "$1 $2" in
  "api repos/example/example/compare/aaaaaaa...bbbbbbb") echo "$COMPARE" ;;
  "api repos/example/example/compare/ccccccc...bbbbbbb") echo "$PENDING_COMPARE" ;;
  *) exit 1 ;;
esac
EOF
chmod +x "$work/bin/gh"

image=ghcr.io/drmeosch/media-mcp
reference=$image:2.12.0-bbbbbbb@sha256:$(printf 'b%.0s' {1..64})
old=$image:2.11.1-aaaaaaa@sha256:$(printf 'a%.0s' {1..64})
file=$work/repo/stack/compose.yml
# Another image and a mention of this one, which must never change
other=$work/repo/other.yml
git init -q "$work/repo"
mkdir -p "$work/repo/stack"
printf '    image: ghcr.io/example/other:1.0.0\n    # see %s\n' "$old" > "$other"
untouched=$(cat "$other")

write() { # image-line
  printf 'services:\n  arr-mcp:\n    image: %s\n' "$1" > "$file"
  git -C "$work/repo" add -A
}
run() { # image-line compare-status [pending-ref pending-status]; prints the output, keeps the exit status
  write "$1"
  PATH=$work/bin:$PATH COMPARE=$2 PENDING_COMPARE=${4:-} GITHUB_REPOSITORY=example/example \
    "$script" "$work/repo" "$reference" "${3:-}" 2>&1
}
pinned() { sed -n 's/^    image: //p' "$file"; }
quiet() { [[ $1 != *.yml* ]] || fail "the output names a file of the checkout: $1"; }

out=$(run "$old" ahead) || fail "a newer build was refused: $out"
quiet "$out"
[[ $(pinned) == "$reference" ]] || fail "a newer build was not set: $(pinned)"
[[ $(cat "$other") == "$untouched" ]] || fail "another file changed"

for status in behind identical; do
  out=$(run "$old" "$status") || fail "$status is an error: $out"
  quiet "$out"
  [[ $(pinned) == "$old" ]] || fail "the reference changed although the status is $status"
done

out=$(run "$old" diverged) && fail "diverged builds were accepted"
quiet "$out"

write "$image:2.11.1-ccccccc@sha256:$(printf 'c%.0s' {1..64})"
git -C "$work/repo" -c user.name=test -c user.email=test@example.com commit -qm pending
git -C "$work/repo" tag pending

out=$(run "$old" ahead pending behind) || fail "a newer pending build is an error: $out"
quiet "$out"
[[ $(pinned) == "$old" ]] || fail "an older build replaces the pending one"

for status in ahead identical; do
  out=$(run "$old" ahead pending "$status") || fail "pending $status is an error: $out"
  quiet "$out"
  [[ $(pinned) == "$reference" ]] || fail "the build was not set although the pending status is $status"
done

out=$(run "ghcr.io/bardesss/arr-mcp:2.7.4@sha256:$(printf 'd%.0s' {1..64})" ahead) ||
  fail "the original's image is an error: $out"
[[ $out == *::notice::* ]] || fail "the missing first switch is not announced: $out"
[[ $(pinned) == ghcr.io/bardesss/* ]] || fail "the first switch was made automatically"

out=$(run "$image:latest" ahead) && fail "an unpinned image line was accepted"
quiet "$out"
echo "ok: update-pin.sh"
