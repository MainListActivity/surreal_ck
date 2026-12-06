unset DOCKER_CONTEXT DOCKER_HOST DOCKER_API_VERSION CONTAINER_CONNECTION CONTAINER_HOST
container_runtime=docker
if [[ -e "$state/container-runtime" ]]; then container_runtime=$(cat "$state/container-runtime"); fi
case "$container_runtime" in
  docker) image_namespace=sck-local ;;
  podman) image_namespace=localhost/sck-local ;;
  *) exit 1 ;;
esac

run_runtime() { command "$@"; }
engine() {
  if [[ "$container_runtime" == podman ]]; then
    run_runtime podman --url unix:///run/podman/podman.sock "$@"
  else
    run_runtime docker "$@"
  fi
}
compose() {
  if [[ "$container_runtime" == podman ]]; then
    # Compose 经本机 API 传递 env_file，凭证不会展开到子进程参数中。
    run_runtime env DOCKER_HOST=unix:///run/podman/podman.sock DOCKER_API_VERSION=1.40 \
      /usr/libexec/docker/cli-plugins/docker-compose --project-name sck-byoc --project-directory "$state" -f "$state/compose.json" "$@"
  else
    run_runtime docker compose --project-name sck-byoc --project-directory "$state" -f "$state/compose.json" "$@"
  fi
}
compose_up() { compose up -d --pull never --no-build "$@"; }

engine_image_id() {
  local id="${1#sha256:}"
  [[ "$id" =~ ^[a-f0-9]{64}$ ]] || return 1
  printf 'sha256:%s\n' "$id"
}
