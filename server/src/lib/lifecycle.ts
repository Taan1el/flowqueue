/** Whether the process is on its way out. Readiness and keep-alive handling read it. */
export class Lifecycle {
  private stopping = false;

  get isShuttingDown(): boolean {
    return this.stopping;
  }

  beginShutdown(): void {
    this.stopping = true;
  }
}
