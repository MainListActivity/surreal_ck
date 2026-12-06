export async function withDeadline<T>(
  timeoutMs: number,
  timeoutError: Error,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(timeoutError);
        controller.abort(timeoutError);
      }, timeoutMs);
    });
    return await Promise.race([deadline, run(controller.signal)]);
  } finally {
    clearTimeout(timer);
  }
}
