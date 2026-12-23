reject_host() { printf 'SCK_HOST_V1 reject %s\n' "$1"; exit 0; }
detect_host_platform || reject_host os
[[ "$host_runtime" == "$expected_runtime" && "$(host_architecture)" == "$expected_arch" ]] || reject_host platform
if [[ -f "$state/container-runtime" ]]; then
  [[ "$(cat "$state/container-runtime")" == "$host_runtime" ]] || reject_host platform
elif [[ -f "$state/installed" && "$host_runtime" != docker ]]; then
  reject_host platform
fi
# Stable instance identity does not permit changing addresses in this release.
# Check the already backed-up public server configuration on re-entry without reading secrets.
if [[ -n "${expected_install_app_origin:-}" && ( -e "$state/installed" || -e "$state/server.env" ) ]]; then
  [[ -f "$state/server.env" && ! -L "$state/server.env" ]] || reject_host installation-addresses
  for field in "MEETING_SFU_APP_ORIGIN=$expected_install_app_origin" "MEETING_SFU_SIGNAL_URL=$expected_install_signal_origin" \
    "OIDC_ISSUER=$expected_install_oidc_issuer" "OIDC_CLIENT_ID=$expected_install_oidc_client" "OIDC_AUDIENCE=$expected_install_oidc_audience"; do
    grep -Fxq "$field" "$state/server.env" || reject_host installation-addresses
  done
