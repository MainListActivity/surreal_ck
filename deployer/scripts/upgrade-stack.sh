check_binding "$binding"
receipt="$upgrade_dir/result.json"
if [[ -s "$receipt" ]]; then
  printf 'SCK_UPGRADE_V1 %s\n' "$(cat "$receipt")"
  exit 0
fi

# 给旧版本恢复和安全收尾留出时间。宿主机也按绝对 UTC 时间限制前向操作。
operation_end=$((window_end - 420))
if [[ -n "${release_expires:-}" ]] && (( release_expires < operation_end )); then
  operation_end="$release_expires"
fi
bounded() {
  local left
  left=$((operation_end - $(date +%s)))
  (( left > 3 )) || return 1
  timeout --kill-after=3s "$((left - 3))" "$@"
}
run_runtime() { bounded "$@"; }

previous="$upgrade_dir/previous"
probe="$state/upgrade-probe"
active="$state/upgrade-active"
status=refused reason=source_mismatch
old_images=null backup=null
stopping=false switching=false
work=""

rollback_images() {
  compose stop server surrealdb </dev/null >/dev/null 2>&1 || return 1
  if [[ -d "$previous/web" ]]; then
    if [[ -d "$state/web" ]]; then mv -T "$state/web" "$upgrade_dir/rejected-web" || return 1; fi
    mv -T "$previous/web" "$state/web" || return 1
  fi
  local name
  for name in compose.json image-ids.json config/license.json config/license-key.pem; do
    cp -- "$previous/$name" "$state/$name.tmp" && mv -T "$state/$name.tmp" "$state/$name" || return 1
  done
  local web_release_format="$current_web_format"
  if [[ -f "$previous/Caddyfile" ]]; then
    install -m 0644 "$previous/Caddyfile" "$state/Caddyfile.tmp" || return 1
    mv -T "$state/Caddyfile.tmp" "$state/Caddyfile" || return 1
  fi
  if [[ -f "$previous/web-runtime-format" ]]; then
    install -m 0600 "$previous/web-runtime-format" "$state/web-runtime-format.tmp" || return 1
    mv -T "$state/web-runtime-format.tmp" "$state/web-runtime-format" || return 1
  else
    rm -f -- "$state/web-runtime-format" || return 1
  fi
  compose_up --force-recreate </dev/null >/dev/null 2>&1 || return 1
  upgrade_health
}

upgrade_health() {
  local seconds
  seconds=$((operation_end - $(date +%s) - 10))
  (( seconds > 0 )) || return 1
  wait_healthy "$((seconds < 320 ? seconds : 320))"
}

finish_upgrade() {
  trap - EXIT
  rm -f -- "$probe/challenge.json"
  operation_end=$((window_end - 15))
  if [[ "$status" != upgraded && "$switching" == true ]]; then
    if [[ "$migration" == none ]] && within_window && rollback_images; then
      status=rolled_back
    else
      status=manual_confirmation
      if [[ "$migration" == none ]]; then reason=rollback_failed; fi
    fi
  elif [[ "$status" != upgraded && "$stopping" == true ]]; then
    if ! within_window || ! compose start surrealdb server </dev/null >/dev/null 2>&1 ||
      ! web_release_format="$current_web_format" upgrade_health; then
      status=manual_confirmation
    fi
  fi
  if [[ -n "$work" ]]; then rm -rf -- "$work"; fi
  jq -cn --arg status "$status" --arg reason "$reason" --argjson images "$old_images" --argjson backup "$backup" '
    {status: $status, reason: (if $reason == "" then null else $reason end), previousImages: $images, backup: $backup}
    | with_entries(select(.value != null))
  ' > "$receipt.tmp"
  mv -T "$receipt.tmp" "$receipt"
  if [[ "$status" != manual_confirmation && -e "$active" && "$(cat "$active")" == "$upgrade_id" ]]; then
    rm -- "$active"
  fi
  printf 'SCK_UPGRADE_V1 %s\n' "$(cat "$receipt")"
  exit 0
}

# 既有的未知切换只能由运营核对。此时不碰探针或活动标记。
if [[ -e "$active" ]]; then
  printf 'SCK_UPGRADE_V1 {"status":"manual_confirmation","reason":"interrupted"}\n'
  exit 0
fi
trap finish_upgrade EXIT

