export type InlineReasoningSegment =
  | { type: "token"; token: string }
  | { type: "reasoning"; token: string }
  | { type: "reclassify" };

const OPEN_RX = /^\s*<(?:think|thinking|thought|reasoning)>/i;
const LEADING_CLOSE_RX = /^\s*<\/(?:think|thinking|thought|reasoning)>/i;
const CLOSE_RX = /<\/(?:think|thinking|thought|reasoning)>/gi;
const ORPHAN_CLOSE_RX = /<\/(?:think|thinking|thought)>/gi;
const OPENERS = ["<think>", "<thinking>", "<thought>", "<reasoning>"];
const CLOSERS = ["</think>", "</thinking>", "</thought>", "</reasoning>"];

function partialCloserIndex(text: string): number {
  const at = text.lastIndexOf("<");
  if (at === -1) return text.length;
  const tail = text.slice(at).toLowerCase();
  return CLOSERS.some((tag) => tag.length > tail.length && tag.startsWith(tail)) ? at : text.length;
}

function insideFence(text: string): boolean {
  return (text.match(/^[ \t]*(?:```|~~~)/gm)?.length ?? 0) % 2 === 1;
}

// Openers count only at the start of a response and bare closers only on a line
// edge outside code, because card text and answers legitimately discuss these tags.
export class InlineReasoningParser {
  private phase: "lead" | "reasoning" | "content" = "lead";
  private pending = "";
  private visible = "";
  private extracted = "";
  private openBlock = "";
  private matched = false;

  get content(): string { return this.visible; }
  get reasoning(): string { return this.extracted; }
  get sawTags(): boolean { return this.matched; }

  push(token: string): InlineReasoningSegment[] {
    this.pending += token;
    return this.drain(false);
  }

  // recoverUnclosed: an opener with no closer and no other output holds the only answer there is.
  finish(recoverUnclosed: boolean): InlineReasoningSegment[] {
    const out = this.drain(true);
    if (recoverUnclosed && this.phase === "reasoning" && !this.visible.trim() && this.openBlock.trim()) {
      const answer = this.openBlock;
      this.extracted = this.extracted.slice(0, this.extracted.length - answer.length);
      this.emitToken(out, answer);
    }
    return out;
  }

  private emitToken(out: InlineReasoningSegment[], token: string): void {
    if (!token) return;
    this.visible += token;
    out.push({ type: "token", token });
  }

  private emitReasoning(out: InlineReasoningSegment[], token: string): void {
    if (!token) return;
    this.extracted += token;
    this.openBlock += token;
    out.push({ type: "reasoning", token });
  }

  private drain(final: boolean): InlineReasoningSegment[] {
    const out: InlineReasoningSegment[] = [];
    for (;;) {
      if (this.phase === "lead") {
        const open = OPEN_RX.exec(this.pending);
        if (open) {
          this.pending = this.pending.slice(open[0].length);
          this.phase = "reasoning";
          this.openBlock = "";
          this.matched = true;
          continue;
        }
        const emptyBlock = LEADING_CLOSE_RX.exec(this.pending);
        if (emptyBlock) {
          this.pending = this.pending.slice(emptyBlock[0].length);
          this.matched = true;
          continue;
        }
        const trimmed = this.pending.trimStart().toLowerCase();
        if (!final && (trimmed === "" || [...OPENERS, ...CLOSERS].some((tag) => tag.startsWith(trimmed)))) return out;
        if (this.matched) this.pending = this.pending.trimStart();
        this.phase = "content";
        continue;
      }
      if (this.phase === "reasoning") {
        const close = this.findCloser(CLOSE_RX, (at) => this.pending[at - 1] !== "`");
        if (close) {
          this.emitReasoning(out, this.pending.slice(0, close.start));
          this.pending = this.pending.slice(close.end);
          this.phase = "lead";
          continue;
        }
        const safe = final ? this.pending.length : partialCloserIndex(this.pending);
        this.emitReasoning(out, this.pending.slice(0, safe));
        this.pending = this.pending.slice(safe);
        return out;
      }
      if (this.matched) {
        this.emitToken(out, this.pending);
        this.pending = "";
        return out;
      }
      const close = this.findCloser(ORPHAN_CLOSE_RX, (at, end) => {
        const before = this.visible + this.pending.slice(0, at);
        const lineEdge = /(?:^|\n)[ \t]*$/.test(before) || /^[ \t]*(?:\r?\n|$)/.test(this.pending.slice(end));
        return lineEdge && !before.endsWith("`") && !insideFence(before);
      });
      if (close) {
        // A closer at the end of the buffer needs the next character to prove it ends its line.
        if (!final && /^[ \t]*$/.test(this.pending.slice(close.end))) {
          this.emitToken(out, this.pending.slice(0, close.start));
          this.pending = this.pending.slice(close.start);
          return out;
        }
        this.emitToken(out, this.pending.slice(0, close.start));
        this.pending = this.pending.slice(close.end);
        this.matched = true;
        this.phase = "lead";
        if (this.visible.trim()) out.push({ type: "reclassify" });
        this.extracted += this.visible;
        this.visible = "";
        continue;
      }
      const safe = final ? this.pending.length : partialCloserIndex(this.pending);
      this.emitToken(out, this.pending.slice(0, safe));
      this.pending = this.pending.slice(safe);
      return out;
    }
  }

  private findCloser(rx: RegExp, accept: (start: number, end: number) => boolean): { start: number; end: number } | null {
    for (const match of this.pending.matchAll(rx)) {
      const end = match.index + match[0].length;
      if (accept(match.index, end)) return { start: match.index, end };
    }
    return null;
  }
}
