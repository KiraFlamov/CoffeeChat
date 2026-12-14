// Воркер хранит срок даже если сокет закрылся до подписки интерфейса.
export class Reconnect {
  private failures = 0;
  private due = 0;
  private wake?: () => void;

  connected(expires: number) {
    this.failures = 0;
    this.schedule(expires - 10000);
  }

  failed() {
    const delay = Math.min(60000, 2000 * 2 ** Math.min(this.failures++, 5));
    const jitter = (crypto.getRandomValues(new Uint16Array(1))[0] ?? 0) % 1000;
    this.schedule(Date.now() + delay + jitter);
  }

  private schedule(due: number) {
    this.due = due;
    this.wake?.();
  }

  restored() {
    if (this.failures) this.schedule(0);
  }

  async wait() {
    while (this.due > Date.now()) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, this.due - Date.now());
        this.wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      delete this.wake;
    }
  }
}
