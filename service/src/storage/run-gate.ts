/**
 * Bottom-layer admission and drain gate shared by LocalHost, DeployControl, and Server.
 *
 * Distinguishes two states:
 * - `sealed`: temporary drain/cutover pause; reversible via `unseal()` while not closed.
 * - `closed`: permanent shutdown; `close()` clears `sealed` and rejects future `seal()`.
 */
export class RunGate {
  private _sealed = false;
  private _closed = false;
  private _active = 0;

  get isSealed(): boolean {
    return this._sealed;
  }

  get isClosed(): boolean {
    return this._closed;
  }

  get allowed(): boolean {
    return !this._closed && !this._sealed;
  }

  get pending(): number {
    return this._active;
  }

  seal(): boolean {
    if (this._closed) return false;
    this._sealed = true;
    return true;
  }

  unseal(): void {
    if (this._closed) return;
    this._sealed = false;
  }

  close(): void {
    this._closed = true;
    this._sealed = false;
  }

  track<T>(work: Promise<T>): Promise<T> {
    this._active++;
    return work.finally(() => {
      this._active--;
    });
  }
}
