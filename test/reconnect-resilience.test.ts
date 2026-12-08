// Reconnect-resilience tests (channel hardening, 2026-06-11).
//
// Background: on 2026-06-10 the live channel went deaf for ~2 days — the
// websocket to Burrow died but the plugin process stayed up, outbound MCP
// tools kept working, and inbound attention events silently stopped. The
// gaps: a rejected/timed-out channel join was logged once and never retried,
// and socket errors without a matching close event never re-entered the
// reconnect loop.
//
// These tests drive SuiteClient through each failure path with a fake
// phoenix module and assert that every one of them produces a fresh
// connection attempt (a new FakeSocket) instead of going quiet.

import { afterEach, describe, expect, jest, mock, test } from "bun:test";

const sockets: FakeSocket[] = [];
// Channel joins attempted across all sockets (see FakeChannel.join).
let joins = 0;
// Virtual clock for the fake-timer block: advanced by `step()`, stamped on
// each FakeSocket so tests can read the delay between connection attempts.
let virtualNow = 0;

class FakePush {
  handlers: Record<string, (reason?: unknown) => void> = {};
  receive(status: string, cb: (reason?: unknown) => void): this {
    this.handlers[status] = cb;
    return this;
  }
  trigger(status: string, reason?: unknown): void {
    this.handlers[status]?.(reason);
  }
}

class FakeChannel {
  // When set, every join is answered "ok" / "error" on a microtask, after
  // the client has chained its `.receive()` handlers.
  static autoJoinOk = false;
  static autoJoinError = false;
  joinPush = new FakePush();
  constructor(
    public topic: string,
    public params: unknown,
  ) {}
  on(): void {}
  push(): FakePush {
    return new FakePush();
  }
  join(): FakePush {
    joins += 1;
    const push = this.joinPush;
    if (FakeChannel.autoJoinOk) queueMicrotask(() => push.trigger("ok"));
    else if (FakeChannel.autoJoinError) {
      queueMicrotask(() => push.trigger("error", { reason: "refused" }));
    }
    return push;
  }
  leave(): void {}
}

class FakeSocket {
  static connectThrows = false;
  // Models phoenix's async teardown: `disconnect()` delivers this socket's
  // own close callbacks on a later tick (phoenix `teardown` ->
  // `waitForSocketClosed` -> `onConnClose`), i.e. after `connect()` has
  // already installed the replacement socket.
  static closeOnDisconnect = false;
  // Models phoenix 1.8.5 under Bun's ws shim, measured: `disconnect()` of an
  // OPEN socket fires its close callbacks synchronously, inside the call,
  // before `disconnect()` returns. A socket that already closed (a server
  // drop) emits no second close.
  static closeSyncOnDisconnect = false;
  closed = false;
  createdAt = virtualNow;
  onOpenCbs: Array<() => void> = [];
  onCloseCbs: Array<(event?: unknown) => void> = [];
  onErrorCbs: Array<(err?: unknown) => void> = [];
  onMessageCbs: Array<() => void> = [];
  connected = false;
  lastChannel: FakeChannel | null = null;

  constructor(
    public url: string,
    public opts: unknown,
  ) {
    sockets.push(this);
  }

  channel(topic: string, params: unknown): FakeChannel {
    this.lastChannel = new FakeChannel(topic, params);
    return this.lastChannel;
  }
  onOpen(cb: () => void): void {
    this.onOpenCbs.push(cb);
  }
  onClose(cb: (event?: unknown) => void): void {
    this.onCloseCbs.push(cb);
  }
  onError(cb: (err?: unknown) => void): void {
    this.onErrorCbs.push(cb);
  }
  onMessage(cb: () => void): void {
    this.onMessageCbs.push(cb);
  }
  isConnected(): boolean {
    return this.connected;
  }
  connect(): void {
    if (FakeSocket.connectThrows) {
      FakeSocket.connectThrows = false;
      throw new Error("synthetic dial failure");
    }
    this.connected = true;
  }
  disconnect(): void {
    this.connected = false;
    if (FakeSocket.closeSyncOnDisconnect && !this.closed) {
      this.deliverClose({ code: 1000, reason: "" });
    }
    if (FakeSocket.closeOnDisconnect) {
      setTimeout(() => this.deliverClose({ code: 1000, reason: "" }), 0);
    }
  }
  deliverClose(event: unknown = { code: 1006, reason: "" }): void {
    this.closed = true;
    for (const cb of this.onCloseCbs) cb(event);
  }
  deliverError(err: unknown = new Error("synthetic socket error")): void {
    for (const cb of this.onErrorCbs) cb(err);
  }
}

