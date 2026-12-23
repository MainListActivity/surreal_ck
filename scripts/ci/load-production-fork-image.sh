#!/usr/bin/env bash
# Load the checked OCI mirror into the ephemeral GitHub Actions runner registry only.
set -euo pipefail
[[ "${GITHUB_ACTIONS:-}" == true ]] || { echo "This registry fixture is only for GitHub Actions." >&2; exit 1; }
: "${GITHUB_OUTPUT:?missing GitHub Actions step output file}"
here="$(cd "$(dirname "$0")" && pwd)"
verify=(python3 -B "$here/production-fork.py")
work="$(mktemp -d)"
probe_container=""
cleanup() {
  if [[ -n "$probe_container" ]]; then docker rm -v "$probe_container" >/dev/null 2>&1 || true; fi
  rm -rf "$work"
}
trap cleanup EXIT
digest="$("${verify[@]}" get image_index_digest)"
commit="$("${verify[@]}" get commit)"
"${verify[@]}" fetch-oci "$work/native-quota-image.oci.tar"
registry_name="native-quota-ci-registry"
registry_port=5599
docker rm -f "$registry_name" >/dev/null 2>&1 || true
docker run -d --name "$registry_name" -p "127.0.0.1:${registry_port}:5000" \
  mirror.gcr.io/library/registry@sha256:a3d8aaa63ed8681a604f1dea0aa03f100d5895b6a58ace528858a7b332415373 >/dev/null
for i in $(seq 1 20); do
  if curl -fsS --max-time 2 "http://127.0.0.1:${registry_port}/v2/" >/dev/null 2>&1; then break; fi
  if [ "$i" = 20 ]; then echo "::error::本地临时 registry 未就绪" >&2; exit 1; fi
  sleep 1
done
local_repo="127.0.0.1:${registry_port}/native-quota"
skopeo copy --multi-arch all --preserve-digests --dest-no-creds --dest-tls-verify=false \
  "oci-archive:$work/native-quota-image.oci.tar" "docker://$local_repo:ci-${commit:0:12}"
# Pull by content digest, never fall back to the tag that was used to seed the registry.
local_image="$local_repo@$digest"
docker pull --platform linux/amd64 "$local_image"
docker image inspect "$local_image" --format '{{range .RepoDigests}}{{println .}}{{end}}' | grep -Fx "$local_image" >/dev/null
test "$(docker image inspect "$local_image" --format '{{.Os}}/{{.Architecture}}')" = linux/amd64
test "$(docker image inspect "$local_image" --format '{{index .Config.Labels "org.opencontainers.image.revision"}}')" = "$commit"
# Inspect the actual loaded image before starting it. Its amd64 ELF must match the CLI mirror.
probe_container="$(docker create --platform linux/amd64 --network none "$local_image" version)"
docker cp "$probe_container:/surreal" "$work/surreal"
"${verify[@]}" verify-binary "$work/surreal" --checksum-only
docker run --rm --platform linux/amd64 --network none "$local_image" version | "${verify[@]}" verify-version
printf 'local_image=%s\n' "$local_image" >> "$GITHUB_OUTPUT"
