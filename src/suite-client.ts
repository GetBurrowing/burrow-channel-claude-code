// @ts-ignore phoenix ships without local type declarations
import { Socket, Channel } from "phoenix";
import WebSocket from "ws";
import pkg from "../package.json" with { type: "json" };
import { resetHistoryTracking } from "./attention.ts";
import { AttentionDedupe } from "./attention-dedupe.ts";
import { BUILD, BUILD_ERROR, PROCESS_STARTED_AT } from "./build-identity.ts";
import { normaliseFrame } from "./meeting-transcript.ts";
import type { MeetingTranscriptFrame } from "./meeting-transcript.ts";

// Federation handshake: declare what client product is connecting so the Burrow
// dispatch renderer can distinguish Claude-channel runtimes (one agent per
// connection — dispatch should suggest spawning a subagent for parallelism)
// from OpenClaw runtimes (which can host many agents per connection).
// Burrow-side treats missing client_info as "unknown" (forward compatible).
//
// ── `build` / `build_error` / `started_at` ─────────────────────────────────
//
// `build` is the LOAD-BEARING identity: the commit sha this process loaded
// (`<40-hex>`, `-dirty` appended when tracked files differed from HEAD), or
// the docker image's stamped `SUITE_CHANNEL_BUILD`. It answers "is this
// runtime on the build whose source I am reading?". `version` stays for
// humans only - it is `package.json`'s string and discriminates nothing.
// When the sha cannot be resolved, `build` is OMITTED and `build_error` says
// why, so core can tell "tried and could not" from "predates the contract".
// `started_at` is this PROCESS's start, never a connection time. All three are
// resolved once at module load (`build-identity.ts`), so a rejoin re-sends
// what the resident process loaded, not what is checked out now. Core reads
// them in runtime_channel.ex (`normalize_build/1`, `normalize_started_at/1`).
//
// ── `features` ─────────────────────────────────────────────────────────────
//
// A declared capability set: what THIS build can do, not what version it calls
// itself. Burrow persists it on the runtime row (`runtime_channel.ex`
// `resolve_client_info/1`) and reads it back through
// `AgentRuntime.client_supports?/2`.
//
// WHY NOT `version`: the field directly above is derived from `package.json`,
// and `package.json` is not a function of the code that changed. Commit
// `7288017` — the fix that made responsibility dispatches render at all — did
// not bump it, so every runtime in the field reported `0.2.0` whether it was
// fixed or broken. The version discriminated nothing precisely when it was
// needed. This list is declared HERE, in the same module that types
// `AttentionPayload.signal.prompt` and pushes `client_info` on join below, so
// the claim ships in the same build as the behaviour it claims and cannot
// drift from it. It is deliberately NOT derived from `package.json`.
//
// Semantics on the server side, worth knowing before adding an entry:
//   - matching is EXACT. `system_event_prompt_v2`, `SYSTEM_EVENT_PROMPT` and a
//     space-padded variant are all rejected, so these strings are a wire
//     contract — never "tidy" one.
//   - fail-closed. Absence reads as "not proven", never as "broken": it covers
//     both an old build and a new build that has not reconnected yet.
//   - the persisted set is REPLACED on every join, not merged, so a downgrade
//     to a build without this line correctly revokes the claim.
//
// `system_event_prompt`: this build reads a responsibility dispatch's body
// from `signal.prompt` when the payload carries no `message` key at all
// (`attention.ts`, the `payload.message?.content ?? payload.signal?.prompt`
// fallback). Builds before `7288017` read `message.content` alone and
// delivered every one of those as an empty <channel> tag.
//
// `attention_ack`: this build pushes `attention_ack {message_id}` for every
// chat attention once it has handed the message to Claude Code, and drops a
// redelivered `message_id` it has already shown (`attention-dedupe.ts`).
// Core's `Platform.Federation.DeliveryQueue.acks?/1` reads this entry: with it,
// an unacked message is redelivered on ack timeout or rejoin; without it,
// core pushes once and never tracks delivery. Declaring it without the dedupe
// would turn every redelivery into a duplicate turn.
export const CLIENT_FEATURES = ["system_event_prompt", "attention_ack"] as const;

export interface ClientInfo {
  product: "claude_channel";
  version: string;
  features: typeof CLIENT_FEATURES;
  build?: string;
  build_error?: string;
  started_at: string;
}

export const CLIENT_INFO: ClientInfo = {
  product: "claude_channel",
  version: (pkg as { version?: string }).version ?? "unknown",
  features: CLIENT_FEATURES,
  ...(BUILD !== null ? { build: BUILD } : { build_error: BUILD_ERROR ?? "build unresolved" }),
  started_at: PROCESS_STARTED_AT,
};

