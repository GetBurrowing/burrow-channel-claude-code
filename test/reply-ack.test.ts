// Reply-ack tests (task 01a09415, stage 3).
//
// Before this change `sendReply` was `this.channel?.push("reply", …)` with no
// `.receive()` handler, and the tool layer returned the literal string "sent"
// synchronously. An authorization refusal, a timeout, and a null channel were
// all indistinguishable from success. These tests pin the three outcomes.
//
// The 'ok' case is the positive control: without it, a bridge that failed
// EVERY send would still satisfy the two failure assertions.

import { describe, expect, mock, test } from "bun:test";
import { replyResult } from "../src/reply-result.ts";

const SPACE = "0199aaaa-bbbb-cccc-dddd-eeeeffff0001";

class FakePush {
  handlers: Record<string, (payload?: unknown) => void> = {};
  receive(status: string, cb: (payload?: unknown) => void): this {
    this.handlers[status] = cb;
    return this;
  }
  trigger(status: string, payload?: unknown): void {
    this.handlers[status]?.(payload);
  }
}

class FakeChannel {
  joinPush = new FakePush();
  pushes: FakePush[] = [];
  lastPush: FakePush | null = null;
  lastEvent: string | null = null;
  lastPayload: unknown = null;
  lastTimeout: number | undefined;
  constructor(
    public topic: string,
    public params: unknown,
  ) {}
  on(): void {}
  push(event: string, payload: unknown, timeout?: number): FakePush {
    this.lastEvent = event;
    this.lastPayload = payload;
    this.lastTimeout = timeout;
    this.lastPush = new FakePush();
    this.pushes.push(this.lastPush);
    return this.lastPush;
  }
  join(): FakePush {
    return this.joinPush;
  }
  leave(): void {}
}

class FakeSocket {
  lastChannel: FakeChannel | null = null;
  connected = false;
  constructor(
    public url: string,
    public opts: unknown,
  ) {}
  channel(topic: string, params: unknown): FakeChannel {
    this.lastChannel = new FakeChannel(topic, params);
    return this.lastChannel;
  }
  closeCb: ((e?: unknown) => void) | null = null;
  onOpen(): void {}
  onClose(cb: (e?: unknown) => void): void {
    this.closeCb = cb;
  }
  onError(): void {}
  onMessage(): void {}
  isConnected(): boolean {
    return this.connected;
  }
  connect(): void {
    this.connected = true;
  }
  disconnect(): void {
    this.connected = false;
  }
}

mock.module("phoenix", () => ({ Socket: FakeSocket, Channel: FakeChannel }));

const { SuiteClient } = await import("../src/suite-client.ts");

function makeClient() {
  return new SuiteClient(
    {
      url: "ws://localhost/socket",
      runtimeId: "test-runtime",
      token: "test-token",
      reconnectIntervalMs: 1_000_000,
      maxReconnectIntervalMs: 1_000_000,
      replyJoinWaitMs: 20,
    },
    { onAttention: () => {}, onDisconnect: () => {} },
  );
}

/** Connect and force the client into the joined state the tests need. */
function joinedClient(): { client: any; channel: FakeChannel } {
  const client: any = makeClient();
  client.connect();
  const channel = client.socket.lastChannel as FakeChannel;
  client.channelJoined = true;
  return { client, channel };
}

describe("sendReply awaits the server ack", () => {
  test("a push answered with 'error' rejects, and the rejection carries the server's text and recoverable flag", async () => {
    const { client, channel } = joinedClient();
    const promise = client.sendReply(SPACE, "hello");
    channel.lastPush!.trigger("error", {
      error: `Access denied: agent is not a participant in space ${SPACE}`,
      recoverable: false,
    });

    await expect(promise).rejects.toThrow(SPACE);
    client.disconnect();
  });

  test("a push answered with 'ok' resolves with the server's message_id (positive control)", async () => {
    const { client, channel } = joinedClient();
    const promise = client.sendReply(SPACE, "hello");
    expect(channel.lastEvent).toBe("reply");
    channel.lastPush!.trigger("ok", { message_id: "msg-123" });

    await expect(promise).resolves.toMatchObject({ message_id: "msg-123" });
    client.disconnect();
  });

  test("a push is given an explicit timeout so a silent server cannot hang the caller forever", async () => {
    const { client, channel } = joinedClient();
    const promise = client.sendReply(SPACE, "hello");
    expect(typeof channel.lastTimeout).toBe("number");
    channel.lastPush!.trigger("timeout");

    await expect(promise).rejects.toThrow(SPACE);
    client.disconnect();
  });

  test("a null channel rejects rather than resolving", async () => {
    const client: any = makeClient();
    expect(client.channel).toBeNull();
    await expect(client.sendReply(SPACE, "hello")).rejects.toThrow(/not connected to Burrow/);
  });

  test("an existing-but-unjoined channel also rejects", async () => {
    const client: any = makeClient();
    client.connect();
    expect(client.channel).not.toBeNull();
    await expect(client.sendReply(SPACE, "hello")).rejects.toThrow(/not connected to Burrow/);
    client.disconnect();
  });
});

