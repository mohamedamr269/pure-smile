/** Identifies the newest async request so stale responses cannot replace it. */
export class LatestRequest {
  private version = 0;

  begin(): number {
    this.version += 1;
    return this.version;
  }

  isCurrent(version: number): boolean {
    return version === this.version;
  }

  invalidate(): void {
    this.version += 1;
  }
}
