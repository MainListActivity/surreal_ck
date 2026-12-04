set +x
set -euo pipefail
umask 077
export LC_ALL=C
unset DOCKER_HOST DOCKER_CONTEXT COMPOSE_FILE COMPOSE_PROJECT_NAME

state=/var/lib/surreal-ck-byoc
[[ "$EUID" == 0 && ! -L "$state" ]]
install -d -m 0700 "$state"
exec 9>"$state/lock"
flock -x -w 45 9

bind_order() {
  if [[ -e "$state/order" ]]; then
    [[ "$(cat "$state/order")" == "$1" ]]
  else
    printf '%s\n' "$1" > "$state/order.tmp"
    mv -T "$state/order.tmp" "$state/order"
  fi
}

check_binding() {
  [[ "$(cat "$state/binding")" == "$1" ]]
}

make_secret() {
  local name="$1"
  if [[ ! -s "$state/$name" ]]; then
    openssl rand -hex 32 > "$state/$name.tmp"
    mv -T "$state/$name.tmp" "$state/$name"
  fi
}

put_file() {
  local name="$1" contents="$2"
  printf '%s' "$contents" | base64 -d > "$state/$name.tmp"
  mv -T "$state/$name.tmp" "$state/$name"
}
