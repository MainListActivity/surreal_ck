artifact_dir="${artifact_dir:-$state/artifacts}"
compose() { docker compose --project-name sck-byoc --project-directory "$state" -f "$state/compose.json" "$@"; }
check_file() {
  printf '%s  %s\n' "${2#sha256:}" "$1" | sha256sum --check --status
}
check_image() {
  [[ "$(docker image inspect "$1" --format '{{.Id}}/{{.Os}}/{{.Architecture}}' 2>/dev/null)" == "$2/linux/$architecture" ]]
}
archive_config() {
  # docker save 归档内 manifest.json 必须恰好一个镜像且配置 blob 为预期 digest。
  python3 - "$1" "$2" <<'PY'
import json, sys, tarfile
with tarfile.open(sys.argv[1]) as tar:
    manifest = json.load(tar.extractfile('manifest.json'))
    expected = 'blobs/sha256/' + sys.argv[2].removeprefix('sha256:')
    if len(manifest) != 1 or manifest[0].get('Config') != expected or expected not in tar.getnames():
        raise SystemExit(1)
PY
}
stage_image() {
  local name="$1" ref="$2" id="$3" archive="$4" tag="sck-local/$1:${3#sha256:}"
  if [[ -n "$archive" ]]; then
    # 传输哈希先验，再核对归档绑定的配置 digest；加载后验证实际镜像 ID 与架构。
    if ! check_image "$id" "$id"; then
      check_file "$artifact_dir/$name.tar" "$archive" || return 1
      archive_config "$artifact_dir/$name.tar" "$id" || return 1
      docker image load --input "$artifact_dir/$name.tar" >/dev/null || return 1
    fi
  else
    # Docker 按 manifest digest 拉取。此处核对仓库引用与实际镜像配置的绑定。
    if ! check_image "$ref" "$id"; then
      docker pull --platform "linux/$architecture" "$ref" >/dev/null || return 1
    fi
    check_image "$ref" "$id" || return 1
  fi
  check_image "$id" "$id" || return 1
  docker tag "$id" "$tag"
}

compose_images_match() {
  local name id container
  for name in server surrealdb caddy livekit turn; do
    id=$(jq -er --arg name "$name" '.[$name]' "$state/image-ids.json") || return 1
    container=$(compose ps -q "$name") || return 1
    [[ -n "$container" && "$(docker inspect --format '{{.Image}}' "$container")" == "$id" ]] || return 1
  done
}

unpack_web() {
  python3 - "$artifact_dir/web.tar.gz" "$1" <<'PY' || return 1
import sys, tarfile
from pathlib import PurePosixPath

with tarfile.open(sys.argv[1], 'r:gz') as tar:
    for member in tar.getmembers():
        path = PurePosixPath(member.name)
        if path.is_absolute() or '..' in path.parts or not (member.isfile() or member.isdir()):
            raise ValueError('invalid web archive member')
    tar.extractall(sys.argv[2])
PY
  [[ -f "$1/index.html" ]]
}

trust=()
if [[ "$tls_mode" == internal ]]; then
  ca="$state/caddy-data/caddy/pki/authorities/local/root.crt"
  trust=(--cacert "$ca")
fi
https() { curl -fsS --max-time 8 --resolve "$app_domain:443:127.0.0.1" "${trust[@]}" "$@"; }
healthy() {
  https "https://$app_domain/health" 2>/dev/null | jq -e '.status == "ok" and .surrealdb == "up"' >/dev/null
}
wait_healthy() {
  local deadline=$((SECONDS + ${1:-320}))
  until healthy; do
    (( SECONDS < deadline )) || return 1
    sleep 2
  done
  compose_images_match || return 1
  https "https://$app_domain/" 2>/dev/null | cmp -s "$state/web/index.html" -
}
