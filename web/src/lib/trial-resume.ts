// 当前账户独立保存。只保留恢复需要的公开字段；重新进入时仍由服务端校验主体。
export function trialStorage(subject: string | undefined, durable: Storage, session: Storage) {
  const storage = subject ? durable : session;
  const key = (name: string) => subject ? name + ":" + subject : name;
  return {
    getItem(name: string) { return storage.getItem(key(name)); },
    setItem(name: string, value: string) { storage.setItem(key(name), value); },
    removeItem(name: string) { storage.removeItem(key(name)); },
  };
}

// 与 SurrealTrialJobStore.enqueue 的幂等 ID 一致。POST 已落库但 202 尚未送达时也只做 GET。
export async function trialJobId(accountKey: string, requestKey: string) {
  const input = new TextEncoder().encode(JSON.stringify([accountKey, requestKey]));
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
  return Array.from(bytes, n => n.toString(16).padStart(2, "0")).join("");
}