mock.module("phoenix", () => ({
  Socket: FakeSocket,
  Channel: FakeChannel,
}));

const { SuiteClient } = await import("../src/suite-client.ts");

function makeClient() {
  return new SuiteClient(
    {
      url: "ws://localhost/socket",
      runtimeId: "test-runtime",
      token: "test-token",
      reconnectIntervalMs: 1,
      maxReconnectIntervalMs: 4,
    },
    {
      onAttention: () => {},
      onDisconnect: () => {},
    },
  );
}

async function settle(ms = 25): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

describe("SuiteClient reconnect resilience", () => {
  test("a rejected channel join schedules a reconnect instead of going quiet", async () => {
    sockets.length = 0;
    const client = makeClient();
    client.connect();
    expect(sockets.length).toBe(1);

    sockets[0]!.lastChannel!.joinPush.trigger("error", { reason: "stale token" });
    await settle();

    expect(sockets.length).toBeGreaterThanOrEqual(2);
    client.disconnect();
  });

  test("a timed-out channel join schedules a reconnect", async () => {
    sockets.length = 0;
    const client = makeClient();
    client.connect();

    sockets[0]!.lastChannel!.joinPush.trigger("timeout");
    await settle();

    expect(sockets.length).toBeGreaterThanOrEqual(2);
    client.disconnect();
  });

  test("a socket error without a close event schedules a reconnect", async () => {
    sockets.length = 0;
    const client = makeClient();
    client.connect();

    for (const cb of sockets[0]!.onErrorCbs) cb(new Error("boom"));
    await settle();

    expect(sockets.length).toBeGreaterThanOrEqual(2);
    client.disconnect();
  });

  test("error followed by close arms only one reconnect timer (dedupe)", async () => {
    sockets.length = 0;
    const client = makeClient();
    client.connect();

    for (const cb of sockets[0]!.onErrorCbs) cb(new Error("boom"));
    for (const cb of sockets[0]!.onCloseCbs) cb({ code: 1006 });
    // Both fired before the (1ms) timer ran — only one reconnect may land
    // in this window.
    await settle(10);

    expect(sockets.length).toBe(2);
    client.disconnect();
  });

  test("a synchronous dial failure keeps the retry loop alive", async () => {
    sockets.length = 0;
    FakeSocket.connectThrows = true;

    const client = makeClient();
    client.connect(); // first dial throws inside connect()
    await settle();

    // The throw was caught and a fresh attempt was made.
    expect(sockets.length).toBeGreaterThanOrEqual(2);
    expect(sockets.at(-1)!.connected).toBe(true);
    client.disconnect();
  });

  test("disconnect() stops the loop for good", async () => {
    sockets.length = 0;
    const client = makeClient();
    client.connect();
    client.disconnect();

    for (const cb of sockets[0]!.onCloseCbs) cb({ code: 1000 });
    await settle();

    expect(sockets.length).toBe(1);
  });
});

// ── Stale socket events after a reconnect ─────────────────────────────────
//
// `connect()` disconnects the previous socket and installs a new one, but
// phoenix delivers the old socket's close asynchronously, after the
// replacement exists. If that late close (or error) still schedules a
// reconnect, the client tears down its healthy new session, whose own
// teardown close then schedules the next one: one forced drop becomes a
// join every backoff interval, forever. These tests run with
// production-like backoff under fake timers.

type Client = InstanceType<typeof SuiteClient>;

