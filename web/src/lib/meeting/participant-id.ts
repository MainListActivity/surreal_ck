// SDK 和会议快照可能分别用反引号和尖括号表示同一条 user 记录。
// 只处理 user 主键外层的成对定界符，保留访客与匿名成员的独立命名空间。
export function participantId(value: string): string {
  if (!value.startsWith("user:")) return value;
  const key = value.slice(5);
  return (key.startsWith("⟨") && key.endsWith("⟩")) || (key.startsWith("`") && key.endsWith("`"))
    ? "user:" + key.slice(1, -1)
    : value;
}

export function presentParticipants(local: string | null | undefined, peers: readonly { member: string }[]): Set<string> {
  const ids = new Set(peers.map((peer) => participantId(peer.member)));
  if (local) ids.add(participantId(local));
  return ids;
}