if [[ -n "${target_sequence:-}" ]]; then
  reason=downgrade
  current_sequence=${baseline_sequence:-0}
  if [[ -f "$state/release-sequence" ]]; then
    recorded_sequence=$(cat "$state/release-sequence")
    [[ "$recorded_sequence" =~ ^[1-9][0-9]{0,15}$ ]]
    if (( recorded_sequence > current_sequence )); then current_sequence="$recorded_sequence"; fi
  fi
  (( target_sequence > current_sequence ))
elif [[ -f "$state/release-sequence" ]]; then
  reason=release_invalid
  exit 1
fi
if [[ -n "${release_expires:-}" ]]; then
  reason=release_expired
  (( $(date +%s) < release_expires ))
fi
reason=source_mismatch
[[ "$(host_architecture)" == "$architecture" ]]
[[ "$(cat "$state/order")" == "$order_id" ]]
grep -Fxq "SELF_HOST_LICENSE_ID=$license_id" "$state/server.env"
grep -Fxq "OIDC_ISSUER=$oidc_issuer" "$state/server.env"
grep -Fxq "OIDC_CLIENT_ID=$oidc_client" "$state/server.env"
grep -Fxq "OIDC_AUDIENCE=$oidc_audience" "$state/server.env"
grep -Fxq "MEETING_SFU_APP_ORIGIN=https://$app_domain" "$state/server.env"
grep -Fxq "MEETING_SFU_SIGNAL_URL=https://$signal_domain" "$state/server.env"
if ! check_customer_tls >/dev/null 2>&1; then
  printf '%s\n' 'SCK_TLS_PREFLIGHT invalid_customer_certificate' >&2
  exit 1
fi
assert_existing_tls_mode
if [[ -n "$oidc_ca_digest" ]]; then
  check_file "$state/config/idp-ca.pem" "$oidc_ca_digest"
else
  [[ ! -e "$state/config/idp-ca.pem" ]]