export interface SuiteConfig {
  url: string;
  runtimeId: string;
  token: string;
  reconnectIntervalMs?: number;
  maxReconnectIntervalMs?: number;
  /**
   * How long a reply waits for the runtime channel to (re)join before it is
   * reported as NOT posted. Default `REPLY_JOIN_WAIT_MS`.
   */
  replyJoinWaitMs?: number;
}

export interface AttentionPayload {
  signal: {
    reason: string;
    space_id?: string;
    // Both from core since task 01a2caea; an older core sends neither.
    // `space_shared` (whether the channel named by `space_id` is shared with
    // another install) comes with every top-level `space_id`, and is `true`
    // when core could not find out. `from_other_install` (whether another
    // install wrote the message) comes only with a chat message, so a task
    // router frame from a new core lacks it too.
    space_shared?: boolean;
    from_other_install?: boolean;
    task_id?: string;
    // Core lifts these to the root alongside `prompt` — `agent_responder.ex`
    // (`build_system_event_signal/2`) copies the responsibility's correlation
    // ids out of `metadata` so a federated runtime can read them without
    // digging. Both copies are sent, byte-equal; the root is the deliberate
    // named interface and `metadata` is the bag. Undeclared until now, which
    // is why `attention.ts` could only ever read the metadata copy of these
    // three while reading the root copy of `task_id` — see the resolution
    // loop's comment there.
    plan_id?: string;
    stage_id?: string;
    project_id?: string;
    task_status?: string;
    message_id?: string;
    // ── Responsibility dispatches (`reason: "system_event"`) ──────────────
    //
    // These carry NO `message` key at all. `agent_responder.ex:477`
    // (`build_system_event_signal/2`) builds the whole payload from the
    // responsibility context: the Router renders the prompt into
    // `metadata.prompt`, and line 493 lifts it to `signal.prompt` "so a
    // federated runtime can read `signal.prompt` without digging".
    prompt?: string;
    responsibility_key?: string;
    feature?: string;
    trigger_kind?: string;
    agent_id?: string;
    agent_slug?: string;
    // Correlation ids live in here, not at the top level — see
    // `router.ex:1447` (`@native_trigger_scalar_keys`). Deliberately typed
    // `unknown` so nothing reads it without narrowing: it also holds the
    // full rendered prompt, and on the chat path a frozen history snapshot.
    metadata?: Record<string, unknown>;
  };
  // OPTIONAL. Typing this as required is why the client assumed it existed
  // and read `message.content` unconditionally, which made every
  // responsibility dispatch arrive as an empty <channel> tag.
  message?: { content: string; author: string; author_id?: string; author_type?: string | null };
  history?: Array<{ content: string; author: string; role?: string }>;
  context?: Record<string, unknown>;
}

/**
 * Everything that identifies an attention event, for the ~1s dedupe window.
 *
 * The old key was `space_id:message_id:bucket`. A responsibility dispatch has
 * neither field — `space_id` isn't in `build_system_event_signal/2` and
 * `message_id` is chat-only — so it degraded to `"::<bucket>"` and ANY two
 * dispatches landing in the same second collapsed into one. Latent until the
 * `signal.prompt` fallback made these payloads reachable at all; shipping that
 * fix without this one would have traded blank wake-ups for dropped ones.
 *
 * Every added component can only make the key MORE unique, never less, so a
 * genuine Burrow retry (byte-identical payload) still collapses exactly as
 * before. Dedupe erring open is the safe direction: a duplicate wake-up is
 * visible and annoying, a dropped dispatch is silent.
 */
export function attentionIdentity(payload: AttentionPayload): string {
  const signal = payload.signal;
  const metadata = signal?.metadata ?? {};
  const str = (value: unknown): string => (typeof value === "string" ? value : "");

  return [
    signal?.space_id ?? "",
    signal?.message_id ?? "",
    signal?.responsibility_key ?? "",
    str(metadata.task_id),
    str(metadata.plan_id),
    str(metadata.stage_id),
    payload.message?.content?.slice(0, 50) ?? signal?.prompt?.slice(0, 50) ?? "",
  ].join(":");
}

export interface PermissionVerdict {
  request_id: string;
  behavior: "allow" | "deny";
}

export interface SuiteHandlers {
  // Resolves once the attention has been handed to Claude Code (the MCP
  // notification was sent). The `attention_ack` waits on it; a rejection
  // sends no ack, so core redelivers.
  onAttention: (payload: AttentionPayload) => void | Promise<void>;
  onDisconnect: () => void;
  // One final meeting transcript segment (`meeting_transcript` event). Typed
  // loosely on purpose: core may add keys, and a malformed frame must be
  // dropped by the handler, never thrown at from here.
  onMeetingTranscript?: (frame: MeetingTranscriptFrame | Record<string, unknown>) => void;
  onSpacesManifest?: (spaces: Array<{ id: string; name: string; kind: string }>) => void;
  onPermissionVerdict?: (verdict: PermissionVerdict) => void;
}

