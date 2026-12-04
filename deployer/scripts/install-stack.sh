check_binding "$binding"
compose() { docker compose --project-name sck-byoc --project-directory "$state" -f "$state/compose.json" "$@"; }
check_file() {
  printf '%s  %s\n' "${2#sha256:}" "$1" | sha256sum --check --status
}
check_image() {
  [[ "$(docker image inspect "$1" --format '{{.Id}}/{{.Os}}/{{.Architecture}}' 2>/dev/null)" == "$2/linux/$architecture" ]]
}
stage_image() {
  local name="$1" ref="$2" id="$3" archive="$4" tag="sck-local/$1:${3#sha256:}"
  if [[ -n "$archive" ]]; then
    # 传输哈希先验，加载后验证实现架构与配置 ID。
    check_file "$state/artifacts/$name.tar" "$archive"
    if ! check_image "$id" "$id"; then
      docker image load --input "$state/artifacts/$name.tar" >/dev/null
    fi
  else
    # Docker 按 manifest digest 拉取。此处核对仓库引用与实际镜像配置的绑定。
    if ! check_image "$ref" "$id"; then
      docker pull --platform "linux/$architecture" "$ref" >/dev/null
    fi
    check_image "$ref" "$id"
  fi
  check_image "$id" "$id"
  docker tag "$id" "$tag"
}

compose_images_match() {
  local name id container
  for name in server surrealdb caddy livekit turn; do
    id=$(jq -er --arg name "$name" '.[$name]' "$state/image-ids.json")
    container=$(compose ps -q "$name")
    [[ -n "$container" && "$(docker inspect --format '{{.Image}}' "$container")" == "$id" ]] || return 1
  done
}

if [[ ! -e "$state/installed" ]]; then
  stage_bundle_images
  check_file "$state/artifacts/web.tar.gz" "$web_digest"
  if [[ ! -d "$state/web" ]]; then
    stage=$(mktemp -d "$state/web.XXXXXX")
    trap 'rm -rf -- "$stage"' EXIT
    python3 - "$state/artifacts/web.tar.gz" "$stage" <<'PY'
import sys, tarfile
from pathlib import PurePosixPath

with tarfile.open(sys.argv[1], 'r:gz') as tar:
    for member in tar.getmembers():
        path = PurePosixPath(member.name)
        if path.is_absolute() or '..' in path.parts or not (member.isfile() or member.isdir()):
            raise ValueError('invalid web archive member')
    tar.extractall(sys.argv[2])
PY
    [[ -f "$stage/index.html" ]]
    mv -T "$stage" "$state/web"
    trap - EXIT
  fi
  install -d -m 0700 "$state/rocksdb" "$state/evidence" "$state/caddy-data" "$state/config"
  make_secret db-password
  make_secret publisher-key
  make_secret platform-key
  make_secret delivery-key
  make_secret sfu-key
  make_secret sfu-secret
  make_secret turn-secret
  make_secret roster-pepper
  make_secret evidence-key
  render_bundle_files
  compose config --quiet
  compose up -d --pull never --no-build >/dev/null 2>&1
fi

trust=()
if [[ "$tls_mode" == internal ]]; then
  ca="$state/caddy-data/caddy/pki/authorities/local/root.crt"
  trust=(--cacert "$ca")
fi
https() { curl -fsS --max-time 8 --resolve "$app_domain:443:127.0.0.1" "${trust[@]}" "$@"; }
healthy() {
  https "https://$app_domain/health" 2>/dev/null | jq -e '.status == "ok" and .surrealdb == "up"' >/dev/null
}
deadline=$((SECONDS + 320))
until healthy; do
  (( SECONDS < deadline )) || exit 1
  sleep 2
done
compose_images_match
https "https://$app_domain/" | cmp -s "$state/web/index.html" -

if [[ ! -e "$state/installed" ]]; then
  compose run --rm -T --no-deps server bun --no-env-file run src/self-host/bootstrap.ts >/dev/null 2>&1
  # header 经过 stdin，不进入 curl 参数、进程日志或报告。
  printf 'header = "Authorization: Bearer %s"\n' "$(cat "$state/hook-secret")" |
    https -K - -G --data-urlencode "subject=$admin_subject" "https://$app_domain/api/internal/idp/default-scope" |
    jq -e '.ac == "admin" and .can_create_workspace == false and (.db | test("^ws_[a-z0-9]+$"))' >/dev/null
  systemctl daemon-reload
  systemctl enable --now sck-byoc-backup.timer >/dev/null 2>&1
  touch "$state/installed"
  rm -f -- "$state/artifacts/web.tar.gz" "$state/artifacts/"{server,surrealdb,caddy,livekit,turn}.tar
fi
printf 'SCK_INSTALL_V1 healthy\n'
