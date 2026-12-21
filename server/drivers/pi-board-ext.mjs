/**
 * Shared Pi & Oh My Pi (OMP) zero-dependency extension.
 * Loaded via `-e <path>` so Pi and OMP workers get native `post_message`,
 * `read_board`, and `swarm` tools wired to SwarmRuntime's local BoardBridge.
 */
import { callBoardBridge } from "../board-bridge.mjs";

const S = { type: "string" };
const B = { type: "boolean" };
const I = (minimum, maximum) => ({ type: "integer", minimum, ...(maximum ? { maximum } : {}) });

export default function swarmBoardExtension(pi) {
  const socketPath = process.env.SWARM_BRIDGE_SOCK || "";
  const token = process.env.SWARM_BRIDGE_TOKEN || "";
  if (!socketPath || !token || typeof pi?.registerTool !== "function") return;

  const register = (name, label, description, parameters) => {
    pi.registerTool({
      name,
      label,
      description,
      parameters,
      async execute(_toolCallId, params) {
        try {
          const res = await callBoardBridge({
            socketPath,
            token,
            tool: name,
            arguments: params && typeof params === "object" ? params : {},
          });
          return {
            content: [{ type: "text", text: String(res?.text ?? "") }],
            details: { success: Boolean(res?.success) },
            isError: !res?.success,
          };
        } catch (err) {
          return {
            content: [{ type: "text", text: `Error: ${err?.message || String(err)}` }],
            details: { success: false },
            isError: true,
          };
        }
      },
    });
  };

  register(
    "post_message",
    "Post to Swarm Board",
    "Post to the shared swarm board. Tag @peer or @coordinator to wake them; prefix completion posts with [done].",
    { type: "object", properties: { text: S, channel: S }, required: ["text"] }
  );

  register(
    "read_board",
    "Read Swarm Board",
    "Read board messages oldest-first, or set status=true for the live member cursor table.",
    {
      type: "object",
      properties: {
        since: I(0),
        seqs: { type: "array", items: I(1) },
        limit: I(1, 200),
        channel: S,
        status: B,
      },
    }
  );

  register(
    "swarm",
    "Swarm Control",
    "Inspect status/models, manage channels, or add/model/kill your own helpers.",
    {
      type: "object",
      properties: {
        action: { type: "string", enum: ["status", "models", "add", "model", "channel", "kill"] },
        name: S,
        brief: S,
        fork: S,
        harness: { type: "string", enum: ["codex", "claude", "pi", "omp", "dsh"] },
        model: S,
        role: S,
        channel: S,
        topic: S,
        reason: S,
        all: B,
        n: I(1, 64),
        tasks: { type: "array", items: S, minItems: 1, maxItems: 64 },
        channels: { type: "array", items: S },
        workspace: { type: "string", enum: ["inherit", "worktree", "share"] },
        effort: { type: "string", enum: ["low", "medium", "high", "xhigh", "max", "ultra"] },
        sandbox: { type: "string", enum: ["read-only", "workspace-write", "danger-full-access"] },
        op: { type: "string", enum: ["create", "subscribe", "unsubscribe", "list", "archive"] },
        fromSeq: I(1),
      },
      required: ["action"],
    }
  );
}
