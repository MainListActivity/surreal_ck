check_binding "$binding"
[[ "$container_runtime" == "$expected_runtime" && "$(host_architecture)" == "$architecture" ]]
check_web_format_transition
if [[ "$tls_mode" == provided ]] && ! (
  if [[ -e "$state/installed" ]]; then check_customer_tls; else initialize_customer_tls; fi
) >/dev/null 2>&1; then
  printf '%s\n' 'SCK_TLS_PREFLIGHT invalid_customer_certificate' >&2
  exit 1
fi

if [[ -e "$state/installed" ]]; then
  assert_existing_tls_mode
fi

configure_app_firewall() {
  [[ "$container_runtime" == podman ]] || return 0
  local zone port scope
  zone=$(firewall-cmd --get-default-zone)
  local ports
  read -ra ports <<< "$firewall_ports"
  for port in "${ports[@]}"; do
    for scope in permanent runtime; do
      local args=(--zone="$zone")
      if [[ "$scope" == permanent ]]; then args+=(--permanent); fi
      firewall-cmd "${args[@]}" --query-port="$port" >/dev/null ||
        firewall-cmd "${args[@]}" --add-port="$port" >/dev/null
    done
  done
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
    if [[ "$container_runtime" == podman ]]; then
      cat /etc/pki/tls/certs/ca-bundle.crt "$state/config/idp-ca.pem" > "$state/surrealdb-trust.pem"
    else
      cat /etc/ssl/certs/ca-certificates.crt "$state/config/idp-ca.pem" > "$state/config/surrealdb-trust.pem"
    fi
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
    prepare_web_documents "$stage"
    mv -T "$stage" "$state/web"
    trap - EXIT
  else
    prepare_web_documents "$state/web" verify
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
  configure_app_firewall
  compose_up </dev/null >/dev/null 2>&1
fi

wait_healthy

if [[ ! -e "$state/installed" ]]; then
  # 脚本经 stdin 送达远端 bash：子命令不得读取 stdin，否则会吞掉脚本剩余部分。
  if [[ "$container_runtime" == podman ]]; then
    # 在已通过健康检查的容器内初始化，保持 :Z 私有卷的标签。
    engine exec "$(compose ps -q server)" bun --no-env-file run src/self-host/bootstrap.ts </dev/null >/dev/null 2>&1
  else
    compose run --rm -T --no-deps server bun --no-env-file run src/self-host/bootstrap.ts </dev/null >/dev/null 2>&1
  fi
  # header 经过 stdin，不进入 curl 参数、进程日志或报告。
  printf 'header = "Authorization: Bearer %s"\n' "$(cat "$state/hook-secret")" |
    https -K - -G --data-urlencode "subject=$admin_subject" "https://$app_domain/api/internal/idp/default-scope" |
    jq -e '.ac == "admin" and .can_create_workspace == false and (.db | test("^ws_[a-z0-9]+$"))' >/dev/null
  systemctl daemon-reload
  systemctl enable --now sck-byoc-backup.timer >/dev/null 2>&1
  record_v2_web_format
  touch "$state/installed"
  rm -f -- "$state/artifacts/web.tar.gz" "$state/artifacts/"{server,surrealdb,caddy,livekit,turn}.tar
fi
if [[ "$tls_mode" == provided ]]; then
  install_customer_tls_management
fi
printf 'SCK_INSTALL_V1 healthy\n'
