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

source /etc/os-release
case "$ID:$VERSION_ID:$VERSION_CODENAME" in
  ubuntu:22.04:jammy|ubuntu:24.04:noble|debian:12:bookworm) ;;
  *) exit 1 ;;
esac

export DEBIAN_FRONTEND=noninteractive
apt() { apt-get -o DPkg::Lock::Timeout=120 "$@" >/dev/null 2>&1; }
if ! command -v docker >/dev/null || ! docker compose version >/dev/null 2>&1; then
  apt update
  apt install -y --no-install-recommends ca-certificates curl gnupg
  mirror=https://download.docker.com
  if [[ "$region" == cn ]]; then mirror=https://mirrors.aliyun.com/docker-ce; fi
  install -d -m 0755 /etc/apt/keyrings
  curl -fsSL --retry 3 "$mirror/linux/$ID/gpg" -o "$state/docker.asc"
  fingerprint=$(gpg --batch --show-keys --with-colons "$state/docker.asc" 2>/dev/null | awk -F: '$1 == "fpr" { print $10; exit }')
  [[ "$fingerprint" == 9DC858229FC7DD38854AE2D88D81803C0EBFCD88 ]]
  install -m 0644 "$state/docker.asc" /etc/apt/keyrings/sck-docker.asc
  printf 'deb [arch=%s signed-by=/etc/apt/keyrings/sck-docker.asc] %s/linux/%s %s stable\n' \
    "$(dpkg --print-architecture)" "$mirror" "$ID" "$VERSION_CODENAME" > /etc/apt/sources.list.d/sck-docker.list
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
[[ "$(docker info --format '{{json .DriverStatus}}')" != *io.containerd.snapshotter* ]] || { printf 'SCK_HOST_V1 reject containerd-store\n'; exit 0; }
install -d -m 0700 "$state/artifacts"
if [[ "$generate_hook_secret" == 1 ]]; then make_secret hook-secret; fi
printf 'SCK_HOST_V1 prepared\n'