const DEFAULT_RECONNECT_MS = 1_000;
const DEFAULT_MAX_RECONNECT_MS = 30_000;

// Dead-man watchdog: a healthy Phoenix socket carries traffic at least every
// heartbeat interval (30s — heartbeat replies count), so prolonged total
// silence means the connection is dead even if the client still believes it
// is open (laptop sleep, NAT timeout, half-open TCP). The watchdog forces a
// reconnect when the socket reports disconnected or has been silent past the
// stale threshold.
const WATCHDOG_INTERVAL_MS = 30_000;
const STALE_TRAFFIC_MS = 120_000;

// Push timeout for outbound `reply` pushes. The join path calls `join()` with
// no explicit timeout, so it runs on the phoenix client default (10s) — this
// constant states that same value explicitly for the reply push so a hung
// server cannot leave an MCP tool call awaiting forever.
const PUSH_TIMEOUT_MS = 10_000;

// A reply issued while the channel is mid-rejoin (socket drop, watchdog
// reconnect) waits this long for the join instead of failing at once. Longer
// than one backoff step at the low end, short enough that a dead connection
// still answers the tool call well inside a turn.
const REPLY_JOIN_WAIT_MS = 15_000;

/** Server payload for a refused `reply` push (core runtime_channel.ex). */
export interface ReplyError {
  error?: string;
  recoverable?: boolean;
  /** Why, for a caller to act on, e.g. `space_shared`. Not every refusal has one. */
  code?: string;
  [key: string]: unknown;
}

/**
 * One optional reply annotation core refused (core `Platform.Chat.ReplyContext`).
 * The message itself still posted; only this field was not stored.
 */
export interface DroppedField {
  field: string;
  reason: string;
}

/** Server payload for an accepted `reply` push. */
export interface ReplyOk {
  message_id?: string;
  /** Present only when core refused one or more optional annotations. */
  dropped?: DroppedField[];
  [key: string]: unknown;
}

/**
 * Optional annotations on a `reply` / `reply_with_media` push (task 01a0d8de).
 *
 *   - `in_reply_to_message_id`: the Burrow message this reply answers.
 *   - `context`: one agent-written line saying what the reply answers.
 *
 * Both are validated by core and DROPPED (reported in the ack's `dropped`
 * list) rather than failing the reply, so the plugin forwards them as given.
 */
export interface ReplyExtras {
  in_reply_to_message_id?: string;
  context?: string;
}

/**
 * The extras that are actually set. An absent or undefined field is omitted
 * from the wire payload, so a reply without annotations pushes the same
 * `{space_id, content}` keys it always did.
 */
export function replyExtrasPayload(extras?: ReplyExtras): ReplyExtras {
  const out: ReplyExtras = {};
  if (extras?.in_reply_to_message_id !== undefined) {
    out.in_reply_to_message_id = extras.in_reply_to_message_id;
  }
  if (extras?.context !== undefined) out.context = extras.context;
  return out;
}

function log(msg: string): void {
  console.error(`[suite-client ${new Date().toISOString()}] ${msg}`);
}

/**
 * Phoenix WebSocket client for a Burrow runtime connection. Adapted from
 * startup-suite-channel (the OpenClaw plugin). This version is scoped down to
 * what the Claude Code channel needs: attention events in, replies / media /
 * typing / presence out. No tool surface.
 */
export class SuiteClient {
  private socket: Socket | null = null;
  private channel: Channel | null = null;
  // A channel object exists from the moment `socket.channel(...)` is called,
  // long before the join is acknowledged. Pushing on an unjoined channel is
  // silently buffered, so the tool layer needs to distinguish the two.
  private channelJoined = false;
  private typingRefusals = new Map<string, string>();
  // Separate from `typingRefusals`: the two clear on different acks, so a
  // typing ack must never erase a chunk refusal for the same space.
  private chunkRefusals = new Map<string, string>();
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  private lastTrafficAt = Date.now();
  private stopped = false;
  // Attentions WITHOUT a message_id (responsibility dispatches): ~1s bucket.
  private recentMessageIds = new Set<string>();
  // Chat attentions, by message_id. Instance-scoped so it outlives reconnects.
  private seenAttentions = new AttentionDedupe();
  // Replies waiting for the channel to (re)join. Resolved by `markJoined`.
  private joinWaiters = new Set<() => void>();