fi
# 只把快照发往原安装登记的目的地。兼容已装主机的 02 定时任务。
grep -Fq -- "'$backup_destination'\"/sck-\$stamp.tar.cms\"" "$state/backup.sh"
source_images=$(jq -ce '
  {server,surrealdb,caddy,livekit,turn} | select(all(.[]; type == "string" and test("^sha256:[a-f0-9]{64}$")))
' "$state/image-ids.json")
old_images="$source_images"
[[ "$(jq -r .server <<<"$old_images")" == "$source_server" && "$(jq -r .surrealdb <<<"$old_images")" == "$source_surrealdb" ]]
compose_images_match
while read -r name image; do
  check_image "$image_namespace/$name:${image#sha256:}" "$image" || exit 1
done < <(jq -r 'to_entries[] | [.key,.value] | @tsv' <<< "$old_images")

reason=release_invalid
check_web_format_transition
reason=image_mismatch
stage_bundle_images
check_file "$artifact_dir/web.tar.gz" "$web_digest"
install -d -m 0700 "$previous/config" "$upgrade_dir/target-web" "$probe"
unpack_web "$upgrade_dir/target-web"
reason=release_invalid
prepare_web_documents "$upgrade_dir/target-web"
if [[ "${web_release_format:-1}" == 2 ]]; then
  # Only migrate an unmodified installer-owned Caddyfile. Preserve custom routing and the running old release.
  check_file "$state/Caddyfile" "$web_caddy_legacy_digest" || check_file "$state/Caddyfile" "$web_caddy_target_digest"
  printf '%s' "$web_caddy_target" | base64 --decode > "$upgrade_dir/target-Caddyfile"
  check_file "$upgrade_dir/target-Caddyfile" "$web_caddy_target_digest"
  cp -- "$state/Caddyfile" "$previous/Caddyfile"
fi
cp -t "$previous" -- "$state/compose.json" "$state/image-ids.json"
cp -t "$previous/config" -- "$state/config/license.json" "$state/config/license-key.pem"
if [[ -f "$state/web-runtime-format" ]]; then
  cp -p -- "$state/web-runtime-format" "$previous/web-runtime-format"
fi

reason=backup_unavailable
exec 7>"$state/backup.lock"
flock -x -n 7
work=$(mktemp -d "$state/upgrade-snapshot.XXXXXX")
bounded openssl x509 -in "$state/backup-recipient.pem" -checkend 0 -noout >/dev/null
[[ "$(date +%s)" -lt "$operation_end" ]]
if ! check_customer_tls >/dev/null 2>&1; then
  reason=source_mismatch
  printf '%s\n' 'SCK_TLS_PREFLIGHT invalid_customer_certificate' >&2
  exit 1
fi
printf '%s\n' "$upgrade_id" > "$active.tmp"
mv -T "$active.tmp" "$active"
stopping=true
compose stop server surrealdb </dev/null >/dev/null 2>&1
# RocksDB 的 CURRENT 须指向快照中的 manifest。停服窗口贯穿快照和切换。
rocks_manifest=$(cat "$state/rocksdb/CURRENT")
[[ "$rocks_manifest" =~ ^MANIFEST-[0-9]+$ && -s "$state/rocksdb/$rocks_manifest" ]]
snapshot=(rocksdb config Caddyfile compose.json server.env livekit.yaml turnserver.conf image-ids.json evidence web)
for metadata in release-sequence web-runtime-format container-runtime container-runtime.sh surrealdb-trust.pem; do
  if [[ -f "$state/$metadata" ]]; then snapshot+=("$metadata"); fi
done
bounded tar -C "$state" -cf "$work/snapshot.tar" "${snapshot[@]}"
bounded tar -C "$state" -df "$work/snapshot.tar" >/dev/null
bounded openssl cms -encrypt -binary -aes256 -in "$work/snapshot.tar" -out "$work/snapshot.tar.cms" -outform DER "$state/backup-recipient.pem"
bounded openssl cms -cmsout -inform DER -in "$work/snapshot.tar.cms" -noout >/dev/null
object="sck-upgrade-$upgrade_id.tar.cms"
hashed=$(bounded sha256sum "$work/snapshot.tar.cms")
read_hash=${hashed%% *}
bounded rclone --config "$state/backup-rclone.conf" copyto "$work/snapshot.tar.cms" "$backup_destination/$object" </dev/null >/dev/null
fetched=$(bounded rclone --config "$state/backup-rclone.conf" cat "$backup_destination/$object" </dev/null | bounded sha256sum)
[[ "${fetched%% *}" == "$read_hash" ]]
backup=$(jq -cn --arg object "$object" --arg digest "sha256:$read_hash" --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)"   '{object:$object, digest:$digest, verifiedAt:$at}')
printf '%s\n' "$backup" > "$upgrade_dir/backup.json"
rm -rf -- "$work"
work=""

reason=window_closed
(( $(date +%s) + 60 < operation_end ))
reason=activation_failed
switching=true
# 保留环境、数据卷、管理员和密钥。v2 只在认可的 Caddyfile 上切换私有 Web 路由。
jq --argjson images "$target_images" --arg prefix "$image_namespace" '
  reduce ($images | to_entries[]) as $image (.;
    .services[$image.key].image = ($prefix + "/" + $image.key + ":" + ($image.value | sub("^sha256:";""))))
  | .services.server.volumes |= (map(select(startswith("./upgrade-probe:/upgrade-probe") | not))
      + ["./upgrade-probe:/upgrade-probe" + (if $prefix == "localhost/sck-local" then ":Z" else "" end)])
' "$previous/compose.json" > "$state/compose.json.tmp"
mv -T "$state/compose.json.tmp" "$state/compose.json"
mv -T "$state/web" "$previous/web"
mv -T "$upgrade_dir/target-web" "$state/web"
if [[ "${web_release_format:-1}" == 2 ]]; then
  install -m 0644 "$upgrade_dir/target-Caddyfile" "$state/Caddyfile.tmp"
  mv -T "$state/Caddyfile.tmp" "$state/Caddyfile"
fi
write_target_release
rm -f -- "$probe/verified"
compose config --quiet </dev/null >/dev/null
compose_up --force-recreate </dev/null >/dev/null 2>&1
reason=health_failed
upgrade_health
reason=admin_login_failed
jq -cn --arg id "$upgrade_id" --argjson started "$(date +%s)" --argjson expires "$operation_end"   '{id:$id, started:$started, expires:$expires}' > "$probe/challenge.json.tmp"
mv -T "$probe/challenge.json.tmp" "$probe/challenge.json"
until [[ -f "$probe/verified" && "$(cat "$probe/verified")" == "$upgrade_id" ]]; do
  (( $(date +%s) < operation_end )) || exit 1
  sleep 2
done
if [[ -n "${target_sequence:-}" ]]; then
  printf '%s\n' "$target_sequence" > "$state/release-sequence.tmp"
fi
record_v2_web_format
if [[ -n "${target_sequence:-}" ]]; then
  mv -T "$state/release-sequence.tmp" "$state/release-sequence"
fi
status=upgraded reason=""
rm -f -- "$artifact_dir/"{web.tar.gz,server.tar,surrealdb.tar,caddy.tar,livekit.tar,turn.tar}