describe("a reply is never reported as sent without a message row (2026-11-18 lost reply)", () => {
  test("an 'ok' ack with NO message_id rejects instead of resolving", async () => {
    const { client, channel } = joinedClient();
    const promise = client.sendReply(SPACE, "hello");
    channel.lastPush!.trigger("ok", {});
    await expect(promise).rejects.toThrow(/without a message_id/);
    client.disconnect();
  });

  test("a socket close unjoins the channel, so the next reply is not pushed into the dead connection", async () => {
    const { client, channel } = joinedClient();
    client.socket.closeCb?.({ code: 1006 });
    expect(client.channelJoined).toBe(false);
    const before = channel.pushes.length;
    await expect(client.sendReply(SPACE, "hello")).rejects.toThrow(/not connected to Burrow/);
    expect(channel.pushes.length).toBe(before);
    client.disconnect();
  });

  test("a reply issued mid-rejoin waits for the join and is then pushed and acked", async () => {
    const client: any = new SuiteClient(
      {
        url: "ws://localhost/socket",
        runtimeId: "test-runtime",
        token: "test-token",
        reconnectIntervalMs: 1_000_000,
        maxReconnectIntervalMs: 1_000_000,
        replyJoinWaitMs: 5_000,
      },
      { onAttention: () => {}, onDisconnect: () => {} },
    );
    client.connect();
    const channel = client.socket.lastChannel as FakeChannel;
    const promise = client.sendReply(SPACE, "hello");
    expect(channel.pushes.length).toBe(0);

    channel.joinPush.trigger("ok");
    await Promise.resolve();
    expect(channel.lastEvent).toBe("reply");
    channel.lastPush!.trigger("ok", { message_id: "msg-after-join" });

    await expect(promise).resolves.toMatchObject({ message_id: "msg-after-join" });
    client.disconnect();
  });
});

describe("replyResult maps the ack onto an MCP tool result", () => {
  test("an ack with no message_id is an error that says NOT POSTED, never 'sent'", async () => {
    const result = await replyResult(() => Promise.resolve({}), SPACE, "hello");
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/^NOT POSTED/);
    expect(result.content[0]!.text).not.toContain("sent (");
  });

  test("a timeout is reported as NOT POSTED with retry advice", async () => {
    const err = Object.assign(new Error("timed out after 10000ms"), { recoverable: true });
    const result = await replyResult(() => Promise.reject(err), SPACE, "hello");
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/^NOT POSTED/);
    expect(result.content[0]!.text).toContain("Retry");
  });

  test("a rejection produces isError with the server's own error text, the space_id, and recoverable: false", async () => {
    const err = new Error(
      `Access denied: agent is not a participant in space ${SPACE}`,
    ) as Error & { recoverable?: boolean };
    err.recoverable = false;

    const result = await replyResult(
      () => Promise.reject(err),
      SPACE,
      "hello",
    );

    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain(SPACE);
    expect(result.content[0]!.text).toContain("recoverable: false");
    expect(result.content[0]!.text).not.toBe("sent");
  });

  test("a resolution returns the message_id receipt, not the bare string 'sent'", async () => {
    const result = await replyResult(
      () => Promise.resolve({ message_id: "msg-456" }),
      SPACE,
      "hello",
    );

    expect(result.isError).toBeUndefined();
    expect(result.content[0]!.text).toBe("sent (message_id msg-456)");
  });

  test("the reply_chunk finalizer keeps its own prefix while still surfacing the receipt", async () => {
    const result = await replyResult(
      () => Promise.resolve({ message_id: "msg-789" }),
      SPACE,
      "hello",
      "chunk abc finalized and persisted",
    );

    expect(result.content[0]!.text).toContain("chunk abc finalized and persisted");
    expect(result.content[0]!.text).toContain("msg-789");
  });
});

describe("sendPermissionRequest", () => {
  test("pushes a marked reply, and a refusal keeps core's code", async () => {
    const { client, channel } = joinedClient();
    const pending = client.sendPermissionRequest(SPACE, "May I?");
    expect(channel.lastEvent).toBe("reply");
    expect(channel.lastPayload).toEqual({
      space_id: SPACE,
      content: "May I?",
      permission_request: true,
    });

    channel.lastPush!.trigger("error", {
      error: "Permission requests are not posted here.",
      code: "space_shared",
      recoverable: false,
    });
    const err = await pending.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).toMatchObject({ code: "space_shared", recoverable: false });
  });

  test("the reply tools never set the mark, even when a caller passes it", async () => {
    const { client, channel } = joinedClient();
    const { callTool } = await import("../src/tools.ts");
    const args = { space_id: SPACE, content: "hi", permission_request: true };

    for (const [tool, extra] of [
      ["burrow_reply", {}],
      ["burrow_reply_with_media", { attachments: [{ filename: "a.txt", content_type: "text/plain", data: "aGk=" }] }],
      ["burrow_reply_chunk", { chunk_id: "c1", text: "hi", done: true }],
    ] as const) {
      const before = channel.pushes.length;
      const result = callTool(client, tool, { ...args, ...extra });
      await Promise.resolve();
      // POSITIVE CONTROL: the tool did push.
      expect(channel.pushes.length).toBeGreaterThan(before);
      expect(channel.lastPayload).not.toHaveProperty("permission_request");
      channel.lastPush!.trigger("ok", { message_id: "m1" });
      await result;
    }
  });
});
