#!/bin/bash
# Tests a built image: usage test/image/image-test.sh <image> <version>
# Starts it as a locked-down deployment does (same start command and limits) with a made-up token and keys. Works against a
# remote Docker host too: files are copied in, nothing is mounted or published.
set -euo pipefail

image=${1:?usage: image-test.sh <image> <version>}
version=${2:?usage: image-test.sh <image> <version>}
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
name=media-mcp-test-$$
token=made-up-token-for-the-image-test
work=$(mktemp -d)

cleanup() {
    docker rm -fv "$name" "$name-radarr" "$name-refused" > /dev/null 2>&1 || true
    docker network rm "$name" > /dev/null 2>&1 || true
    rm -rf "$work"
}
trap cleanup EXIT
fail() {
    echo "FAIL: $*" >&2
    docker logs --tail 50 "$name" >&2 || true
    exit 1
}

limits=(--memory 512m --memory-swap 512m --cpus 1 --pids-limit 128 --security-opt no-new-privileges:true
    --cap-drop ALL --cap-add CHOWN --cap-add SETGID --cap-add SETUID --tmpfs /tmp --volume /config)
start=(--entrypoint /bin/sh "$image" -c
    "grep -qx '  password_hash: disabled' /config/config.yaml && exec /usr/local/bin/docker-entrypoint.sh node dist/src/index.js")

# The image alone offers a setup page. The documented start command refuses to start without a locked configuration:
# its grep exits 2 on the missing file, before the program runs and writes to stdout
docker create --name "$name-refused" "${limits[@]}" "${start[@]}" > /dev/null
docker start "$name-refused" > /dev/null
status=$(timeout 30 docker wait "$name-refused") || fail "documented start command kept running without a locked configuration"
output=$(docker logs "$name-refused" 2> /dev/null)
[[ $status == 2 && -z $output ]] ||
    fail "documented start command did not refuse to start without a locked configuration (status $status): $output"
echo "documented start command refuses to start without a locked configuration: ok"

docker network create "$name" > /dev/null

mkdir "$work/stub"
cp "$here/radarr-stub.mjs" "$root/test/fixtures/radarr/movie.json" "$work/stub/"
chmod -R a+rX "$work/stub"
docker create --name "$name-radarr" --network "$name" --network-alias radarr --entrypoint node "$image" \
    /stub/radarr-stub.mjs > /dev/null
docker cp "$work/stub" "$name-radarr:/stub"
docker start "$name-radarr" > /dev/null

sed "s/@TOKEN_SHA256@/$(printf %s "$token" | sha256sum | cut -d' ' -f1)/" "$here/config.yaml" > "$work/config.yaml"
chmod 644 "$work/config.yaml"
docker create --name "$name" --network "$name" "${limits[@]}" \
    --env RADARR_API_KEY=made-up --env SONARR_API_KEY=made-up --env LIDARR_API_KEY=made-up \
    --env PROWLARR_API_KEY=made-up --env PLEX_TOKEN=made-up --env PODFETCH_API_KEY=made-up "${start[@]}" > /dev/null
docker cp "$work/config.yaml" "$name:/config/config.yaml"
docker start "$name" > /dev/null

for _ in $(seq 60); do
    docker exec "$name" wget -qO /dev/null http://localhost:6060/healthz 2> /dev/null && break
    [[ $(docker inspect --format '{{.State.Running}}' "$name") == true ]] || fail "stopped while starting"
    sleep 1
done

docker exec -i --env "TOKEN=$token" --env "VERSION=$version" "$name" node --input-type=module - < "$here/probe.mjs" ||
    fail "probe"

[[ $(docker inspect --format '{{.State.OOMKilled}} {{.RestartCount}} {{.State.Running}}' "$name") == 'false 0 true' ]] ||
    fail "did not survive the large library"
echo "peak memory: $(docker exec "$name" cat /sys/fs/cgroup/memory.peak 2> /dev/null || echo unknown) bytes of 536870912"

for file in LICENSE THIRD-PARTY.md; do
    docker cp "$name:/usr/share/doc/media-mcp/$file" "$work/$file"
    cmp "$work/$file" "$root/$file" || fail "$file in the image differs"
done
echo "licence and third-party list in the image: ok"
