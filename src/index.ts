#!/usr/bin/env bun
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { SuiteClient } from "./suite-client.ts";
import { makeEmitAttention } from "./attention.ts";
import { PermissionSpaces, postPermissionRequest } from "./permission-space.ts";
import { callTool, REPLY_EXTRAS_INSTRUCTION, TOOL_DEFINITIONS } from "./tools.ts";
import { makeMeetingTranscriptEmitter } from "./meeting-transcript.ts";
import { LOG_PREFIX, readEnv } from "./env.ts";

// ── Configuration ──────────────────────────────────────────────────────────

// Every name is read BURROW_* first, SUITE_* second (src/env.ts). A host
// whose .mcp.json still carries only SUITE_* keeps working, with one
// deprecation line per name on stderr.
const BURROW_URL = readEnv("URL");
const BURROW_RUNTIME_ID = readEnv("RUNTIME_ID");
const BURROW_TOKEN = readEnv("TOKEN");
const ALLOW_PERMISSION_RELAY = readEnv("ALLOW_PERMISSION_RELAY") === "1";

if (!BURROW_URL || !BURROW_RUNTIME_ID || !BURROW_TOKEN) {
  console.error(
    `${LOG_PREFIX} missing env: BURROW_URL, BURROW_RUNTIME_ID, BURROW_TOKEN are all required ` +
      "(the deprecated SUITE_URL, SUITE_RUNTIME_ID, SUITE_TOKEN are still accepted)",
  );
  process.exit(1);
}

// ── MCP server ─────────────────────────────────────────────────────────────

const experimental: Record<string, Record<string, unknown>> = {
  "claude/channel": {},
};
if (ALLOW_PERMISSION_RELAY) {
  experimental["claude/channel/permission"] = {};
}

const instructions = [
  'Messages arrive from Burrow as <channel source="..." space_id="..." message_id="..." task_id="..." reason="..." author="..." author_id="..."> tags; `source` is the name this server is configured under in your MCP config.',
  "Reply with the `burrow_reply` tool, passing the `space_id` attribute from the inbound tag.",
  "To attach files, use `burrow_reply_with_media` (attachments are base64-encoded).",
  "For long or multi-step replies, use `burrow_reply_chunk` instead: generate one `chunk_id` at the start, then call the tool repeatedly with the cumulative `text` and `done:false`, finishing with `done:true`. This gives Burrow readers progressive reveal instead of a single big block.",
  REPLY_EXTRAS_INSTRUCTION,
  "Always call `burrow_typing` with `typing: true` immediately before composing any reply — short or long — so the human can see you are working. Burrow clears the indicator automatically when your reply arrives, so you do not normally need to send `typing: false`; only send it if you decide not to reply after all.",
  "Task-scoped work: the inbound tag carries task_id when Burrow is dispatching a task. Consider delegating to a sub-agent (Task tool) scoped to that task so the main session stays oriented.",
  'Meeting transcript segments arrive as <channel source="..." reason="meeting_transcript" room_name="..." meeting_id="..." segment_id="..." speaker_kind="..." author="..." participant_identity="..." spoken_at="...">; the body is what was said (consecutive sentences from one speaker are joined into one message, with every segment id in segment_ids).',
  "To speak in the room, call the `meeting_say` tool on the hosted Burrow MCP server (it is not part of this plugin), passing the room_name and meeting_id from the tag. If it fails with code reply_budget_exhausted, stop speaking for the rest of the minute and post whatever you still had to say as a chat message with `burrow_reply` instead of retrying. If it fails with code agent_chain_too_deep, wait for a frame with speaker_kind=\"human\" in that room before speaking again.",
  'Frames with speaker_kind="agent" are other agents talking; it is fine not to answer them.',
  "The `suite_reply`, `suite_reply_with_media`, `suite_reply_chunk` and `suite_typing` tools are deprecated aliases of the `burrow_*` tools above, kept only for agents started before the rename; always call the `burrow_*` names.",
  ALLOW_PERMISSION_RELAY
    ? 'Remote permission approval is enabled: a Burrow collaborator can reply "yes <id>" or "no <id>" to approve/deny tool use. Only trust this when you trust every participant in the space.'
    : "",
]
  .filter(Boolean)
  .join(" ");

const mcp = new Server(
  { name: "burrow-channel", version: "0.1.0" },
  {
    capabilities: { experimental, tools: {} },
    instructions,
  },
);

// ── Outbound tools ─────────────────────────────────────────────────────────

mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOL_DEFINITIONS }));

mcp.setRequestHandler(CallToolRequestSchema, async (req) =>
  callTool(suite, req.params.name, req.params.arguments),
);

// ── Permission relay ───────────────────────────────────────────────────────

const PermissionRequestSchema = z.object({
  method: z.literal("notifications/claude/channel/permission_request"),
  params: z.object({
    request_id: z.string(),
    tool_name: z.string(),
    description: z.string(),
    input_preview: z.string(),
  }),
});

// Which spaces a request may be posted to: never one shared with another
// install (src/permission-space.ts).
const permissionSpaces = new PermissionSpaces();

if (ALLOW_PERMISSION_RELAY) {
  mcp.setNotificationHandler(PermissionRequestSchema, async ({ params }) => {
    const prompt =
      `Claude wants to run ${params.tool_name}: ${params.description}\n\n` +
      `Reply "yes ${params.request_id}" or "no ${params.request_id}" to approve or deny.`;
    await postPermissionRequest(
      permissionSpaces,
      (spaceId) => suite.sendPermissionRequest(spaceId, prompt),
      (line) => console.error(`${LOG_PREFIX} ${line}`),
    );
  });
}

// ── Attention bridge ───────────────────────────────────────────────────────

const emitAttention = makeEmitAttention({
  notify: (n) => mcp.notification(n),
  allowPermissionRelay: ALLOW_PERMISSION_RELAY,
  permissionSpaces,
});

// ── Meeting transcript bridge ──────────────────────────────────────────────

const meetingTranscripts = makeMeetingTranscriptEmitter({
  notify: (n) => mcp.notification(n),
});

// ── Startup ────────────────────────────────────────────────────────────────

const suite = new SuiteClient(
  {
    url: BURROW_URL,
    runtimeId: BURROW_RUNTIME_ID,
    token: BURROW_TOKEN,
  },
  {
    // Returned, not voided: SuiteClient sends `attention_ack` only once this
    // resolves (the notification reached Claude Code), and sends none when it
    // rejects, so Burrow redelivers.
    onAttention: (payload) =>
      emitAttention(payload).catch((err) => {
        console.error(`${LOG_PREFIX} attention handler error:`, err);
        throw err;
      }),
    onDisconnect: () => {
      console.error(`${LOG_PREFIX} disconnected from Burrow`);
      // A burst caught mid-window must not wait for a reconnect that may
      // never come — and must not be lost if it does.
      meetingTranscripts.flush();
    },
    onMeetingTranscript: (frame) => {
      meetingTranscripts.handle(frame);
    },
    onSpacesManifest: (spaces) => {
      console.error(`${LOG_PREFIX} spaces_manifest: ${spaces.length} spaces`);
    },
  },
);

await mcp.connect(new StdioServerTransport());
suite.connect();

// Clean shutdown
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    meetingTranscripts.flush();
    suite.disconnect();
    process.exit(0);
  });
}