  constructor(
    private readonly config: SuiteConfig,
    private readonly handlers: SuiteHandlers,
  ) {}

  connect(): void {
    this.stopped = false;

    // Fresh socket session: re-arm per-space history injection so attentions
    // we may have missed during a disconnect can re-bring history into the
    // Claude session.
    resetHistoryTracking();

    // Detach FIRST, then tear down. phoenix may deliver the old socket's
    // close (and the old channel's close) synchronously inside
    // `disconnect()` / `leave()`: under Bun's ws shim it does, measured with
    // phoenix 1.8.5. If `this.socket` still pointed at the old socket while
    // that close ran, the identity guard in onClose would read it as the
    // current socket and re-arm a reconnect, which tears down the next
    // session the same way: a join every backoff interval, forever.
    this.detachAndTearDown();

    // Phoenix client needs a WebSocket implementation in Node/Bun
    (globalThis as any).WebSocket = WebSocket;

    this.socket = new Socket(this.config.url, {
      params: {
        runtime_id: this.config.runtimeId,
        token: this.config.token,
      },
      reconnectAfterMs: () => 999_999_999, // we handle reconnect ourselves
    });

    const socket = this.socket;
    this.lastTrafficAt = Date.now();
    log(`connecting to ${this.config.url} (attempt ${this.reconnectAttempts + 1})`);

    this.socket.onOpen(() => {
      log("socket open");
      this.lastTrafficAt = Date.now();
    });

    this.socket.onClose((event: any) => {
      // Identity guard, covering the reconnect scheduling as well as the
      // join flag. `connect()` tears down the PREVIOUS socket, and its close
      // can land synchronously inside `disconnect()` (phoenix under Bun's
      // ws shim) or on a later tick (phoenix `teardown` ->
      // `waitForSocketClosed` -> `onConnClose`). Either way it must not
      // unjoin the new channel or schedule a reconnect: that reconnect
      // would tear down the healthy session, whose own close would schedule
      // the next one, looping forever. The guard covers both timings only
      // because `detachAndTearDown()` clears `this.socket` before calling
      // `disconnect()`. Compare the emitting socket, not a client-level
      // flag: `stopped` is reset by the very `connect()` that replaced this
      // socket, so a stale close would read the new session's state and
      // pass.
      if (this.socket !== socket) return;
      // A closed socket means the channel cannot carry a push, whatever the
      // last join said. Leaving this true is how a reply was pushed into a
      // dead connection and buffered until the reconnect threw it away.
      this.channelJoined = false;
      if (!this.stopped) {
        log(`socket closed (code=${event?.code ?? "?"} reason=${event?.reason || "n/a"})`);
        this.handlers.onDisconnect();
        this.scheduleReconnect();
      }
    });

    this.socket.onError((err: any) => {
      // Same identity guard as onClose: an error from a replaced socket must
      // not unjoin the new channel or schedule a reconnect.
      if (this.socket !== socket) return;
      this.channelJoined = false;
      if (!this.stopped) {
        log(`socket error: ${err?.message ?? err}`);
        this.handlers.onDisconnect();
        // Some failure modes (rejected upgrade, DNS, half-open TCP) surface
        // as an error without a matching close event — re-enter the
        // reconnect loop from here too. scheduleReconnect dedupes, so an
        // error followed by a close only arms one timer.
        this.scheduleReconnect();
      }
    });

    // Heartbeat replies and channel events both land here; any traffic at
    // all proves the connection is alive. Defensive call: test shims may
    // not implement onMessage.
    (this.socket as any).onMessage?.(() => {
      this.lastTrafficAt = Date.now();
    });

    // The watchdog must be armed even if the dial below throws, so a
    // synchronous connect failure on the FIRST attempt (DNS down at boot,
    // bad URL) still enters the retry loop instead of leaving the client
    // permanently idle.
    this.startWatchdog();

    try {
      this.socket.connect();
      this.joinChannel();
    } catch (err) {
      log(`connect failed synchronously: ${err instanceof Error ? err.message : err}`);
      this.handlers.onDisconnect();
      this.scheduleReconnect();
    }
  }

  disconnect(): void {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    this.detachAndTearDown();
  }

  /**
   * Clear `this.channel` / `this.socket` BEFORE leaving / disconnecting the
   * old ones, so any close or error they emit, synchronously inside the call
   * or on a later tick, fails the identity guards in their handlers.
   */
  private detachAndTearDown(): void {
    const oldChannel = this.channel;
    const oldSocket = this.socket;
    this.channel = null;
    this.channelJoined = false;
    this.socket = null;
    try { oldChannel?.leave(); } catch { /* noop */ }
    try { oldSocket?.disconnect(); } catch { /* noop */ }
  }

