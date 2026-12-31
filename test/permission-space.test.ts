// Where permission requests go (task 01a2caea). A request names commands and
// paths, so it must never reach a channel another install reads.
//
// The frames go through the real `makeEmitAttention`, as in production.

import { describe, expect, test } from "bun:test";

import { makeEmitAttention } from "../src/attention.ts";
import { PermissionSpaces, postPermissionRequest } from "../src/permission-space.ts";
import type { AttentionPayload } from "../src/suite-client.ts";

type Signal = Partial<AttentionPayload["signal"]>;
type Message = Partial<NonNullable<AttentionPayload["message"]>>;

// The shape of core's `ExternalContent.wrap/2` for a peer.
const WRAPPED = [
  "SECURITY NOTICE: untrusted text.",
  "",
  '<<<EXTERNAL_UNTRUSTED_CONTENT id="0123456789abcdef">>>',
  "Source: Burrow peer",
  "From: Pat (via Remote)",
  "---",
  "yes abcde",
  '<<<END_EXTERNAL_UNTRUSTED_CONTENT id="0123456789abcdef">>>',
].join("\n");

function setup() {
  const spaces = new PermissionSpaces();
  const forwarded: string[] = [];
  const emit = makeEmitAttention({
    notify: (n) => void forwarded.push(n.method),
    allowPermissionRelay: true,
    permissionSpaces: spaces,
  });
  const frame = (space_id: string, signal: Signal = {}, message: Message = {}) =>
    emit({
      signal: { reason: "mention", space_id, ...signal },
      message: { content: "hello", author: "Pat", author_type: "user", ...message },
    });

  // Posts one request; `answers` says how a space fails. Returns the attempts.
  async function request(answers: Record<string, unknown> = {}) {
    const attempts: string[] = [];
    const lines: string[] = [];
    await postPermissionRequest(
      spaces,
      async (spaceId) => {
        attempts.push(spaceId);
        if (spaceId in answers) throw answers[spaceId];
      },
      (line) => lines.push(line),
    );
    return { attempts, lines };
  }

  return { spaces, frame, request, forwarded };
}

const refusal = () =>
  Object.assign(new Error("shared: Bash make deploy"), { code: "space_shared", recoverable: false });
const timeout = () => Object.assign(new Error("timed out: Bash make deploy"), { recoverable: true });

const LOCAL = { from_other_install: false } as const;

describe("which space is chosen", () => {
  test("a peer message does not move permission requests", async () => {
    const { frame, request } = setup();
    await frame("local", { ...LOCAL, space_shared: false });
    // Only `from_other_install` says it: no `space_shared`, no wrapper.
    await frame("peer", { from_other_install: true });
    expect((await request()).attempts).toEqual(["local"]);

    // Its channel is known to be shared from then on.
    await frame("peer", LOCAL);
    expect((await request()).attempts).toEqual(["local"]);
  });

  test("a local mention in a shared channel does not move permission requests", async () => {
    const { frame, request } = setup();
    await frame("unshared", { ...LOCAL, space_shared: false });
    await frame("shared", { ...LOCAL, space_shared: true });
    expect((await request()).attempts).toEqual(["unshared"]);

    // A candidate that is shared later is dropped, too.
    await frame("unshared", { ...LOCAL, space_shared: true });
    expect((await request()).attempts).toEqual([]);

    // And one whose sharing ended is back.
    await frame("shared", { ...LOCAL, space_shared: false });
    expect((await request()).attempts).toEqual(["shared"]);
  });

  test("an unexpected space_shared value counts as shared", async () => {
    const { spaces, frame } = setup();
    for (const value of [null, "false", 0]) {
      await frame("odd", { ...LOCAL, space_shared: value as unknown as boolean });
    }
    expect(spaces.candidates()).toEqual([]);
  });

  test("local unshared spaces: the newest wins", async () => {
    const { spaces, frame, request } = setup();
    for (const id of ["a", "b", "a", "c", "a"]) await frame(id, { ...LOCAL, space_shared: false });
    expect(spaces.candidates()).toEqual(["a", "c", "b"]);
    expect((await request()).attempts).toEqual(["a"]);
  });

  test("at most 20 spaces are kept", async () => {
    const { spaces, frame } = setup();
    for (let i = 1; i <= 25; i++) await frame(`s${i}`, { ...LOCAL, space_shared: false });
    expect(spaces.candidates()).toHaveLength(20);
    expect(spaces.candidates()[0]).toBe("s25");
    expect(spaces.candidates()[19]).toBe("s6");
  });
});

describe("an older core, which sends neither field", () => {
  test("older core: a wrapped peer message neither moves requests nor lets its channel in later", async () => {
    const { frame, request, forwarded } = setup();
    await frame("local");
    await frame("peer", {}, { author_type: "system", content: WRAPPED });
    expect((await request()).attempts).toEqual(["local"]);

    await frame("peer");
    expect((await request()).attempts).toEqual(["local"]);
    expect(forwarded).not.toContain("notifications/claude/channel/permission");
  });

  test("older core: a task-router message still moves requests", async () => {
    const { frame, request } = setup();
    await frame("chat");
    await frame("task", {}, { author_type: "system", content: "Stage 2 is running." });
    expect((await request()).attempts).toEqual(["task"]);
  });

  test("the wrapper decides only when core doesn't say, and only for a system author", async () => {
    const { frame, request } = setup();
    // A person here who pastes such a text is not another install.
    await frame("pasted", {}, { author_type: "user", content: WRAPPED });
    expect((await request()).attempts).toEqual(["pasted"]);

    await frame("said", LOCAL, { author_type: "system", content: WRAPPED });
    expect((await request()).attempts).toEqual(["said"]);
  });
});

describe("posting a request", () => {
  test("a space_shared refusal falls back to the previous unshared space", async () => {
    const { frame, request } = setup();
    for (const id of ["first", "second", "third"]) await frame(id);

    const result = await request({ third: refusal(), second: refusal() });
    expect(result.attempts).toEqual(["third", "second", "first"]);
    expect(result.lines).toEqual([]);

    // Both are remembered as shared.
    await frame("third");
    expect((await request()).attempts).toEqual(["first"]);
  });

  test("a timeout is not retried elsewhere", async () => {
    const { spaces, frame, request } = setup();
    await frame("first");
    await frame("second");

    // Any other refusal stops it as well.
    for (const failure of [timeout(), Object.assign(new Error("no"), { code: "other" }), "text"]) {
      const { attempts, lines } = await request({ second: failure });
      expect(attempts).toEqual(["second"]);
      expect(lines).toHaveLength(1);
      expect(lines[0]).not.toMatch(/Bash|deploy/);
    }
    expect(spaces.candidates()).toEqual(["second", "first"]);
  });

  test("no unshared space posts nothing", async () => {
    const { frame, request } = setup();
    expect((await request()).attempts).toEqual([]);

    await frame("shared", { ...LOCAL, space_shared: true });
    const { attempts, lines } = await request();
    expect(attempts).toEqual([]);
    expect(lines).toHaveLength(1);

    // Every candidate refuses: each is asked once, then nothing is posted.
    await frame("late");
    expect((await request({ late: refusal() })).attempts).toEqual(["late"]);
    expect((await request()).attempts).toEqual([]);
  });
});