function makeProdBackoffClient(): Client {
  return new SuiteClient(
    {
      url: "ws://localhost/socket",
      runtimeId: "test-runtime",
      token: "test-token",
      reconnectIntervalMs: 1000,
      maxReconnectIntervalMs: 30000,
    },
    {
      onAttention: () => {},
      onDisconnect: () => {},
    },
  );
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

// Step fake time in 100 ms slices, flushing microtasks between slices so
// auto-join replies and async teardown closes interleave as they would live.
async function step(ms: number): Promise<void> {
  await flushMicrotasks();
  for (let elapsed = 0; elapsed < ms; elapsed += 100) {
    virtualNow += 100;
    jest.advanceTimersByTime(100);
    await flushMicrotasks();
  }
}

function spyScheduleReconnect(client: Client): { calls: number } {
  const counter = { calls: 0 };
  const c = client as any;
  const orig = c.scheduleReconnect.bind(client);
  c.scheduleReconnect = mock(() => {
    counter.calls += 1;
    orig();
  });
  return counter;
}

function reconnectTimerArmed(client: Client): boolean {
  return (client as any).reconnectTimer != null;
}

describe("stale socket events after a reconnect", () => {
  let client: Client | null = null;

  function start(): Client {
    sockets.length = 0;
    joins = 0;
    virtualNow = 0;
    jest.useFakeTimers();
    client = makeProdBackoffClient();
    return client;
  }

  afterEach(() => {
    client?.disconnect();
    client = null;
    FakeSocket.closeOnDisconnect = false;
    FakeSocket.closeSyncOnDisconnect = false;
    FakeChannel.autoJoinOk = false;
    FakeChannel.autoJoinError = false;
    jest.useRealTimers();
  });

  async function forcedDropThenRejoin(c: Client): Promise<{ calls: number }> {
    c.connect();
    sockets[0]!.lastChannel!.joinPush.trigger("ok");
    // The forced server drop.
    sockets[0]!.deliverClose({ code: 1006, reason: "" });
    const spy = spyScheduleReconnect(c);
    await step(1000);
    expect(sockets.length).toBe(2);
    sockets[1]!.lastChannel!.joinPush.trigger("ok");
    await flushMicrotasks();
    spy.calls = 0;
    return spy;
  }

  test("timer-driven reconnect: the replaced socket's close does not schedule another reconnect", async () => {
    const c = start();
    const spy = await forcedDropThenRejoin(c);

    // The late teardown close of the socket connect() already replaced.
    sockets[0]!.deliverClose({ code: 1000, reason: "" });

    expect(spy.calls).toBe(0);
    expect(reconnectTimerArmed(c)).toBe(false);
    await step(60_000);
    expect(sockets.length).toBe(2);
  });

  test("one forced drop yields exactly one join over 60 s", async () => {
    FakeSocket.closeOnDisconnect = true;
    FakeChannel.autoJoinOk = true;
    const c = start();
    c.connect();
    await flushMicrotasks();
    expect(joins).toBe(1);
    joins = 0;

    sockets[0]!.deliverClose({ code: 1006, reason: "" });
    await step(60_000);

    expect(joins).toBe(1);
    expect(sockets.length).toBe(2);
  });

  test("replaced socket's error does not schedule a reconnect", async () => {
    const c = start();
    const spy = await forcedDropThenRejoin(c);

    sockets[0]!.deliverError(new Error("late error from replaced socket"));

    expect(spy.calls).toBe(0);
    expect(reconnectTimerArmed(c)).toBe(false);
    await step(60_000);
    expect(sockets.length).toBe(2);
  });

  test("disconnect() then connect() before the old close lands schedules nothing extra", async () => {
    FakeChannel.autoJoinOk = true;
    const c = start();
    c.connect();
    await flushMicrotasks();
    joins = 0;

    c.disconnect();
    // `stopped` is reset to false here, before socket[0]'s close arrives.
    c.connect();
    await flushMicrotasks();
    expect(joins).toBe(1);

    sockets[0]!.deliverClose({ code: 1000, reason: "" });

    expect(reconnectTimerArmed(c)).toBe(false);
    await step(60_000);
    expect(joins).toBe(1);
    expect(sockets.length).toBe(2);
  });

  test("backoff unchanged: 1s,2s,4s... capped at 30s, reset only on a successful join", async () => {
    FakeChannel.autoJoinError = true;
    const c = start();
    c.connect();

    // Seven refused joins -> seven reconnects.
    await step(1000 + 2000 + 4000 + 8000 + 16000 + 30000 + 30000);
    const delays = sockets.slice(1).map((s, i) => s.createdAt - sockets[i]!.createdAt);
    expect(delays).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000]);

    // One join succeeds, then the socket drops: backoff is back at base.
    FakeChannel.autoJoinError = false;
    FakeChannel.autoJoinOk = true;
    await step(30000);
    const joined = sockets.at(-1)!;
    expect(sockets.length).toBe(9);
    joined.deliverClose({ code: 1006, reason: "" });
    await step(1000);
    expect(sockets.length).toBe(10);
    expect(sockets.at(-1)!.createdAt - joined.createdAt).toBe(1000);
  });

  // ── Synchronous close inside disconnect() (Bun's ws shim) ─────────────
  //
  // The loop needs a reconnect that starts while the old socket is still
  // OPEN: connect() then disconnects it and, under Bun, its close fires
  // inside that call. If `this.socket` still points at the old socket at
  // that moment, the identity guard passes and a reconnect is re-armed.

  async function syncCloseReconnectFrom(
    trigger: (c: Client) => void,
  ): Promise<{ c: Client; spy: { calls: number } }> {
    FakeSocket.closeSyncOnDisconnect = true;
    const c = start();
    c.connect();
    trigger(c);
    expect(reconnectTimerArmed(c)).toBe(true);
    const spy = spyScheduleReconnect(c);
    // The timer fires; connect() disconnects socket[0], which is still open.
    await step(1000);
    expect(sockets.length).toBe(2);
    expect(sockets[0]!.closed).toBe(true);
    return { c, spy };
  }

  test("sync close: reconnect after a socket error (old socket open) does not re-arm from the replaced socket's close", async () => {
    const { c, spy } = await syncCloseReconnectFrom(() => {
      sockets[0]!.lastChannel!.joinPush.trigger("ok");
      sockets[0]!.deliverError(new Error("half-open"));
    });
    expect(spy.calls).toBe(0);
    expect(reconnectTimerArmed(c)).toBe(false);
    sockets[1]!.lastChannel!.joinPush.trigger("ok");
    await step(60_000);
    expect(sockets.length).toBe(2);
  });

  test("sync close: reconnect after a refused join (old socket open) does not re-arm from the replaced socket's close", async () => {
    const { c, spy } = await syncCloseReconnectFrom(() => {
      sockets[0]!.lastChannel!.joinPush.trigger("error", { reason: "refused" });
    });
    expect(spy.calls).toBe(0);
    expect(reconnectTimerArmed(c)).toBe(false);
    sockets[1]!.lastChannel!.joinPush.trigger("ok");
    await step(60_000);
    expect(sockets.length).toBe(2);
  });

  test("sync close: one socket error (old socket open) yields exactly one join over 60 s", async () => {
    FakeSocket.closeSyncOnDisconnect = true;
    FakeChannel.autoJoinOk = true;
    const c = start();
    c.connect();
    await flushMicrotasks();
    joins = 0;

    sockets[0]!.deliverError(new Error("half-open"));
    await step(60_000);

    expect(joins).toBe(1);
    expect(sockets.length).toBe(2);
  });

  test("sync close: join timeout with the socket open yields exactly one join over 60 s", async () => {
    FakeSocket.closeSyncOnDisconnect = true;
    const c = start();
    c.connect();
    // The rejoin blocks server-side and times out; the socket stays open.
    sockets[0]!.lastChannel!.joinPush.trigger("timeout");
    joins = 0;
    // The server recovers: every later join succeeds.
    FakeChannel.autoJoinOk = true;
    await step(60_000);

    expect(joins).toBe(1);
    expect(sockets.length).toBe(2);
  });

  test("sync close: connect() over a live socket schedules nothing extra", async () => {
    FakeSocket.closeSyncOnDisconnect = true;
    FakeChannel.autoJoinOk = true;
    const c = start();
    c.connect();
    await flushMicrotasks();
    joins = 0;

    // `stopped` is false and socket[0] is open; its close fires inside here.
    c.connect();
    await flushMicrotasks();

    expect(sockets[0]!.closed).toBe(true);
    expect(reconnectTimerArmed(c)).toBe(false);
    await step(60_000);
    expect(joins).toBe(1);
    expect(sockets.length).toBe(2);
  });

  test("sync close: disconnect() fires the close inside the call and schedules nothing", async () => {
    FakeSocket.closeSyncOnDisconnect = true;
    FakeChannel.autoJoinOk = true;
    const c = start();
    c.connect();
    await flushMicrotasks();

    c.disconnect();
    expect(sockets[0]!.closed).toBe(true);
    expect(reconnectTimerArmed(c)).toBe(false);
    await step(60_000);
    expect(sockets.length).toBe(1);
  });
});
