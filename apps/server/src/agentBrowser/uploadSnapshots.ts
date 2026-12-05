// @effect-diagnostics globalDate:off globalTimers:off - bounded browser-owned temporary files.
export type UploadSnapshot = { readonly bytes: number; readonly cleanup: () => Promise<void>; readonly selectionId?: string; readonly verify?: () => Promise<void> };

/** Retain selections independently; refuse new work at a cap instead of evicting a live file. */
export class UploadSnapshots {
  private readonly entries = new Map<string, Map<string, { snapshot: UploadSnapshot; timer: ReturnType<typeof setTimeout> }>>();
  private readonly closed = new Set<string>();
  private readonly invalidSelections = new Set<string>();
  private totalBytes = 0;
  private chain: Promise<void> = Promise.resolve();
  private readonly maxBytes: number;
  private readonly maxAgeMs: number;
  private readonly maxPerTab: number;
  constructor(options: { maxBytes: number; maxAgeMs: number; maxPerTab?: number }) {
    this.maxBytes = options.maxBytes;
    this.maxAgeMs = options.maxAgeMs;
    this.maxPerTab = options.maxPerTab ?? 16;
  }
  private serial(work: () => Promise<void>) {
    const next = this.chain.then(work);
    this.chain = next.catch(() => {});
    return next;
  }
  private async remove(key: string, id: string) {
    const tab = this.entries.get(key);
    const entry = tab?.get(id);
    if (!entry) return;
    await entry.snapshot.cleanup();
    clearTimeout(entry.timer);
    tab!.delete(id);
    if (tab!.size === 0) this.entries.delete(key);
    this.totalBytes -= entry.snapshot.bytes;
  }
  retain(key: string, snapshot: UploadSnapshot) {
    return this.serial(async () => {
      const id = snapshot.selectionId;
      if (!id) throw new Error("upload_selection_missing");
      if (this.closed.has(key)) throw new Error("upload_tab_closed");
      if (this.invalidSelections.has(`${key}\0${id}`)) throw new Error("upload_selection_changed");
      const tab = this.entries.get(key);
      if (tab?.has(id)) throw new Error("upload_selection_duplicate");
      if ((tab?.size ?? 0) >= this.maxPerTab || this.totalBytes + snapshot.bytes > this.maxBytes) throw new Error("upload_snapshot_limit");
      const timer = setTimeout(() => { void this.release(key, id).catch(() => process.emitWarning("Browser upload snapshot cleanup failed.")); }, this.maxAgeMs);
      timer.unref?.();
      const entries = tab ?? new Map();
      entries.set(id, {snapshot, timer});
      this.entries.set(key, entries);
      this.totalBytes += snapshot.bytes;
    });
  }
  release(key: string, id: string) { return this.serial(() => this.remove(key, id)); }
  verify(key: string, id: string) { return this.serial(async () => {
    const snapshot = this.entries.get(key)?.get(id)?.snapshot;
    if (!snapshot?.verify || this.closed.has(key)) throw new Error("upload_snapshot_changed");
    await snapshot.verify();
  }); }
  close(key: string) {
    this.closed.add(key);
    const timer = setTimeout(() => this.closed.delete(key), this.maxAgeMs);
    timer.unref?.();
    return this.serial(async () => {
      let failed = false;
      for (const id of this.entries.get(key)?.keys() ?? []) { try { await this.remove(key, id); } catch { failed = true; } }
      if (failed) throw new Error("upload_cleanup_failed");
    });
  }
  closePrefix(prefix: string) { return this.serial(async () => {
    let failed = false;
    for (const [key, tab] of this.entries) if (key.startsWith(prefix)) for (const id of tab.keys()) { try { await this.remove(key, id); } catch { failed = true; } }
    if (failed) throw new Error("upload_cleanup_failed");
  }); }
  clearClosedPrefix(prefix: string) {
    for (const key of this.closed) if (key.startsWith(prefix)) this.closed.delete(key);
    for (const key of this.invalidSelections) if (key.startsWith(prefix)) this.invalidSelections.delete(key);
  }
  selectionChanged(key: string, selectionId: string) {
    const id = `${key}\0${selectionId}`;
    this.invalidSelections.add(id);
    const timer = setTimeout(() => this.invalidSelections.delete(id), this.maxAgeMs);
    timer.unref?.();
    return this.serial(() => this.remove(key, selectionId));
  }
  keys(prefix: string) { return [...this.entries.keys()].filter((key) => key.startsWith(prefix)); }
  closeMissing(keys: readonly string[], live: ReadonlySet<string>) { return this.serial(async () => {
    for (const key of keys) if (!live.has(key)) for (const id of this.entries.get(key)?.keys() ?? []) await this.remove(key, id);
  }); }
}
