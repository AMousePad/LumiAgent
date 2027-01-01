import type { AssistantBlock } from "../types";

// Folds the current turn's streamed text into one reasoning block. Earlier turns stay untouched.
export function reclassifyTextAsReasoning(blocks: readonly AssistantBlock[], fromIndex: number): AssistantBlock[] {
  const cut = Math.max(0, Math.min(fromIndex, blocks.length));
  const turn = blocks.slice(cut);
  const content = turn.map((b) => (b.type === "text" || b.type === "reasoning" ? b.content : "")).filter((t) => t.trim().length > 0).join("\n");
  const rest = turn.filter((b) => b.type !== "text" && b.type !== "reasoning");
  return [...blocks.slice(0, cut), ...(content ? [{ type: "reasoning" as const, content }] : []), ...rest];
}
