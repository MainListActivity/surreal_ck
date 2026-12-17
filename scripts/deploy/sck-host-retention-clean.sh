#!/bin/bash
# sck-host-retention-clean.sh —— 生产主机磁盘保留清理（正式版）
# 老板批准单（2026-12-17）：
#   批准：/home/ubuntu/surreal_ck/releases 保留 current+上一个成功版+最新 3 其余删；
#         /opt/surreal-ck-delivery/releases 保留 current+上一个其余删。
#   冻结：全部 surrealdb 镜像（67877ed98c0d 身份查清前一个不删）；tidb 遗产；旧本机备份；
#         journald（SystemMaxUse=10G 是特意设定）；/opt/sck-tikv-251*；/var/lib 整体。
# 原则：只删能重新生成的（发布产物可从 CI 重建）；数据类一律不动。
# 默认 dry-run，--apply 才删。只删明确列出的路径模式；不认识的一律跳过并报告。
set -u
APPLY=0
[ "${1:-}" = "--apply" ] && APPLY=1
# 可选开关（默认关——未在批准单内）：--with-dangling 清 podman 悬空层；--with-scratch 清备份 scratch 48h+ 残渣
WITH_DANGLING=0; WITH_SCRATCH=0
for a in "$@"; do
  case "$a" in
    --with-dangling) WITH_DANGLING=1 ;;
    --with-scratch) WITH_SCRATCH=1 ;;
  esac
done

ACTIONS=0; SKIPPED=0; FREED=0
note() { echo "$*"; }
hr() { numfmt --to=iec --suffix=B "$1" 2>/dev/null || echo "${1}B"; }
sz() { du -sb "$1" 2>/dev/null | awk '{print $1}'; }

del() { # del <描述> <路径> —— 统一删除入口（dry-run 报告 / apply 执行）
  local desc="$1" p="$2" s
  s=$(sz "$p")
  ACTIONS=$((ACTIONS+1)); FREED=$((FREED + ${s:-0}))
  if [ "$APPLY" = "1" ]; then
    note "DELETE: $desc（$(hr "${s:-0}")）"
    rm -rf --one-file-system -- "$p" && note "  ok" || note "  !! 删除失败——跳过"
  else
    note "DRYRUN: $desc（$(hr "${s:-0}")）"
  fi
}
skip() { SKIPPED=$((SKIPPED+1)); note "SKIP: $*"; }

# 引用检查：完整路径边界匹配（不用前缀——/opt/sck-tikv-251 不能命中 retry1/retry2）
has_refs() { # has_refs <路径> 返回 0=有引用
  local p="$1"
  grep -rlE "(^|[\"' /=])${p}([\"' /:]|$)" /etc/systemd/system/ 2>/dev/null | head -1 | grep -q . && return 0
  ls -l /proc/[0-9]*/cwd /proc/[0-9]*/exe 2>/dev/null | grep -F "$p" | grep -q . && return 0
  findmnt -rn 2>/dev/null | awk '{print $2}' | grep -qxF "$p" && return 0
  return 1
}

note "# 磁盘保留清理 $(date -u '+%F %T')Z  mode=$([ $APPLY = 1 ] && echo APPLY || echo DRY-RUN)"

# ========== 1. /home/ubuntu/surreal_ck/releases ==========
RB=/home/ubuntu/surreal_ck/releases
if [ -d "$RB" ]; then
  note "== releases（保留 current + 上一个成功版 + 最新 3）"
  cur=$(readlink "$RB/current" 2>/dev/null); cur_b=$(basename "${cur:-/none}")
  mapfile -t entries < <(find "$RB" -mindepth 1 -maxdepth 1 -printf '%T@ %p\n' 2>/dev/null | sort -rn | awk '{print $2}')
  # 目录实体（排除软链接）按 mtime 新→旧
  dirs=(); links=()
  for r in "${entries[@]}"; do
    [ -L "$r" ] && links+=("$r") || dirs+=("$r")
  done
  keep=(); [ -n "$cur_b" ] && keep+=("$cur_b")
  # 上一个成功版本：mtime 排序中紧随 current 的目录实体
  seen=0
  for r in "${dirs[@]}"; do b=$(basename "$r")
    [ "$b" = "$cur_b" ] && { seen=1; continue; }
    [ "$seen" = 1 ] && [ ${#keep[@]} -lt 2 ] && keep+=("$b")
  done
  # 最新 3 个目录实体总保留
  for r in "${dirs[@]:0:3}"; do b=$(basename "$r")
    case " ${keep[*]} " in *" $b "*) ;; *) keep+=("$b");; esac
  done
  note "  保留: ${keep[*]}"
  declare -A removed=()
  for r in "${dirs[@]}"; do b=$(basename "$r")
    case " ${keep[*]} " in
      *" $b "*) note "  KEEP: $b" ;;
      *)
        if has_refs "$r"; then skip "$b（有引用——不删，人工核对）"; continue; fi
        del "release $b" "$r"; removed[$b]=1 ;;
    esac
  done
  # 软链接：目标被删则链接一并去；目标仍在则保留；不按体积判断
  for l in "${links[@]}"; do
    lb=$(basename "$l"); tgt=$(basename "$(readlink "$l" 2>/dev/null)")
    if [ -n "${removed[$tgt]:-}" ]; then
      del "软链接 $lb（目标 $tgt 已删）" "$l"
    else
      note "  KEEP: 软链接 $lb -> $tgt（目标仍在）"
    fi
  done
