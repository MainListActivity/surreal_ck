#!/usr/bin/env bash
# All certificate generations stay in the customer-owned host directory, outside backups.
validate_customer_tls_pair() {
  local dir="$1" cert key mode cert_pub key_pub name parent
  parent=$(dirname -- "$dir") || return 1
  cert="$dir/fullchain.pem"
  key="$dir/privkey.pem"
  [[ -d "$parent" && ! -L "$parent" && -d "$dir" && ! -L "$dir" &&
     "$(realpath -e -- "$dir" 2>/dev/null)" == "$dir" &&
     -f "$cert" && ! -L "$cert" && -f "$key" && ! -L "$key" ]] || return 1
  for name in "$parent" "$dir" "$cert" "$key"; do
    [[ "$(stat -c '%u' -- "$name")" == "$EUID" ]] || return 1
    mode=$(stat -c '%a' -- "$name") || return 1
    (( (8#$mode & 8#022) == 0 )) || return 1
  done
  for name in "$dir" "$key"; do
    mode=$(stat -c '%a' -- "$name") || return 1
    (( (8#$mode & 8#077) == 0 )) || return 1
  done
  # Local leaf trust verifies dates/names/purpose, not the issuer chain.
  timeout 5 openssl x509 -in "$cert" -noout -ext subjectAltName | grep -q 'DNS:' || return 1
  for name in "$app_domain" "$signal_domain"; do
    timeout 5 openssl verify -trusted "$cert" -partial_chain -purpose sslserver \
      -verify_hostname "$name" "$cert" </dev/null >/dev/null || return 1
  done
  cert_pub=$(timeout 5 openssl x509 -in "$cert" -noout -pubkey </dev/null) || return 1
  key_pub=$(timeout 5 openssl pkey -in "$key" -passin pass: -pubout </dev/null) || return 1
  [[ "$cert_pub" == "$key_pub" ]]
}

customer_tls_pointer() {
  local target
  target=$(readlink -- "$tls_provided_dir/$1") || return 1
  [[ "$target" =~ ^generation\.[a-zA-Z0-9]{12}$ ]] || return 1
  printf '%s\n' "$target"
}

customer_tls_set_pointer() {
  local name="$1" target="$2" scratch
  scratch=$(mktemp -d "$tls_provided_dir/.pointer.XXXXXXXXXXXX") || return 1
  if ! ln -s -- "$target" "$scratch/pointer" ||
     ! mv -Tf -- "$scratch/pointer" "$tls_provided_dir/$name"; then
    rm -rf -- "$scratch"
    return 1
  fi
  rmdir -- "$scratch"
}

customer_tls_stage_incoming() {
  local incoming="$tls_provided_dir/incoming" staged
  # Nothing in the incoming directory can enter a snapshot or become a mounted key
  # unless this exact pair passes validation. Move within the existing TLS filesystem.
  validate_customer_tls_pair "$incoming" >/dev/null 2>&1 || return 1
  staged=$(mktemp -d "$tls_provided_dir/generation.XXXXXXXXXXXX") || return 1
  if ! mv -T -- "$incoming" "$staged"; then
    rmdir -- "$staged"
    return 1
  fi
  basename -- "$staged"
}

check_customer_tls() {
  [[ "$tls_mode" == provided ]] || return 0
  local current
  current=$(customer_tls_pointer current) || return 1
  validate_customer_tls_pair "$tls_provided_dir/$current"
}

initialize_customer_tls() {
  if [[ -e "$tls_provided_dir/current" || -L "$tls_provided_dir/current" ]]; then
    check_customer_tls
  else
    local next
    next=$(customer_tls_stage_incoming) || return 1
    if ! customer_tls_set_pointer current "$next"; then
      mv -T -- "$tls_provided_dir/$next" "$tls_provided_dir/incoming" || true
      return 1
    fi
  fi
}

customer_tls_status() {
  local current
  if ! current=$(customer_tls_pointer current) || ! validate_customer_tls_pair "$tls_provided_dir/$current" >/dev/null 2>&1; then
    printf '%s\n' 'SCK_CUSTOMER_TLS invalid_or_expired'
    return 1
  fi
  if timeout 5 openssl x509 -in "$tls_provided_dir/$current/fullchain.pem" -checkend 2592000 -noout >/dev/null 2>&1; then
    printf '%s\n' 'SCK_CUSTOMER_TLS valid'
  else
    printf '%s\n' 'SCK_CUSTOMER_TLS expiring_within_30_days'
  fi
}

verify_customer_tls_proxy() {
  local expected observed name attempt peer port="$2"
  expected=$(timeout 5 openssl x509 -in "$tls_provided_dir/$1/fullchain.pem" -noout -fingerprint -sha256) || return 1
  for attempt in {1..8}; do
    local matched=true
    for name in "$app_domain" "$signal_domain"; do
      peer=$(timeout 2 openssl s_client -connect "127.0.0.1:$port" -servername "$name" -showcerts </dev/null 2>/dev/null) || matched=false
      observed=$(timeout 2 openssl x509 -noout -fingerprint -sha256 <<<"$peer" 2>/dev/null) || matched=false
      [[ "$expected" == "$observed" ]] || matched=false
    done
    [[ "$matched" == true ]] && return 0
    sleep 1
  done
  return 1
}

restart_customer_tls_proxy() {
  runtime_restart_customer_tls && verify_customer_tls_proxy "$1" 443
}

customer_tls_activate() {
  local old="$1" next="$2" prior
  prior=$(customer_tls_pointer previous 2>/dev/null) || prior=""
  customer_tls_set_pointer previous "$old" &&
    customer_tls_set_pointer current "$next" || return 1
  if restart_customer_tls_proxy "$next" >/dev/null 2>&1; then
    printf '%s\n' 'SCK_CUSTOMER_TLS active_pair_verified'
    return 0
  fi
  if customer_tls_set_pointer current "$old" && restart_customer_tls_proxy "$old" >/dev/null 2>&1; then
    # Preserve the last working rollback generation, not the failed candidate.
    if [[ -n "$prior" ]]; then
      if ! customer_tls_set_pointer previous "$prior"; then
        printf '%s\n' 'SCK_CUSTOMER_TLS previous_pointer_unverified' >&2
      fi
    else
      rm -f -- "$tls_provided_dir/previous"
    fi
    printf '%s\n' 'SCK_CUSTOMER_TLS replacement_failed_old_restored' >&2
  else
    printf '%s\n' 'SCK_CUSTOMER_TLS replacement_failed_restore_unverified' >&2
  fi
  return 1
}

rotate_customer_tls() {
  local old next
  old=$(customer_tls_pointer current) || return 1
  next=$(customer_tls_stage_incoming) || {
    printf '%s\n' 'SCK_CUSTOMER_TLS invalid_incoming_certificate' >&2
    return 1
  }
  customer_tls_activate "$old" "$next"
}

rollback_customer_tls() {
  local old next
  old=$(customer_tls_pointer current) || return 1
  next=$(customer_tls_pointer previous) || return 1
  [[ "$old" != "$next" ]] && validate_customer_tls_pair "$tls_provided_dir/$next" >/dev/null 2>&1 || {
    printf '%s\n' 'SCK_CUSTOMER_TLS invalid_previous_certificate' >&2
    return 1
  }
  customer_tls_activate "$old" "$next"
}

if [[ "${BASH_SOURCE[0]:-}" == "$0" && "$0" == */sck-byoc-customer-tls ]]; then
  set +x
  set -euo pipefail
  umask 077
  export LC_ALL=C
  state=/var/lib/surreal-ck-byoc
  tls_provided_dir=/etc/surreal-ck-byoc/tls
  [[ "$EUID" == 0 && -f "$state/installed" && $# == 1 ]]
  exec 9>"$state/lock"
  flock -x -w 45 9
  mapfile -t names < "$state/customer-tls-domains"
  [[ "${#names[@]}" == 2 && -n "${names[0]}" && -n "${names[1]}" ]]
  app_domain="${names[0]}"
  signal_domain="${names[1]}"
  source "$state/container-runtime.sh"
  run_runtime() { timeout 30 "$@"; }
  runtime_restart_customer_tls() { compose restart -t 5 caddy </dev/null; }
  case "$1" in
    check) customer_tls_status ;;
    rotate) rotate_customer_tls ;;
    rollback) rollback_customer_tls ;;
    *) exit 2 ;;
  esac
fi
