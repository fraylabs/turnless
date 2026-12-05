import { expect, it, vi } from "vite-plus/test";
import { UploadSnapshots } from "./uploadSnapshots.ts";

it("retains two selections until each is replaced or its tab closes", async () => {
  const snapshots = new UploadSnapshots({maxBytes:100,maxAgeMs:60_000});
  const front = vi.fn(async () => {}), back = vi.fn(async () => {}), next = vi.fn(async () => {});
  await snapshots.retain("tab", {bytes:10,cleanup:front,selectionId:"front"});
  await snapshots.retain("tab", {bytes:10,cleanup:back,selectionId:"back"});
  expect(front).not.toHaveBeenCalled(); expect(back).not.toHaveBeenCalled();
  await snapshots.selectionChanged("tab", "front");
  await snapshots.retain("tab", {bytes:10,cleanup:next,selectionId:"next"});
  expect(front).toHaveBeenCalledOnce(); expect(back).not.toHaveBeenCalled();
  await snapshots.close("tab");
  expect(back).toHaveBeenCalledOnce(); expect(next).toHaveBeenCalledOnce();
});

it("refuses at the byte or per-tab cap without evicting older selections", async () => {
  const snapshots = new UploadSnapshots({maxBytes:100,maxAgeMs:60_000,maxPerTab:2});
  const first = vi.fn(async () => {}), second = vi.fn(async () => {}), refused = vi.fn(async () => {});
  await snapshots.retain("tab", {bytes:40,cleanup:first,selectionId:"one"});
  await snapshots.retain("tab", {bytes:40,cleanup:second,selectionId:"two"});
  await expect(snapshots.retain("tab", {bytes:1,cleanup:refused,selectionId:"three"})).rejects.toThrow("upload_snapshot_limit");
  await expect(snapshots.retain("another", {bytes:21,cleanup:refused,selectionId:"four"})).rejects.toThrow("upload_snapshot_limit");
  expect(first).not.toHaveBeenCalled(); expect(second).not.toHaveBeenCalled();
  await snapshots.close("tab");
});

it("expires a selection without closing its live tab", async () => {
  vi.useFakeTimers();
  try {
    const snapshots = new UploadSnapshots({maxBytes:100,maxAgeMs:1_000});
    const cleanup = vi.fn(async () => {}), next = vi.fn(async () => {});
    await snapshots.retain("tab", {bytes:1,cleanup,selectionId:"old"});
    await vi.advanceTimersByTimeAsync(1_000);
    expect(cleanup).toHaveBeenCalledOnce();
    await snapshots.retain("tab", {bytes:1,cleanup:next,selectionId:"new"});
    await snapshots.close("tab"); expect(next).toHaveBeenCalledOnce();
  } finally { vi.useRealTimers(); }
});

it("refuses registration after tab closure", async () => {
  const snapshots = new UploadSnapshots({maxBytes:100,maxAgeMs:60_000});
  await snapshots.close("tab");
  await expect(snapshots.retain("tab", {bytes:1,cleanup:async () => {},selectionId:"one"})).rejects.toThrow("upload_tab_closed");
});

it("accepts a reused tab ID after the browser restarts", async () => {
  const snapshots = new UploadSnapshots({maxBytes:100,maxAgeMs:60_000});
  await snapshots.close("company\0tab");
  snapshots.clearClosedPrefix("company\0");
  const cleanup = vi.fn(async () => {});
  await snapshots.retain("company\0tab", {bytes:1,cleanup,selectionId:"new"});
  await snapshots.close("company\0tab");
  expect(cleanup).toHaveBeenCalledOnce();
});

it("reconciles tabs lost while the extension was disconnected", async () => {
  const snapshots = new UploadSnapshots({maxBytes:100,maxAgeMs:60_000});
  const gone = vi.fn(async () => {}), live = vi.fn(async () => {});
  await snapshots.retain("company\0gone", {bytes:1,cleanup:gone,selectionId:"gone"});
  await snapshots.retain("company\0live", {bytes:1,cleanup:live,selectionId:"live"});
  await snapshots.closeMissing(snapshots.keys("company\0"), new Set(["company\0live"]));
  expect(gone).toHaveBeenCalledOnce(); expect(live).not.toHaveBeenCalled();
  await snapshots.close("company\0live");
});

it("refuses a selection already replaced before registration", async () => {
  const snapshots = new UploadSnapshots({maxBytes:100,maxAgeMs:60_000});
  await snapshots.selectionChanged("tab", "old");
  await expect(snapshots.retain("tab", {bytes:1,cleanup:async () => {},selectionId:"old"})).rejects.toThrow("upload_selection_changed");
});
