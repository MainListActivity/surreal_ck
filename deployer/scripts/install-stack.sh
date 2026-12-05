check_binding "$binding"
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

if [[ ! -e "$state/installed" ]]; then
  stage_bundle_images
  check_file "$state/artifacts/web.tar.gz" "$web_digest"
  if [[ ! -d "$state/web" ]]; then
    stage=$(mktemp -d "$state/web.XXXXXX")
    trap 'rm -rf -- "$stage"' EXIT
    unpack_web "$stage"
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

wait_healthy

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
