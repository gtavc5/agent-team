/** Bound in-flight and waiting reads while keeping worker execution serial. */
export class UsageReadQueue {
  private tail = Promise.resolve();
  private outstanding = 0;

  constructor(private readonly busyMessage: string) {}

  async read<T>(run: () => Promise<T>, prepare?: () => Promise<unknown> | undefined): Promise<T> {
    if (this.outstanding >= 8) throw new Error(this.busyMessage);
    this.outstanding++;
    try {
      const previous = this.tail;
      const read = Promise.all([previous, prepare?.()]).then(run);
      // An eager preparation may fail before the previous worker has exited.
      this.tail = Promise.allSettled([previous, read]).then(() => undefined);
      return await read;
    } finally {
      this.outstanding--;
    }
  }
}
