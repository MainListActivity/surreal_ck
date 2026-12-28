#!/usr/bin/env python3
"""只读：核对已排空的旧色数据库后台任务是否空闲。
用法: sck-old-db-idle-check.py <旧色端口> [最多轮数，默认 30]

只用于排空接口没有返回后台任务计数的旧版本（stop-old 会拒绝自动停机的那种）。
这里用它自己的 /metrics 代替，每轮观察 20 秒：
  执行线  心跳、异步事件、图压缩、表迁移、例行维护、清扫这几条线最慢 10 秒就该完成一次。20 秒没有新的
          完成次数，就是有任务卡在中间没跑完。
  索引压缩 生产把它的间隔调到了 300 秒，大部分时间没有完成次数是正常的。所以等它刚做完一整圈：下一次
          最早要过一个间隔才开始，在那之前停机不会撞上它。超过间隔再加 60 秒仍没做完，才是真有一轮在跑。
          间隔不是 300 秒时，用环境变量 COMPACTION_INTERVAL 告诉本工具（秒）。
  翻页    任务每次只翻一页目录，「还有下一页」在库多时是常态，不算积压。要求是本轮至少翻完一整圈。
  实际工作 表迁移、断点索引恢复处理的条目必须是 0；异步事件取到的条数、排队等待次数必须是 0。
  失败    任何任务的失败次数必须不增加。
  请求    除本工具外，没有还没算完的 HTTP 请求。
连续两轮都满足才算空闲。凭据用 /etc/surrealdb/drain.netrc（环境变量 NETRC 可覆盖），不回显。
退出码：0 空闲；1 仍在忙；2 无法确认。这是停机前一刻的证据，不能证明停机瞬间恰好为 0。
"""
import base64, json, netrc, os, re, sys, time, urllib.request

PORT = int(sys.argv[1])
ROUNDS = int(sys.argv[2]) if len(sys.argv) > 2 else 30
WINDOW = 20
INTERVAL = int(os.environ.get("COMPACTION_INTERVAL", "300"))
MARGIN = 60  # 报空闲时，离下一次索引压缩至少还有这么多秒
LANES = {"heartbeat": "心跳", "event_processing": "异步事件",
         "graph_fold": "图压缩", "table_migration": "表迁移与字段校验",
         "diskann_writer_leases": "例行维护组", "event_adoption": "清扫组"}
LINE = re.compile(r'^(surrealdb_[a-z_]+)(?:\{(.*)\})? ([-+0-9.eE]+)(?: \d+)?$')
LABEL = re.compile(r'([a-z_]+)="((?:[^"\\]|\\.)*)"')


def get(path):
    user, _, password = netrc.netrc(os.environ.get("NETRC", "/etc/surrealdb/drain.netrc")).authenticators("127.0.0.1")
    auth = "Basic " + base64.b64encode(f"{user}:{password}".encode()).decode()
    with urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{PORT}{path}", headers={"Authorization": auth}), timeout=15) as answer:
        return answer.read().decode()


def sample():
    drain = json.loads(get("/_internal/drain"))
    if drain["draining"] is not True:
        raise ValueError("该端口没有在排空，先按清单排空再核对")
    totals, active = {}, 0
    for line in get("/metrics").splitlines():
        found = LINE.match(line)
        if not found:
            continue
        name, labels, value = found[1], dict(LABEL.findall(found[2] or "")), float(found[3])
        if name.startswith("surrealdb_http_active_requests"):
            active += value
        elif name.startswith("surrealdb_task_") and "job" in labels:
            job = labels["job"]
            totals[name, job] = totals.get((name, job), 0) + value
            if name == "surrealdb_task_pass_total":
                key = ("held" if labels["lease"] == "held" else "other", job)
                totals[key] = totals.get(key, 0) + value
                if labels["outcome"] != "success":
                    totals["failed", job] = totals.get(("failed", job), 0) + value
    if not any(name == "surrealdb_task_pass_total" for name, _ in totals):
        raise ValueError("/metrics 里没有后台任务指标（接口被关闭或凭据不是 root）")
    return drain, totals, active