fi
check_claims_turnstile() {
  local dir="$1" parent owner mode key details
  for parent in "$(dirname -- "$dir")" "$dir"; do
    [[ -d "$parent" && ! -L "$parent" ]] || return 1
    details=$(stat -c '%u %a' -- "$parent") || return 1
    read -r owner mode <<< "$details"
    [[ "$owner" == 0 && "$mode" =~ ^[0-7]{3,4}$ ]] && (( (8#$mode & 022) == 0 )) || return 1
  done
  for key in "$dir/sitekey" "$dir/secret"; do
    [[ -f "$key" && ! -L "$key" ]] || return 1
    details=$(stat -c '%u:%a:%h' -- "$key") || return 1
    [[ "$details" == 0:400:1 || "$details" == 0:600:1 ]] || return 1
    [[ "$(stat -c '%s' -- "$key")" -le 257 ]] || return 1
    # The key never travels in an argument, shell variable, stdout, or SSH result.
    LC_ALL=C awk -v max="$([[ "$key" == "$dir/sitekey" ]] && printf 32 || printf 256)" '
      NR != 1 || length($0) < 16 || length($0) > max || $0 ~ /[^A-Za-z0-9_-]/ { exit 1 }
      length($0) >= 22 && tolower($0) ~ /^[123]x0+(aa|ab|bb|ff)$/ { exit 1 }
      END { if (NR != 1) exit 1 }
    ' "$key" >/dev/null 2>&1 || return 1
  done
  LC_ALL=C awk 'NR == 1 { sitekey=$0 } NR == 2 && $0 == sitekey { exit 1 }' \
    "$dir/sitekey" "$dir/secret" >/dev/null 2>&1
}
if [[ -n "${claims_turnstile_dir:-}" ]]; then
  check_claims_turnstile "$claims_turnstile_dir" || reject_host claims-turnstile
fi

bind_order "$order_id"
if [[ -e "$state/binding" ]]; then
  check_binding "$binding"
else
  printf '%s\n' "$binding" > "$state/binding.tmp"
  mv -T "$state/binding.tmp" "$state/binding"
fi

if [[ -e "$state/installed" ]]; then
  printf 'SCK_HOST_V1 installed\n'
  exit 0
fi

prepare_docker() {
  case "$host_os:$host_version:$host_codename" in
    ubuntu:22.04:jammy|ubuntu:24.04:noble|debian:12:bookworm) ;;
    *) reject_host os ;;
  esac
  export DEBIAN_FRONTEND=noninteractive
  apt() { apt-get -o DPkg::Lock::Timeout=120 "$@" >/dev/null 2>&1; }
  if ! command -v docker >/dev/null || ! docker compose version >/dev/null 2>&1; then
    apt update
    apt install -y --no-install-recommends ca-certificates curl gnupg
    mirror=https://download.docker.com
    if [[ "$region" == cn ]]; then mirror=https://mirrors.aliyun.com/docker-ce; fi
    install -d -m 0755 /etc/apt/keyrings
    curl -fsSL --retry 3 "$mirror/linux/$host_os/gpg" -o "$state/docker.asc"
    fingerprint=$(gpg --batch --show-keys --with-colons "$state/docker.asc" 2>/dev/null | awk -F: '$1 == "fpr" { print $10; exit }')
    [[ "$fingerprint" == 9DC858229FC7DD38854AE2D88D81803C0EBFCD88 ]]
    install -m 0644 "$state/docker.asc" /etc/apt/keyrings/sck-docker.asc
    printf 'deb [arch=%s signed-by=/etc/apt/keyrings/sck-docker.asc] %s/linux/%s %s stable\n' \
      "$expected_arch" "$mirror" "$host_os" "$host_codename" > /etc/apt/sources.list.d/sck-docker.list
    # 经典镜像存储下 image ID 等于配置 digest，装载核验依赖这一点。
    install -d -m 0755 /etc/docker
    [[ -e /etc/docker/daemon.json ]] || printf '{"features":{"containerd-snapshotter":false}}\n' > /etc/docker/daemon.json
    apt update
    apt install -y --no-install-recommends docker-ce docker-ce-cli containerd.io docker-compose-plugin
  fi
  if ! command -v rclone >/dev/null || ! command -v jq >/dev/null || ! command -v curl >/dev/null; then
    apt update
    apt install -y --no-install-recommends rclone jq curl openssl python3
  fi
  systemctl enable --now docker >/dev/null 2>&1
  docker info --format '{{.ServerVersion}}' >/dev/null
  # 既有 Docker 使用 containerd 镜像存储时 image ID 不是配置 digest，拒绝而不改动客户现有引擎。
  [[ "$(docker info --format '{{json .DriverStatus}}')" != *io.containerd.snapshotter* ]] || reject_host containerd-store
}

install_compose_provider() {
  local key="$state/docker-rpm.asc" package="$state/docker-compose.rpm" fingerprint
  local repo=https://download.docker.com/linux/rhel
  curl -fsSL --retry 3 "$repo/gpg" -o "$key" || return 1
  fingerprint=$(gpg --batch --no-options --homedir "$state" --show-keys --with-colons "$key" 2>/dev/null |
    awk -F: '$1 == "pub" { primary = 1 } $1 == "fpr" && primary { print $10; primary = 0 }') || return 1
  [[ "$fingerprint" == 060A61C51B558A7F742B77AAC52FEB6B621E9F35 ]] || return 1
  rpmkeys --import "$key" || return 1
  local rpm_arch
  rpm_arch=$(uname -m)
  curl -fsSL --retry 3 "$repo/9/$rpm_arch/stable/Packages/docker-compose-plugin-2.40.3-1.el9.$rpm_arch.rpm" -o "$package" || return 1
  dnf -y --setopt=localpkg_gpgcheck=1 install "$package" </dev/null >/dev/null 2>&1 || return 1
  rm -f -- "$key" "$package"
}

prepare_podman() {
  # 撤销临时 SSH 公钥前要用 cmp 核对 authorized_keys。
  local packages=(podman firewalld container-selinux age rclone jq openssl python3 tar util-linux ca-certificates gnupg2 diffutils)
  if ! command -v curl >/dev/null; then packages+=(curl); fi
  if ! rpm -q "${packages[@]}" >/dev/null 2>&1; then
    if [[ "$host_os" != rhel ]] && ! rpm -q epel-release >/dev/null 2>&1; then
      dnf -y install epel-release </dev/null >/dev/null 2>&1 || reject_host rpm-repositories
    fi
    dnf -y install "${packages[@]}" </dev/null >/dev/null 2>&1 || reject_host rpm-repositories
  fi
  if [[ ! -x /usr/libexec/docker/cli-plugins/docker-compose ]]; then
    install_compose_provider || reject_host compose-provider
  fi
  /usr/libexec/docker/cli-plugins/docker-compose version >/dev/null 2>&1 || reject_host compose-provider
  systemctl enable --now firewalld.service podman.socket >/dev/null 2>&1 || reject_host podman-services
  systemctl enable podman-restart.service >/dev/null 2>&1 || reject_host podman-services
  podman --url unix:///run/podman/podman.sock info >/dev/null 2>&1 || reject_host podman-services
  firewall-cmd --state >/dev/null || reject_host podman-services
}

case "$host_runtime" in
  docker) prepare_docker ;;
  podman) prepare_podman ;;
esac
if [[ ! -f "$state/container-runtime" ]]; then
  printf '%s\n' "$host_runtime" > "$state/container-runtime.tmp"
  mv -T "$state/container-runtime.tmp" "$state/container-runtime"
fi
install -d -m 0700 "$state/artifacts"
if [[ "$generate_hook_secret" == 1 ]]; then make_secret hook-secret; fi
printf 'SCK_HOST_V1 prepared\n'
