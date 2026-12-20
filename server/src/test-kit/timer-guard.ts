export type TestKitTimerGuardLog = (
  event: "skipped",
  fields: Readonly<{ name: string }>,
) => void;

export function createTestKitTimerGuard(
  log: TestKitTimerGuardLog = (event, fields) => console.info("[test-kit-timer-guard]", event, fields),
) {
  let running = false;

  return {
    async run(name: string, task: () => Promise<void>): Promise<boolean> {
      if (running) {
        log("skipped", { name });
        return false;
      }
      running = true;
      try {
        await task();
        return true;
      } finally {
        running = false;
      }
    },
    isRunning: () => running,
  };
}