  /**
   * Send a reply and AWAIT the server's ack.
   *
   * Before 2026-09-16 this was fire-and-forget: `this.channel?.push(...)` with
   * no `.receive()` handler, so an authorization refusal — and a null channel
   * from a disconnected socket, courtesy of the optional chain — both looked
   * exactly like success to the caller. Core now answers the `reply` push with
   * `{:reply, {:ok, %{message_id: ...}}}` or `{:reply, {:error, %{error: ...,
   * recoverable: false}}}`; this method surfaces both.
   */
  sendReply(spaceId: string, content: string, extras?: ReplyExtras): Promise<ReplyOk> {
    return this.pushAcked("reply", spaceId, {
      space_id: spaceId,
      content,
      ...replyExtrasPayload(extras),
    });
  }

  /**
   * Post an agent's permission request: a reply marked `permission_request`.
   * Core refuses it with code `space_shared` in a channel shared with another
   * install, and never sends it to one; an older core ignores the key. Only
   * the permission relay calls this. The reply tools can't set the mark:
   * `replyExtrasPayload` passes on nothing but the two annotations.
   */
  sendPermissionRequest(spaceId: string, content: string): Promise<ReplyOk> {
    return this.pushAcked("reply", spaceId, {
      space_id: spaceId,
      content,
      permission_request: true,
    });
  }

  /**
   * Push a persisted-message event and resolve ONLY on the server's ack that
   * names the created message.
   *
   * Three ways this used to report success without a message row, all closed:
   *   - fire-and-forget push (pre 01a09415): any refusal read as "sent";
   *   - an `ok` ack with no `message_id`: there is no proof a row exists, so it
   *     is now a rejection, not "sent (no message_id returned)";
   *   - a push on a channel whose socket had dropped: `channelJoined` stayed
   *     true until the reconnect timer fired, so the push went into phoenix's
   *     buffer on a channel `connect()` was about to discard. The flag now
   *     clears on socket close/error, and an unjoined channel is WAITED on
   *     (up to `replyJoinWaitMs`) rather than pushed into or failed blindly.
   */
  private pushAcked(
    event: "reply" | "reply_with_media",
    spaceId: string,
    payload: Record<string, unknown>,
  ): Promise<ReplyOk> {
    // Fast path stays synchronous: the push is on the wire before this
    // returns, exactly as before.
    if (this.channel && this.channelJoined) {
      return this.pushOn(this.channel, event, spaceId, payload);
    }
    return this.whenJoined(spaceId).then((channel) => this.pushOn(channel, event, spaceId, payload));
  }

  private pushOn(
    channel: Channel,
    event: string,
    spaceId: string,
    payload: Record<string, unknown>,
  ): Promise<ReplyOk> {
    return new Promise<ReplyOk>((resolve, reject) => {
      channel
        .push(event, payload, PUSH_TIMEOUT_MS)
        .receive("ok", (ok: ReplyOk) => {
          if (typeof ok?.message_id === "string" && ok.message_id.length > 0) {
            resolve(ok);
            return;
          }
          const err = new Error(
            `Burrow acknowledged the ${event} to space ${spaceId} without a message_id, so there is no proof a message was created`,
          ) as Error & { recoverable?: boolean };
          err.recoverable = true;
          reject(err);
        })
        .receive("error", (err: ReplyError) => {
          const error = new Error(
            err?.error ?? `reply to space ${spaceId} was refused by Burrow`,
          ) as Error & { recoverable?: boolean; code?: string };
          error.recoverable = err?.recoverable ?? false;
          if (typeof err?.code === "string") error.code = err.code;
          reject(error);
        })
        .receive("timeout", () => {
          const error = new Error(
            `timed out after ${PUSH_TIMEOUT_MS}ms waiting for Burrow to ack the reply to space ${spaceId}`,
          ) as Error & { recoverable?: boolean };
          error.recoverable = true;
          reject(error);
        });
    });
  }

