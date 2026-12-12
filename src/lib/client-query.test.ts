import { describe, expect, it, vi } from "vitest";
import { deferred } from "@/test/deferred";
import {
  createClientQueryStore,
  createDebouncedKeyDispatcher,
  serializeClientQueryKey,
} from "@/lib/client-query";

describe("client query policy", () => {
  it("refreshes only the current search when a chat finishes", async () => {
    const store = createClientQueryStore();
    const prefix = serializeClientQueryKey(["conversations"]).slice(0, -1);
    const search = (term: string) => serializeClientQueryKey(["conversations", term]);
    const previous = vi.fn(async () => ["old"]);
    for (let i = 0; i < 10; i++) {
      const key = search(String(i));
      const unsubscribe = store.subscribe(key, () => {});
      await store.fetchQuery(key, previous);
      unsubscribe();
      expect(store.getSnapshot(key).hasData).toBe(false);
    }

    const key = search("current");
    const current = vi.fn(async () => ["new"]);
    store.subscribe(key, () => {});
    await store.fetchQuery(key, current);
    await Promise.all(store.revalidate((key) => key.startsWith(prefix)));

    expect(previous).toHaveBeenCalledTimes(10);
    expect(current).toHaveBeenCalledTimes(2);
  });

  it("drops a queued refresh when leaving a search, even if it is reopened", async () => {
    const store = createClientQueryStore();
    const key = serializeClientQueryKey(["conversations", "first"]);
    const stale = deferred<string[]>();
    const fetchOld = vi.fn(() => stale.promise);
    const unsubscribe = store.subscribe(key, () => {});
    const reading = store.fetchQuery(key, fetchOld);
    const refresh = store.revalidate();
    unsubscribe();

    store.subscribe(key, () => {});
    await store.fetchQuery(key, async () => ["updated"]);
    stale.resolve(["old"]);
    await Promise.all([reading, ...refresh]);
    expect(fetchOld).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot(key).data).toEqual(["updated"]);
  });

  it("rechecks a reopened search after a deletion during its first read", async () => {
    const store = createClientQueryStore();
    const key = serializeClientQueryKey(["conversations", "one"]);
    const unsubscribe = store.subscribe(key, () => {});
    await store.fetchQuery(key, async () => ["one"]);
    unsubscribe();

    store.subscribe(key, () => {});
    const stale = deferred<string[]>();
    const fetcher = vi.fn(async (): Promise<string[]> => [])
      .mockImplementationOnce(() => stale.promise);
    const reading = store.fetchQuery(key, fetcher);
    store.mutate<string[]>(() => true, (rows) => rows?.filter((id) => id !== "one"));
    stale.resolve(["one"]);
    await reading;

    expect(store.getSnapshot(key).data).toEqual([]);
  });

  it("debounces query key updates into one notification per window", () => {
    vi.useFakeTimers();
    const onKey = vi.fn();
    const dispatcher = createDebouncedKeyDispatcher(250, onKey);

    dispatcher.update(["conversations", "a"]);
    vi.advanceTimersByTime(100);
    dispatcher.update(["conversations", "ab"]);
    vi.advanceTimersByTime(100);
    dispatcher.update(["conversations", "abc"]);

    expect(onKey).not.toHaveBeenCalled();

    vi.advanceTimersByTime(249);
    expect(onKey).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(onKey).toHaveBeenCalledTimes(1);
    expect(onKey).toHaveBeenCalledWith(["conversations", "abc"]);

    dispatcher.cancel();
    vi.useRealTimers();
  });

  it("shares one in-flight request between consumers of the same key", async () => {
    const store = createClientQueryStore();
    let resolveRequest: (value: string[]) => void = () => {};
    const fetcher = vi.fn(
      () =>
        new Promise<string[]>((resolve) => {
          resolveRequest = resolve;
        }),
    );

    const unsubscribe = store.subscribe("conversations:", () => {});
    const first = store.fetchQuery("conversations:", fetcher);
    store.subscribe("conversations:", () => {});
    unsubscribe();
    const second = store.fetchQuery("conversations:", fetcher);

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(first).toBe(second);

    resolveRequest(["one"]);

    await expect(first).resolves.toEqual(["one"]);
    await expect(second).resolves.toEqual(["one"]);
    expect(store.getSnapshot<string[]>("conversations:").data).toEqual(["one"]);
  });

  it.each(["rename", "delete"])("keeps a committed %s when an older read completes", async (operation) => {
    const store = createClientQueryStore();
    const before = [{ id: "one", title: "Old" }];
    const after = operation === "rename" ? [{ id: "one", title: "Saved" }] : [];
    await store.fetchQuery("conversations", async () => before);
    const response = deferred<typeof before>();
    const reading = store.fetchQuery("conversations", () => response.promise);

    store.mutate(() => true, () => after);
    response.resolve(before);
    await reading;

    expect(store.getSnapshot("conversations")).toMatchObject({
      data: after, error: null, isLoading: false, isRefreshing: false,
    });
  });

  it("ignores an older read error after a successful mutation", async () => {
    const store = createClientQueryStore();
    await store.fetchQuery("settings", async () => "A");
    const response = deferred<string>();
    const reading = store.fetchQuery("settings", () => response.promise);
    store.mutate(() => true, () => "B");
    response.reject(new Error("Old request failed"));
    await expect(reading).rejects.toThrow("Old request failed");
    expect(store.getSnapshot("settings")).toMatchObject({ data: "B", error: null });
  });

  it.each(["success", "error"])("coalesces invalidations and awaits a fresh read after stale %s", async (outcome) => {
    const store = createClientQueryStore();
    store.subscribe("settings", () => {});
    await store.fetchQuery("settings", async () => "A");
    const stale = deferred<string>();
    const fresh = deferred<string>();
    const fetcher = vi.fn(() => fresh.promise).mockImplementationOnce(() => stale.promise);
    const reading = store.fetchQuery("settings", fetcher);
    const first = Promise.all(store.revalidate());
    const second = Promise.all(store.revalidate());
    const finished = vi.fn();
    void second.then(finished);

    if (outcome === "success") stale.resolve("stale");
    else stale.reject(new Error("Stale error"));
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    expect(finished).not.toHaveBeenCalled();
    expect(store.getSnapshot("settings")).toMatchObject({ data: "A", error: null, isRefreshing: true });

    store.mutate(() => true, () => "B");
    fresh.resolve("older than B");
    await Promise.all([reading, first, second]);
    expect(store.getSnapshot("settings")).toMatchObject({ data: "B", error: null, isRefreshing: false });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("revalidates at the microtask boundary where the preceding read settles", async () => {
    const store = createClientQueryStore();
    store.subscribe("settings", () => {});
    const response = deferred<string>();
    const fetcher = vi.fn(async () => "fresh").mockImplementationOnce(() => response.promise);
    const reading = store.fetchQuery("settings", fetcher);
    const invalidation = response.promise.then(() => Promise.all(store.revalidate()));
    response.resolve("old");
    await Promise.all([reading, invalidation]);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot("settings")).toMatchObject({ data: "fresh", isRefreshing: false });
  });
});
