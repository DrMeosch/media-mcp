#!/bin/bash
# Tests original-release.sh with a stand-in for gh.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/bin"
cat > "$work/bin/gh" <<'STUB'
#!/bin/bash
case "$1 $2" in
    'api '*) echo "$LATEST" ;;
    'issue list') echo "$OPEN" ;;
    'label create') ;;
    *) echo "$1 $2" >> "$CALLS" ;;
esac
STUB
chmod +x "$work/bin/gh"
echo '{"version": "2.11.1"}' > "$work/package.json"

run() { # <latest tag> <open issue>
    : > "$work/calls"
    (cd "$work" && PATH="$work/bin:$PATH" LATEST=$1 OPEN=$2 CALLS="$work/calls" GITHUB_REPOSITORY=o/r \
        "$here/original-release.sh" > /dev/null)
}
check() { # <latest tag> <open issue> <expected call or nothing>
    run "$1" "$2"
    [[ $(cat "$work/calls") == "$3" ]] || { echo "FAIL: $1 '$2': got '$(cat "$work/calls")', expected '$3'"; exit 1; }
}

check v2.11.1 '' ''
check v2.9.0 '' ''
check v2.11.1 7 'issue close'
check v2.12.0 '' 'issue create'
check v2.100.0 7 'issue edit'
check v3.0.0 '' 'issue create'
if run nightly '' 2> /dev/null; then
    echo "FAIL: an unexpected tag was accepted"
    exit 1
fi
echo "original-release: ok"