else
  skip "$RB 不存在"
fi

# ========== 2. /opt/surreal-ck-delivery/releases ==========
DB=/opt/surreal-ck-delivery/releases
if [ -d "$DB" ]; then
  note "== delivery releases（保留 current + 上一个）"
  dcur=$(readlink /opt/surreal-ck-delivery/current 2>/dev/null); dcur_b=$(basename "${dcur:-/none}")
  mapfile -t drels < <(find "$DB" -mindepth 1 -maxdepth 1 -type d -printf '%T@ %p\n' 2>/dev/null | sort -rn | awk '{print $2}')
  dkeep=(); [ -n "$dcur_b" ] && dkeep+=("$dcur_b")
  seen=0
  for r in "${drels[@]}"; do b=$(basename "$r")
    [ "$b" = "$dcur_b" ] && { seen=1; continue; }
    [ "$seen" = 1 ] && [ ${#dkeep[@]} -lt 2 ] && dkeep+=("$b")
  done
  note "  保留: ${dkeep[*]}"
  for r in "${drels[@]}"; do b=$(basename "$r")
    case " ${dkeep[*]} " in
      *" $b "*) note "  KEEP: $b" ;;
      *)
        if has_refs "$r"; then skip "delivery/$b（有引用——不删，人工核对）"; continue; fi
        del "delivery release $b" "$r" ;;
    esac
  done
else
  skip "$DB 不存在"
fi

# ========== 3. podman 镜像：全部冻结（67877ed98c0d 身份查清前不删任何 surrealdb 镜像） ==========
note "== podman 镜像——冻结（不删）"
note "  在用 eb597f21 / 回退引用 5ba0c62f、4873ac9d、e68a34a4 保留；"
note "  回退脚本引用的 67877ed98c0d 是镜像 ID（config hash）不是 digest——podman images 的 Digest 列是 manifest digest，两者不同。"
note "  查证命令: podman images --format '{{.Id}} {{.Repository}} {{.Digest}}' 中 Id 列匹配 67877ed98c0d 的行。"
note "  身份查清并经老板批准前，任何 surrealdb 镜像不删。"
if [ "$WITH_DANGLING" = "1" ]; then
  dang=$(sudo podman images -f dangling=true -q 2>/dev/null | wc -l | tr -d ' ')
  if [ "$dang" -gt 0 ]; then
    ACTIONS=$((ACTIONS+1))
    if [ "$APPLY" = "1" ]; then
      note "DELETE: podman 悬空层 ${dang} 个"; sudo podman image prune -f >/dev/null 2>&1 && note "  ok" || note "  !! 失败"
    else
      note "DRYRUN: podman 悬空层 ${dang} 个（image prune）"
    fi
  else
    note "  无悬空层"
  fi
else
  note "  （悬空层清理未开——加 --with-dangling 启用）"
fi

# ========== 4. 备份 scratch（可选） ==========
if [ "$WITH_SCRATCH" = "1" ]; then
  note "== 备份 scratch 48h+ 残渣"
  for sc in /var/lib/surreal-ck-backup/scratch; do
    [ -d "$sc" ] || continue
    find "$sc" -mindepth 1 -maxdepth 1 -mtime +2 2>/dev/null | while read -r f; do
      case "$(basename "$f")" in
        *.log|*.tmp|*.surql|export-*|decrypt-*) del "scratch 残渣 $(basename "$f")" "$f" ;;
        *) skip "$f（scratch 内不认识的命名——人工核对）" ;;
      esac
    done
  done
else
  note "== 备份 scratch（未开——加 --with-scratch 启用）"
fi

# ========== 5. 报告不动项（仅列出） ==========
note "== 不动项（老板批准单列外）"
note "  /opt/sck-tikv-251*（PD/TiKV 单元在用）、tidb 遗产、旧本机备份、journald（10G 是特意设定）、/var/lib 整体"
for d in /home/ubuntu/tidb-data/tikv-20160.bak-20260929 /home/ubuntu/tidb-deploy/tikv-20160 \
         /home/ubuntu/surreal_ck/backups/surrealdb-*; do
  [ -e "$d" ] && note "  报告: $d（$(hr "$(sz "$d")")）——不动"
done

note ""
mode_txt=仅演练; [ "$APPLY" = "1" ] && mode_txt=已执行
note "# 汇总: 动作 $ACTIONS 项（$mode_txt），跳过 $SKIPPED 项，涉及体积 $(hr "$FREED")"
[ "$APPLY" != "1" ] && note "# 确认无误后加 --apply 执行"
