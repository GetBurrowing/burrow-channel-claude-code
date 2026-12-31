// Where an agent's permission requests may be posted (task 01a2caea).
//
// A request names a tool, a command and paths. In a channel that is shared
// with another install, that install reads it. So a shared channel is never
// chosen, not even after a local mention there, and a message from another
// install never changes the choice. Without an unshared space nothing is
// posted; the terminal dialog is always open.
//
// In memory and without I/O: `index.ts` owns the one instance and hands in
// the function that posts.

import type { AttentionPayload } from "./suite-client.ts";

const MAX_CANDIDATES = 20;

/** The `code` core answers when the channel is shared at the moment of posting. */
const SPACE_SHARED_CODE = "space_shared";

// How core wraps a peer's text (`core:apps/platform/lib/platform/security/
// external_content.ex`): a start marker with 16 hex digits, then the source.
const PEER_WRAPPER_RE = /<<<EXTERNAL_UNTRUSTED_CONTENT id="[0-9a-f]{16}">>>\r?\nSource: Burrow peer/i;

/**
 * Whether another install wrote this message.
 *
 * Core says so in `signal.from_other_install`. Only when that is missing (an
 * older core, or a frame that is not about a chat message) is the wrapper the
 * evidence, together with the author type. The type alone is not: the task
 * router's messages have it too, and they do choose their space.
 */
export function isFromOtherInstall(payload: AttentionPayload): boolean {
  const said = payload.signal?.from_other_install;
  if (said !== undefined) return said === true;
  return (
    payload.message?.author_type === "system" && PEER_WRAPPER_RE.test(payload.message.content ?? "")
  );
}

/** The unshared spaces a request may go to, and the spaces known to be shared. */
export class PermissionSpaces {
  // Newest first, each once.
  private unshared: string[] = [];
  private shared = new Set<string>();

  /** Learn from one attention frame. */
  observe(payload: AttentionPayload): void {
    // The top level ONLY, never `signal.metadata`. A background dispatch that
    // names a space in its metadata must not move where a request is posted:
    // that would send it to a space the human isn't watching.
    const spaceId = payload.signal?.space_id;
    if (!spaceId) return;

    const spaceShared = payload.signal.space_shared;
    if (isFromOtherInstall(payload) || (spaceShared !== undefined && spaceShared !== false)) {
      this.markShared(spaceId);
      return;
    }

    if (spaceShared === false) this.shared.delete(spaceId);
    // An older core doesn't say. What is known to be shared stays out.
    else if (this.shared.has(spaceId)) return;

    this.unshared = [spaceId, ...this.unshared.filter((id) => id !== spaceId)].slice(
      0,
      MAX_CANDIDATES,
    );
  }

  markShared(spaceId: string): void {
    this.shared.add(spaceId);
    this.unshared = this.unshared.filter((id) => id !== spaceId);
  }

  /** Newest first. */
  candidates(): readonly string[] {
    return this.unshared;
  }
}

/**
 * Post one permission request to the newest unshared space. Never rejects.
 *
 * Only a `space_shared` refusal moves on to the next space: it proves nothing
 * was stored. After any other failure it stops, because a post that timed out
 * may exist, and a second one would be a duplicate.
 *
 * The log lines carry no error text and nothing of the request.
 */
export async function postPermissionRequest(
  spaces: PermissionSpaces,
  post: (spaceId: string) => Promise<unknown>,
  log: (line: string) => void,
): Promise<void> {
  const tried = new Set<string>();
  while (true) {
    // Read again each time: a frame may have arrived while a post was pending.
    const spaceId = spaces.candidates().find((id) => !tried.has(id));
    if (!spaceId) {
      log("permission request not posted: no unshared space; answer it in the terminal");
      return;
    }
    tried.add(spaceId);

    try {
      await post(spaceId);
      return;
    } catch (err) {
      if ((err as { code?: unknown } | null)?.code !== SPACE_SHARED_CODE) {
        log("permission request may not have been posted; answer it in the terminal");
        return;
      }
      spaces.markShared(spaceId);
    }
  }
}