def compare(before, after):
    """返回本轮的 (不空闲原因, 说明, 索引压缩做完一整圈所用秒数)；没做为 None，做了没做完为 -1。"""
    drain, now, active = after
    old = before[1]
    if any(value < old.get(key, 0) for key, value in now.items()) or set(old) - set(now):
        raise ValueError("计数变小了，实例可能重启过")

    def grew(name):
        return {job: now[n, job] - old.get((n, job), 0) for n, job in now if n == name and now[n, job] > old.get((n, job), 0)}

    done, busy = grew("surrealdb_task_pass_total"), []
    lanes = dict(LANES)
    if ("surrealdb_task_pass_total", "live_query_router") in now:
        lanes["live_query_router"] = "实时通知"
    busy += [f"「{label}」这条线 {WINDOW} 秒没有完成任何一次，可能有任务还没跑完" for job, label in lanes.items() if not done.get(job)]
    items = grew("surrealdb_task_items_total")
    waited = grew("surrealdb_task_queue_age_seconds_count")
    for job in ("event_processing", "event_adoption"):
        if items.get(job) or waited.get(job):
            busy.append(f"{job} 本轮仍有异步事件（取到 {items.get(job, 0):.0f}）")
    pages = grew("surrealdb_task_backlog_total")
    busy += [f"{job} 翻了 {n:.0f} 页还没翻完一整圈" for job, n in pages.items() if done.get(job, 0) <= n]
    busy += [f"{job} 本轮有实际工作 {items[job]:.0f} 条" for job in ("table_migration", "resume_index_builds") if items.get(job)]
    busy += [f"{job} 失败 {n:.0f} 次" for job, n in grew("failed").items()]
    if active > 1:
        busy.append(f"还有 {active - 1:.0f} 个 HTTP 请求没算完")
    if drain["websockets"] or drain["pending_live"]:
        busy.append(f"websockets={drain['websockets']} pending_live={drain['pending_live']}")
    spent, count = grew("surrealdb_task_pass_duration_seconds_sum"), sum(done.values())
    slowest = max(((spent.get(job, 0) / n, job) for job, n in done.items()), default=(0, "-"))
    laps, lap = done.get("index_compaction", 0) - pages.get("index_compaction", 0), None
    if done.get("index_compaction"):
        lap = spent.get("index_compaction", 0) if laps > 0 else -1
    work = {job: int(n) for job, n in items.items()}
    return busy, (f"完成 {count:.0f} 次，平均最慢 {slowest[1]} {slowest[0]:.2f} 秒，处理条目 {work or 0}，"
                  f"由本实例持有租约 {sorted(grew('held')) or '无'}"), lap


quiet, began, compacted, partial = 0, time.monotonic(), None, False
try:
    before = sample()
    for number in range(1, ROUNDS + 1):
        opened = time.monotonic()
        time.sleep(WINDOW)
        after = sample()
        busy, note, lap = compare(before, after)
        # 定时是从开始那一刻算的。完成在本轮中的某一刻，按最早算；跨了几轮才做完的不知道何时开始，等下一次。
        if lap is not None and lap >= 0 and not partial:
            compacted = opened - lap
        partial = lap == -1
        since = time.monotonic() - (compacted or began)
        left = INTERVAL - MARGIN - since
        if since > INTERVAL + MARGIN:
            busy.append(f"索引压缩已 {since:.0f} 秒没做完一次，超过间隔，说明有一轮还在跑")
        elif compacted is None or (left <= 0 and lap is None):
            busy.append(f"在等索引压缩做完下一次（每 {INTERVAL} 秒一次），已等 {since:.0f} 秒")
        before = after
        quiet = 0 if busy else quiet + 1
        print(f"第 {number} 轮 {'仍在忙' if busy else '空闲'}：{note}", flush=True)
        for reason in busy:
            print("  -", reason, flush=True)
        if quiet == 2:
            print(f"结论：空闲（连续两轮）。请在 {max(20, left + MARGIN):.0f} 秒内停，超过就重跑")
            sys.exit(0)
except Exception as error:
    print(f"结论：无法确认：{type(error).__name__}: {str(error)[:160]}")
    sys.exit(2)
print("结论：仍在忙，不要停")
sys.exit(1)
