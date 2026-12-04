check_binding "$binding"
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
      check_file "$state/artifacts/$name.tar" "$archive"
      archive_config "$state/artifacts/$name.tar" "$id"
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

render_secret_files() {
  local key
  printf 'SURREAL_USER=root\nSURREAL_PASS=%s\n' "$(cat "$state/db-password")" > "$state/surrealdb.env"
  {
    printf 'SURREAL_ROOT_PASS=%s\n' "$(cat "$state/db-password")"
    printf 'CONTENT_PUBLISHER_SECRET=%s\n' "$(cat "$state/publisher-key")"
    printf 'PLATFORM_SECRET_KEY=%s\n' "$(cat "$state/platform-key")"
    printf 'AI_DELIVERY_KEY=%s\n' "$(cat "$state/delivery-key")"
    printf 'MEETING_SFU_SECRET=%s\n' "$(cat "$state/sfu-secret")"
    printf 'TURN_SHARED_SECRET=%s\n' "$(cat "$state/turn-secret")"
    printf 'MEETING_ROSTER_PEPPER=%s\n' "$(cat "$state/roster-pepper")"
    printf 'MEETING_EVIDENCE_MASTER_KEY=%s\n' "$(cat "$state/evidence-key")"
    printf 'IDP_HOOK_SECRET=%s\n' "$(cat "$state/hook-secret")"
    printf 'OIDC_CLIENT_SECRET=%s\n' "$(cat "$state/oidc-client-secret")"
  } > "$state/server-secrets.env"
  printf 'LIVEKIT_KEYS=sck-byoc-sfu: %s\n' "$(cat "$state/sfu-secret")" > "$state/livekit.env"
  { cat "$state/turnserver.base.conf"; printf 'static-auth-secret=%s\n' "$(cat "$state/turn-secret")"; } > "$state/turnserver.conf"
  # 容器内非 root 进程只需读取各自配置；目录本身仍为 0700。
  chmod 0644 "$state/livekit.yaml" "$state/turnserver.conf" "$state/Caddyfile"
  if [[ -f "$state/config/idp-ca.pem" ]]; then
    cat /etc/ssl/certs/ca-certificates.crt "$state/config/idp-ca.pem" > "$state/config/surrealdb-trust.pem"
  fi
  for key in sck-byoc-backup.service sck-byoc-backup.timer; do
    install -m 0644 "$state/$key" "/etc/systemd/system/$key"
  done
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
  make_secret sfu-secret
  make_secret turn-secret
  make_secret roster-pepper
  make_secret evidence-key
  render_bundle_files
  compose config --quiet
  compose up -d --pull never --no-build </dev/null >/dev/null 2>&1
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
  # 脚本经 stdin 送达远端 bash：子命令不得读取 stdin，否则会吞掉脚本剩余部分。
  compose run --rm -T --no-deps server bun --no-env-file run src/self-host/bootstrap.ts </dev/null >/dev/null 2>&1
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
