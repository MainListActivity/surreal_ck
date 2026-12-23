# An installed stack must keep its existing certificate mode. Upgrade and
# installation retry aren't paths for switching certificate policy.
assert_existing_tls_mode() {
  local provided='  tls /etc/sck/customer-tls/current/fullchain.pem /etc/sck/customer-tls/current/privkey.pem'
  if [[ "$tls_mode" == internal ]]; then
    grep -Fxq '  tls internal' "$state/Caddyfile" && ! grep -Fxq "$provided" "$state/Caddyfile"
  elif [[ "$tls_mode" == provided ]]; then
    [[ "$(grep -Fxc "$provided" "$state/Caddyfile")" == 2 ]] &&
      ! grep -Fxq '  tls internal' "$state/Caddyfile" &&
      jq -e --arg dir "$tls_provided_dir" '
        .services.caddy.volumes |
          any(. == ($dir + ":/etc/sck/customer-tls:ro") or . == ($dir + ":/etc/sck/customer-tls:ro,Z"))
      ' "$state/compose.json" >/dev/null
  else
    [[ "$tls_mode" == public ]] && ! grep -Fxq '  tls internal' "$state/Caddyfile" &&
      ! grep -Fxq "$provided" "$state/Caddyfile"
  fi
}


artifact_dir="${artifact_dir:-$state/artifacts}"
check_file() {
  printf '%s  %s\n' "${2#sha256:}" "$1" | sha256sum --check --status
}
check_image() {
  local ref="$1" actual id os arch format='{{.Id}}/{{.Os}}/{{.Architecture}}'
  if [[ "$container_runtime" == podman ]]; then
    if [[ "$ref" == sha256:* ]]; then ref="${ref#sha256:}"; fi
    format='{{.ID}}/{{.Os}}/{{.Architecture}}'
  fi
  actual=$(engine image inspect "$ref" --format "$format" 2>/dev/null) || return 1
  IFS=/ read -r id os arch <<< "$actual"
  [[ "$(engine_image_id "$id")" == "$2" && "$os" == linux && "$arch" == "$architecture" ]]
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
  local name="$1" ref="$2" id="$3" archive="$4" tag="$image_namespace/$1:${3#sha256:}"
  if [[ -n "$archive" ]]; then
    # 传输哈希先验，再核对归档绑定的配置 digest；加载后验证实际镜像 ID 与架构。
    if ! check_image "$id" "$id"; then
      check_file "$artifact_dir/$name.tar" "$archive" || return 1
      archive_config "$artifact_dir/$name.tar" "$id" || return 1
      engine load --input "$artifact_dir/$name.tar" >/dev/null || return 1
    fi
  else
    # Docker 按 manifest digest 拉取。此处核对仓库引用与实际镜像配置的绑定。
    if ! check_image "$ref" "$id"; then
      engine pull --platform "linux/$architecture" "$ref" >/dev/null || return 1
    fi
    check_image "$ref" "$id" || return 1
  fi
  check_image "$id" "$id" || return 1
  if [[ "$container_runtime" == podman ]]; then id="${id#sha256:}"; fi
  engine tag "$id" "$tag"
}

compose_images_match() {
  local name id container image
  for name in server surrealdb caddy livekit turn; do
    id=$(jq -er --arg name "$name" '.[$name]' "$state/image-ids.json") || return 1
    container=$(compose ps -q "$name") || return 1
    [[ -n "$container" ]] || return 1
    image=$(engine inspect --format '{{.Image}}' "$container") || return 1
    [[ "$(engine_image_id "$image")" == "$id" ]] || return 1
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

# The offer supplies a signed target format, not the source's Web format. Use
# installer-owned state (or the known generated v2 Caddyfile), never page HTML.
check_web_format_transition() {
  current_web_format=1
  local marker="$state/web-runtime-format"
  if [[ -e "$marker" || -L "$marker" ]]; then
    [[ -f "$marker" && ! -L "$marker" && "$(cat "$marker")" == 2 ]] || return 1
    current_web_format=2
  elif [[ -n "${web_caddy_target_digest:-}" && -f "$state/Caddyfile" ]] &&
    check_file "$state/Caddyfile" "$web_caddy_target_digest"; then
    current_web_format=2
  fi
  [[ "$current_web_format" != 2 || "${web_release_format:-1}" == 2 ]]
}

record_v2_web_format() {
  [[ "${web_release_format:-1}" == 2 ]] || return 0
  local marker
  marker=$(mktemp "$state/.web-runtime-format.XXXXXX") || return 1
  if ! printf '2\n' > "$marker" || ! mv -T "$marker" "$state/web-runtime-format"; then
    rm -f -- "$marker"
    return 1
  fi
}

# The signed archive is verified by the caller. Only its extracted stage is personalized.
prepare_web_documents() {
  python3 - "$1" "${web_release_format:-1}" "${web_runtime_block:-}" "${2:-render}" <<'PYWEB' || return 1
import base64, re, sys
from pathlib import Path

root, fmt, encoded, action = Path(sys.argv[1]), *sys.argv[2:]
entries = ("index.html", "claims-start.html", "auth/embed.html")
tag = '<script id="sck-runtime-config" type="application/json">'
neutral = tag + 'null</script>'
provider = re.compile(r'<a\b[^>]*\bdata-sck-provider-link="status"[^>]*>.*?</a>', re.DOTALL)
config_id = re.compile(r"""\bid\s*=\s*(?:"sck-runtime-config"|'sck-runtime-config'|sck-runtime-config(?=[\s>]))""")

def require(ok):
    if not ok:
        raise ValueError("invalid self-host web archive or rendered configuration")

if fmt == "1":
    require(not any(neutral.encode() in (root / name).read_bytes() for name in entries if (root / name).is_file()))
elif fmt == "2":
    block = base64.b64decode(encoded, validate=True).decode("utf-8")
    require(block.startswith(tag) and block.endswith("</script>"))
    rendered = []
    for name in entries:
        file = root / name
        require(file.is_file() and not file.is_symlink())
        html = file.read_bytes().decode("utf-8")
        require(len(config_id.findall(html)) == 1)
        if action == "verify":
            require(html.count(block) == 1 and 'data-sck-provider-link=' not in html)
            continue
        require(action == "render" and html.count(neutral) == 1)
        html, removed = provider.subn("", html)
        require(removed == (0 if name == "auth/embed.html" else 1) and 'data-sck-provider-link=' not in html)
        rendered.append((file, html.replace(neutral, block)))
    for file, html in rendered:
        file.write_bytes(html.encode("utf-8"))
else:
    require(False)
PYWEB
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
  https "https://$app_domain/" 2>/dev/null | cmp -s "$state/web/index.html" - || return 1
  if [[ "${web_release_format:-1}" == 2 ]]; then
    https "https://$app_domain/claims/check/check" 2>/dev/null | cmp -s "$state/web/claims-start.html" - || return 1
    https "https://$app_domain/auth/embed" 2>/dev/null | cmp -s "$state/web/auth/embed.html" - || return 1
  fi
}