  /**
   * Resolve with the joined channel, waiting up to `replyJoinWaitMs` for a
   * (re)join in progress. Rejects at once when there is no connection to wait
   * for (never connected, or `disconnect()`ed).
   */
  private whenJoined(spaceId: string): Promise<Channel> {
    const notJoined = (detail: string) => {
      const err = new Error(
        `not connected to Burrow: the runtime channel is not joined (${detail}), so the reply to space ${spaceId} was not delivered`,
      ) as Error & { recoverable?: boolean };
      err.recoverable = true;
      return err;
    };

    if (!this.socket || this.stopped) {
      return Promise.reject(notJoined("no connection"));
    }

    const waitMs = this.config.replyJoinWaitMs ?? REPLY_JOIN_WAIT_MS;
    return new Promise<Channel>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.joinWaiters.delete(onJoined);
        reject(notJoined(`waited ${waitMs}ms for a rejoin`));
      }, waitMs);
      const onJoined = () => {
        clearTimeout(timer);
        this.joinWaiters.delete(onJoined);
        if (this.channel && this.channelJoined) resolve(this.channel);
        else reject(notJoined("rejoin did not hold"));
      };
      this.joinWaiters.add(onJoined);
    });
  }

  private markJoined(): void {
    this.channelJoined = true;
    for (const waiter of [...this.joinWaiters]) waiter();
  }

  /**
   * Typing indicator — DELIBERATELY fire-and-forget.
   *
   * Core now answers this push with `{:reply, {:error, ...}}` on refusal, but
   * a failed typing indicator is cosmetic and is not worth failing or delaying
   * the reply it precedes. Nothing is awaited. The refusal is logged AND
   * recorded per-space (see `lastTypingRefusal`): logging alone left the MCP
   * caller reading an unconditional "typing on" for a space it had no access
   * to, which is the same success-shaped lie this task was filed about.
   */
  sendTyping(spaceId: string, typing: boolean): void {
    this.channel
      ?.push("typing", { space_id: spaceId, typing })
      .receive("ok", () => this.typingRefusals.delete(spaceId))
      .receive("error", (payload: ReplyError) => {
        const reason = payload?.error ?? "unknown error";
        this.typingRefusals.set(spaceId, reason);
        log(`typing indicator for space ${spaceId} refused: ${reason}`);
      });
  }

  /**
   * The most recent refusal Burrow gave for a typing push to this space, or
   * `undefined` if the last outcome was an ack (or nothing has come back yet).
   *
   * This exists because `sendTyping` is deliberately fire-and-forget: the tool
   * layer returns before any ack arrives, so it cannot report THIS call's
   * outcome. It can, however, report a refusal Burrow has ALREADY given for the
   * same space — which is what turns "typing on" from an unconditional
   * affirmative into a claim with a source. Cleared on the first ack, so a
   * space that recovers stops reporting a stale refusal.
   */
  lastTypingRefusal(spaceId: string): string | undefined {
    return this.typingRefusals.get(spaceId);
  }

  /**
   * Progressive-reveal chunk — also fire-and-forget, same rationale as
   * `sendTyping`. A chunk is an ephemeral broadcast with no persisted row;
   * the FINAL text of a chunked reply is delivered by `sendReply`, which does
   * await its ack, so a dropped chunk degrades the reveal and never the
   * message. Nothing is awaited, so a non-final chunk never blocks. The
   * refusal is logged AND recorded per-space (see `lastChunkRefusal`), so the
   * tool layer can stop reporting "appended" for a space Burrow has already
   * refused.
   */
  sendReplyChunk(spaceId: string, chunkId: string, text: string, done: boolean): void {
    this.channel
      ?.push("reply_chunk", {
        space_id: spaceId,
        chunk_id: chunkId,
        text,
        done,
      })
      .receive("ok", () => this.chunkRefusals.delete(spaceId))
      .receive("error", (payload: ReplyError) => {
        const reason = payload?.error ?? "unknown error";
        this.chunkRefusals.set(spaceId, reason);
        log(
          `reply_chunk ${chunkId} for space ${spaceId} refused: ${payload?.error ?? "unknown error"}`,
        );
      });
  }

  /**
   * The most recent refusal Burrow gave for a reply_chunk push to this space,
   * or `undefined` if the last outcome was an ack (or nothing has come back
   * yet).
   *
   * This exists because `sendReplyChunk` is deliberately fire-and-forget: the
   * tool layer returns before any ack arrives, so it cannot report THIS
   * chunk's outcome. It can, however, report a refusal Burrow has ALREADY
   * given for the same space — which is what turns "chunk appended" from an
   * unconditional affirmative into a claim with a source. Cleared on the
   * first ack, so a space that recovers stops reporting a stale refusal.
   */
  lastChunkRefusal(spaceId: string): string | undefined {
    return this.chunkRefusals.get(spaceId);
  }

  /**
   * Send a reply with attachments and AWAIT the server's ack — the same
   * treatment `sendReply` got, for the same reason: this was
   * `this.channel?.push(...)` with no receive handler, so an authorization
   * refusal and a null channel both read as success to the caller.
   */
  sendReplyWithMedia(
    spaceId: string,
    content: string,
    attachments: Array<{ filename: string; contentType: string; data: string }>,
    extras?: ReplyExtras,
  ): Promise<ReplyOk> {
    return this.pushAcked("reply_with_media", spaceId, {
      space_id: spaceId,
      content,
      ...replyExtrasPayload(extras),
      attachments: attachments.map((a) => ({
        filename: a.filename,
        content_type: a.contentType,
        data: a.data,
      })),
    });
  }

  /**
   * One inbound `attention` frame.
   *
   * With a `signal.message_id` (chat): deduped by id across reconnects, and
   * acked with `attention_ack` once the handler has handed it to Claude Code,
   * before the model works on it. A copy of an id already delivered is acked
   * again and not shown; a copy of one still in flight is dropped (the first
   * acks). A handler failure forgets the id and sends no ack, so core's
   * redelivery gets through.
   *
   * Without one (responsibility dispatches): the ~1s identity bucket, as
   * before. Core only tracks chat messages, so there is nothing to ack.
   */
  private receiveAttention(payload: AttentionPayload): void {
    const messageId = payload?.signal?.message_id;

    if (typeof messageId !== "string" || messageId.length === 0) {
      const dedupeKey = `${attentionIdentity(payload)}:${Date.now() >> 10}`;
      if (this.recentMessageIds.has(dedupeKey)) return;
      this.recentMessageIds.add(dedupeKey);
      if (this.recentMessageIds.size > 50) {
        const first = this.recentMessageIds.values().next().value;
        if (first) this.recentMessageIds.delete(first);
      }
      void Promise.resolve()
        .then(() => this.handlers.onAttention(payload))
        .catch((err) => log(`attention handler failed: ${err instanceof Error ? err.message : err}`));
      return;
    }

    const seen = this.seenAttentions.get(messageId);
    if (seen === "delivered") {
      log(`attention ${messageId} redelivered; already shown, acking again`);
      this.pushAttentionAck(messageId);
      return;
    }
    if (seen === "pending") return;

    this.seenAttentions.set(messageId, "pending");
    Promise.resolve()
      .then(() => this.handlers.onAttention(payload))
      .then(
        () => {
          this.seenAttentions.set(messageId, "delivered");
          this.pushAttentionAck(messageId);
        },
        (err) => {
          this.seenAttentions.forget(messageId);
          log(
            `attention ${messageId} not handed to Claude Code (${err instanceof Error ? err.message : err}); no ack, Burrow will redeliver`,
          );
        },
      );
  }

  /**
   * Fire-and-forget: a lost ack only costs a redelivery, which the dedupe
   * absorbs and re-acks. Pushed on the CURRENT channel, so an ack whose
   * handler resolved across a reconnect goes out on the new connection.
   */
  private pushAttentionAck(messageId: string): void {
    this.channel
      ?.push("attention_ack", { message_id: messageId })
      .receive("error", (payload: ReplyError) => {
        log(`attention_ack ${messageId} refused: ${payload?.error ?? "unknown error"}`);
      });
  }

  private joinChannel(): void {
    if (!this.socket) return;

    const topic = `runtime:${this.config.runtimeId}`;
    this.channelJoined = false;
    this.channel = this.socket.channel(topic, {
      client_info: CLIENT_INFO,
    });

    this.channel.on("attention", (payload: AttentionPayload) => {
      this.receiveAttention(payload);
    });

    // Meeting transcript segments. No dedupe here: core guarantees one frame
    // per final segment and `segment_id` is stable, and the coalescing in
    // `meeting-transcript.ts` needs every frame it is going to join.
    //
    // ── `meeting_transcript_ack` ────────────────────────────────────────────
    //
    // Core's `RuntimePresence.prove/2` stamps a capability proven only from an
    // INBOUND frame; recording its own outbound broadcast would be core
    // certifying its own send, which is the inversion the mechanism exists to
    // remove. `meeting_transcript` had no inbound frame at all, so its
    // `proven` cell read `never` for every runtime forever — including ones
    // that demonstrably could hear. This ack is that missing inbound frame.
    //
    // Two properties it must keep, or it is worse than nothing:
    //
    //   1. ONLY for a frame that really arrived and really validates. It is
    //      gated on `normaliseFrame` — the same and only check the delivery
    //      path applies — so a frame that is dropped (no text, no room_name)
    //      produces NO ack. An ack without a delivered segment would turn an
    //      honest-empty cell into a false positive.
    //   2. SYNCHRONOUS, here in the channel handler. It is a receipt for the
    //      raw inbound frame, deliberately decoupled from the 1.5s coalescing
    //      window in `meeting-transcript.ts`: the agent's session sees a
    //      coalesced burst up to `COALESCE_WINDOW_MS` later, and proof of
    //      reception should not wait on that, nor be lost if the socket dies
    //      mid-burst.
    //
    // `build` is `CLIENT_INFO.build` - the commit sha this process loaded, the
    // same value sent in `client_info` at join. Only when that could not be
    // resolved does it fall back to `CLIENT_INFO.version`, the `package.json`
    // string, which is not a function of the code (see `CLIENT_FEATURES`) and
    // so discriminates coarsely; a proof with a coarse tag is still more
    // useful than one with none.
    this.channel.on("meeting_transcript", (frame: Record<string, unknown>) => {
      const valid = normaliseFrame(frame);
      if (valid) {
        this.channel?.push("meeting_transcript_ack", {
          segment_id: valid.segment_id,
          room_name: valid.room_name,
          build: CLIENT_INFO.build ?? CLIENT_INFO.version,
        });
      }
      this.handlers.onMeetingTranscript?.(frame);
    });

    this.channel.on("spaces_manifest", (payload: { spaces: Array<{ id: string; name: string; kind: string }> }) => {
      this.handlers.onSpacesManifest?.(payload.spaces);
    });

    this.channel.on("ping", (_payload: { timestamp?: string }) => {
      this.channel?.push("pong", { timestamp: new Date().toISOString() });
    });

    // Optional: Burrow may deliver remote verdicts via a dedicated event.
    // Kept here so the channel is ready to consume if/when Burrow adds it.
    this.channel.on("permission_verdict", (payload: PermissionVerdict) => {
      this.handlers.onPermissionVerdict?.(payload);
    });

    // Channel-level errors (server crash of the channel process, kicked
    // topic) leave the socket open but the channel unusable until phoenix
    // rejoins it; the rejoin's "ok" below sets the flag again. Optional calls:
    // test shims may not implement these.
    // Identity-guarded: `connect()` leaves the PREVIOUS channel, and that
    // channel's close must not unjoin its replacement.
    const channel = this.channel;
    (channel as any).onError?.(() => {
      if (this.channel === channel) this.channelJoined = false;
    });
    (channel as any).onClose?.(() => {
      if (this.channel === channel) this.channelJoined = false;
    });

    // Join replies are identity-guarded too: a reply for a channel that
    // `connect()` has already left must not reset the backoff, mark the
    // replacement joined, or arm a reconnect for it.
    channel
      .join()
      .receive("ok", () => {
        if (this.channel !== channel) return;
        log(`joined ${topic}`);
        // Join success — not socket open — is the real "we're back":
        // reset the backoff here so a flaky join doesn't shrink delays.
        this.reconnectAttempts = 0;
        this.markJoined();
        this.lastTrafficAt = Date.now();
      })
      .receive("error", (reason: unknown) => {
        // A rejected join (stale token, runtime deregistered, server-side
        // crash) previously logged once and left inbound dead forever while
        // the socket looked healthy. Treat it as a disconnect and keep
        // retrying with backoff.
        if (this.channel !== channel) return;
        this.channelJoined = false;
        log(`failed to join ${topic}: ${JSON.stringify(reason)} — scheduling reconnect`);
        this.handlers.onDisconnect();
        this.scheduleReconnect();
      })
      .receive("timeout", () => {
        if (this.channel !== channel) return;
        this.channelJoined = false;
        log(`join ${topic} timed out — scheduling reconnect`);
        this.handlers.onDisconnect();
        this.scheduleReconnect();
      });
  }

  private startWatchdog(): void {
    if (this.watchdogTimer) return;

    this.watchdogTimer = setInterval(() => {
      if (this.stopped || this.reconnectTimer) return;

      const silentMs = Date.now() - this.lastTrafficAt;
      const connected = (this.socket as any)?.isConnected?.() ?? false;

      if (!connected || silentMs > STALE_TRAFFIC_MS) {
        log(
          `watchdog: unhealthy (connected=${connected}, silent=${Math.round(silentMs / 1000)}s) — forcing reconnect`,
        );
        this.handlers.onDisconnect();
        this.scheduleReconnect();
      }
    }, WATCHDOG_INTERVAL_MS);
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;

    const base = this.config.reconnectIntervalMs ?? DEFAULT_RECONNECT_MS;
    const max = this.config.maxReconnectIntervalMs ?? DEFAULT_MAX_RECONNECT_MS;
    const delay = Math.min(base * Math.pow(2, this.reconnectAttempts), max);

    log(`reconnect scheduled in ${delay}ms (attempt ${this.reconnectAttempts + 1})`);

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.reconnectAttempts += 1;
      try {
        this.connect();
      } catch (err) {
        // A synchronous connect failure (e.g. WebSocket constructor throw)
        // must not end the loop.
        log(`connect threw: ${err instanceof Error ? err.message : err} — rescheduling`);
        this.scheduleReconnect();
      }
    }, delay);
  }
}
