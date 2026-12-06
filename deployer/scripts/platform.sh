detect_host_platform() {
  local ID VERSION_ID VERSION_CODENAME
  [[ -r /etc/os-release ]] || return 1
  source /etc/os-release
  case "${ID:-}:${VERSION_ID:-}" in
    ubuntu:22.04|ubuntu:24.04|debian:12) host_runtime=docker ;;
    rhel:9|rhel:9.*|rocky:9|rocky:9.*|almalinux:9|almalinux:9.*)
      [[ "$VERSION_ID" =~ ^9(\.[0-9]+)?$ ]] || return 1
      host_runtime=podman ;;
    *) return 1 ;;
  esac
  host_os="$ID" host_version="$VERSION_ID" host_codename="${VERSION_CODENAME:-}"
}

host_architecture() {
  case "$(uname -m)" in
    x86_64) printf 'amd64\n' ;;
    aarch64) printf 'arm64\n' ;;
    *) return 1 ;;
  esac
}
