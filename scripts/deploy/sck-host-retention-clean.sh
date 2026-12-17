#!/bin/bash
# sck-host-retention-clean.sh —— 生产主机磁盘保留清理（正式版）
# 维护者批准单（2026-12-17）：
#   批准：/home/ubuntu/surreal_ck/releases 保留 current+上一个成功版+最新 3 其余删；
#         /opt/surreal-ck-delivery/releases 保留 current+上一个其余删。
#   冻结：全部 surrealdb 镜像（67877ed98c0d 身份查清前一个不删）；tidb 遗产；旧本机备份；
#         journald（SystemMaxUse=10G 是特意设定）；/opt/sck-tikv-251*；/var/lib 整体。
# 原则：只删能重新生成的（发布产物可从 CI 重建）；数据类一律不动。
# 默认 dry-run，--apply 才删。只删明确列出的路径模式；不认识的一律跳过并报告。
set -u
APPLY=0
[ "${1:-}" = "--apply" ] && APPLY=1
# 可选开关（默认关——未在批准单内）：--with-scratch 清备份 scratch 48h+ 残渣
# 永不执行 podman image prune：按 digest 引用的镜像没有标签，在 podman 眼里就是悬空镜像——
# 生产已因此吃过一次亏（podman-auto-update 的 ExecStartPost prune 删掉了回退镜像）。
WITH_SCRATCH=0
ALLOW_STRAY=""
while [ $# -gt 0 ]; do
  case "$1" in
    --with-scratch) WITH_SCRATCH=1; shift ;;
    --allow-stray) ALLOW_STRAY="$2"; shift 2 ;;
    --apply) shift ;;
    *) shift ;;
  esac
done

ACTIONS=0; SKIPPED=0; FREED=0; FAILED=0
note() { echo "$*"; }
hr() { numfmt --to=iec --suffix=B "$1" 2>/dev/null || echo "${1}B"; }
sz() { du -sb "$1" 2>/dev/null | awk '{print $1}'; }

del() { # del <描述> <路径> —— 统一删除入口（dry-run 报告 / apply 执行）
  local desc="$1" p="$2" s
  s=$(sz "$p")
  ACTIONS=$((ACTIONS+1)); FREED=$((FREED + ${s:-0}))
  if [ "$APPLY" = "1" ]; then
    note "DELETE: $desc（$(hr "${s:-0}")）"
    if rm -rf --one-file-system -- "$p"; then note "  ok"; else note "  !! 删除失败——跳过"; FAILED=$((FAILED+1)); fi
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

# stray 检查：候选目录内（除 node_modules 外）出现数据/密钥类内容即跳过——
# 「发布产物都能重新生成」的前提曾被证伪：旧目录里发现误打包的 data/app.db 和仍在用的生产密钥 .env。
# 命中即跳过并报告；人工核对存档后用 --allow-stray <目录名> 才删。
stray_scan() { # stray_scan <目录> —— 返回 0=有 stray（应跳过）
  local p="$1" hits
  hits=$(find "$p" -path '*/node_modules' -prune -o \
    \( -type d -name data -print \) -o \
    \( -type f \( -name '*.db' -o -name '*.sqlite' -o -name '*.sqlite3' -o -name '.env' -o -name '.env.*' -o -name '*.pem' -o -name '*.key' \) -print \) \
    2>/dev/null | grep -v -E '\.env\.example|\.env\.sample' | head -5)
  [ -n "$hits" ] && { echo "$hits"; return 0; }
  return 1
}

note "# 磁盘保留清理 $(date -u '+%F %T')Z  mode=$([ $APPLY = 1 ] && echo APPLY || echo DRY-RUN)"

# ========== 1. /home/ubuntu/surreal_ck/releases ==========
RB=/home/ubuntu/surreal_ck/releases
# current 软链接在上一级：/home/ubuntu/surreal_ck/current（生产事实）。读不到当前版本立即退出——
# 不知道哪个版本在用就绝不能删。
if [ -d "$RB" ]; then
  note "== releases（保留 current + 上一个成功版 + 最新 3）"
  cur=$(readlink /home/ubuntu/surreal_ck/current 2>/dev/null)
  cur_b=$(basename "${cur:-none}")
  if [ -z "$cur" ] || [ ! -d "$RB/$cur_b" ]; then
    note "!! 致命：/home/ubuntu/surreal_ck/current 读不到或目标不在 releases 内——退出，不删任何东西"
    exit 1
  fi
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
        if [ "$b" != "$ALLOW_STRAY" ]; then
          stray_out=$(stray_scan "$r")
          if [ $? -eq 0 ]; then
            skip "$b（含数据/密钥类文件——不删。人工核对存档后加 --allow-stray $b 才删）:"
            echo "$stray_out" | sed 's/^/    stray: /'
            continue
          fi
        fi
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
        if [ "$b" != "$ALLOW_STRAY" ]; then
          stray_out=$(stray_scan "$r")
          if [ $? -eq 0 ]; then
            skip "delivery/$b（含数据/密钥类文件——不删。人工核对后加 --allow-stray $b）:"
            echo "$stray_out" | sed 's/^/    stray: /'
            continue
          fi
        fi
        del "delivery release $b" "$r" ;;
    esac
  done
else
  skip "$DB 不存在"
fi

# ========== 3. podman 镜像：全部冻结（不删任何镜像，永不 image prune） ==========
note "== podman 镜像——冻结（不删、不 prune）"
note "  在用 eb597f21 保留；回退镜像 34b789f5/d60e4e45 已恢复并打 keep-34b789f5 / keep-d60e4e45 标签（/root/sck-db-images 归档）。"
note "  67877ed98c0d 是索引 digest（manifest list），对应 .5 版本 34b789f5、镜像 ID c9840ca7263b——已由维护者生产核实。"
note "  按 digest 引用的镜像无标签即『悬空』，任何 image prune 都会杀掉回退镜像——本脚本永不执行。"
note "  身份核对命令: podman images --format '{{.Id}} {{.Repository}} {{.Digest}}'。"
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
note "== 不动项（维护者批准单列外）"
note "  /opt/sck-tikv-251*（PD/TiKV 单元在用）、tidb 遗产、旧本机备份、journald（10G 是特意设定）、/var/lib 整体"
for d in /home/ubuntu/tidb-data/tikv-20160.bak-20260929 /home/ubuntu/tidb-deploy/tikv-20160 \
         /home/ubuntu/surreal_ck/backups/surrealdb-*; do
  [ -e "$d" ] && note "  报告: $d（$(hr "$(sz "$d")")）——不动"
done

note ""
mode_txt=仅演练; [ "$APPLY" = "1" ] && mode_txt=已执行
note "# 汇总: 动作 $ACTIONS 项（$mode_txt），跳过 $SKIPPED 项，涉及体积 $(hr "$FREED")"
[ "$APPLY" != "1" ] && note "# 确认无误后加 --apply 执行"
# 显式退出码：删除有失败才非零（定时任务按退出码告警，不能误报）
[ "$FAILED" -gt 0 ] && exit 1
exit 0
