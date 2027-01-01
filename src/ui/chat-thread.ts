import { mountAssistantProgress } from "./assistant-progress";
import { createActivitySummary } from "./activity-summary";
import type { ActivityStep } from "./activity-summary";
import type { MessageSource } from "./message-reader";
import { mountInlineContent } from "./inline-content";
import { canRevertEdit } from "../types";
import type {
  ChatAssistantMessage,
  ChatMessage,
  ChatUserMessage,
  EditLogEntry,
  SubcallRecord,
  TodoItem,
  TodoStatus,
} from "../types";
import { renderMarkdown } from "./markdown";
import { renderInlineFieldDiff, renderUnifiedDiff, computeDiffStats, isShortField } from "./diff";
import { ICON_EDIT, ICON_RETRY, ICON_TRASH, ICON_FORK, ICON_CHEVRON_DOWN } from "./icons";
import { mountLoading, type LoadingHandle } from "./loading";

const MAX_ARGS_PREVIEW = 80;

export interface ChatThreadDeps {
  readonly reasoningDisplay?: "combined" | "steps";
  getMessageSource?(messageId: string): MessageSource;
  onRevertEdit(editId: string): Promise<void>;
  onRevertManyEdits?(editIds: readonly string[]): Promise<void>;
  onOpenDiffModal(initialEditId?: string): void;
  onEditUserMessage?(messageId: string, newContent: string, editsAction: "keep" | "revert"): Promise<void>;
  onRegenerateAssistant?(assistantMessageId: string, editsAction: "keep" | "revert"): Promise<void>;
  onDeleteMessage?(messageId: string, editsAction: "keep" | "revert"): Promise<void>;
  onFreeToolResult?(callId: string): Promise<void>;
  // True when this result sits at-or-before the rolling cache anchor (free invalidates the cache prefix). Drives modal-vs-inline-confirm.
  isToolResultInCache?(callId: string): boolean;
  promptEditsAction?(opts: { liveEditCount: number; action: "edit" | "regenerate" | "delete" }): Promise<"keep" | "revert" | "cancel">;
  liveEditsForAssistantMessage?(assistantMessageId: string): number;
  liveEditsAfterUserMessage?(messageId: string): number;
  // Fires on inline edit entry and exit. Drawer uses it to preserve the
  // edited bubble across rerenders.
  onEditingChange?(messageId: string | null): void;
  // Fork the current session at this message into a new session. The user
  // stays in the current chat; the fork lives independently.
  onForkMessage?(messageId: string): void;
  // True when a message's ts predates the session's compaction boundary, so
  // its model-level actions (edit/regen/delete/free) would silently undo
  // compaction. UI renders such messages greyed and read-only.
  isPreCompaction?(messageTs: number): boolean;
}

export interface AssistantHandle {
  root: HTMLElement;
  destroy(): void;
  appendToken(token: string): void;
  appendReasoning(token: string): void;
  startTool(callId: string, name: string, args: Record<string, unknown>): void;
  finishTool(callId: string, result: string, isError: boolean, editIds: readonly string[]): void;
  subagentProgress(callId: string, subcalls: readonly SubcallRecord[]): void;
  attachEdits(edits: readonly EditLogEntry[]): void;
  addWarning(message: string): void;
  setStatus(status: ChatAssistantMessage["status"]): void;
  setUsage(usage: ChatAssistantMessage["usage"]): void;
  setLoading(active: boolean): void;
  setActivity(activity: ChatAssistantMessage["activity"]): void;
}

function el(tag: string, cls?: string, text?: string): HTMLElement {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function runNotice(message: string, error = false): HTMLElement {
  const root = el("div", `la-run-notice${error ? " is-error" : ""}`);
  if (message.length < 240 && !message.includes("\n")) { root.textContent = message; return root; }
  const details = document.createElement("details");
  const summary = document.createElement("summary");
  summary.textContent = message.split("\n")[0]!.slice(0, 180);
  const body = document.createElement("pre");
  body.textContent = message.slice(0, 16000);
  details.append(summary, body);
  root.append(details);
  return root;
}

function previewArgs(args: Record<string, unknown>): string {
  try {
    const compact = JSON.stringify(args);
    return compact.length > MAX_ARGS_PREVIEW ? `${compact.slice(0, MAX_ARGS_PREVIEW - 1)}…` : compact;
  } catch { return "{…}"; }
}

function shortId(id: string): string {
  return id.length > 8 ? `${id.slice(0, 8)}…` : id;
}

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

// Leaf paths address one string-valued surface. Returns null when the path
// looks like a container instead.
function describePathLeaf(path: string): string | null {
  let m = /^char\/alternate_greetings\/(\d+)$/.exec(path);
  if (m) return `alternate greeting #${m[1]}`;
  m = /^char\/extensions\/(.+)$/.exec(path);
  if (m) return `extensions.${m[1]}`;
  m = /^char\/([^/]+)$/.exec(path);
  if (m) return m[1]!;
  m = /^rx\/([^/]+)\/(find_regex|replace_string)$/.exec(path);
  if (m) return `regex ${shortId(m[1]!)}.${m[2]}`;
  m = /^wb\/([^/]+)\/(content|comment)$/.exec(path);
  if (m) return `world book entry ${shortId(m[1]!)}.${m[2]}`;
  return null;
}

// Container paths address a parent that holds many leaves. Used by `list`
// and as a fallback for `inspect` paths that point at a regex script or
// world book without a field segment.
function describePathContainer(path: string): string | null {
  if (path === "" || path === "char" || path === "character") return "character overview";
  if (path === "char/alternate_greetings" || path === "alternate_greetings") return "alternate greetings";
  if (path === "rx" || path === "regex_scripts") return "regex scripts";
  if (path === "wb" || path === "world_books") return "world books";
  if (path === "char/extensions" || path === "extensions") return "extensions";
  let m = /^(?:wb|world_books)\/([^/]+)$/.exec(path);
  if (m) return `world book ${shortId(m[1]!)}`;
  m = /^(?:char\/)?extensions\/(.+)$/.exec(path);
  if (m) return `extensions.${m[1]}`;
  m = /^rx\/([^/]+)$/.exec(path);
  if (m) return `regex ${shortId(m[1]!)}`;
  return null;
}

function describePath(path: string | undefined): string {
  if (!path) return "?";
  return describePathLeaf(path) ?? describePathContainer(path) ?? path;
}

// Provider surface ids (`module_envelope`, etc.) are snake_case identifiers
// the agent sends over the wire. Render them with spaces for the human UI.
function humanizeSurfaceId(sid: string | undefined): string {
  return sid ? sid.replace(/_/g, " ") : "?";
}

function describeExternalTarget(surfaceId: string | undefined, itemId: string | undefined, field: string | undefined): string {
  const sid = humanizeSurfaceId(surfaceId);
  const iid = itemId ? shortId(itemId) : "?";
  const f = field ? `.${field}` : "";
  return `${sid}/${iid}${f}`;
}

function describeToolActivity(name: string, args: Record<string, unknown>): { kind: "read" | "write" | "create" | "delete" | "search" | "test" | "finish"; verb: string; target: string } {
  const s = (k: string): string | undefined => typeof args[k] === "string" ? args[k] as string : undefined;
  switch (name) {
    case "workspace": {
      const action = s("action") ?? "inspect";
      const verb = ({ read: "Reading", list: "Listing", write: "Writing", edit: "Editing", copy: "Copying", move: "Moving", unzip: "Extracting", zip: "Archiving", delete: "Deleting", mkdir: "Creating folder" } as Record<string, string>)[action] ?? "Inspecting";
      return { kind: ["write", "edit", "move", "delete", "mkdir", "unzip"].includes(action) ? "write" : "read", verb, target: s("path") ?? s("from") ?? "workspace" };
    }
    case "inspect_theme": return { kind: "read", verb: "Inspecting", target: s("query") ?? s("selector") ?? s("component") ?? "theme" };
    case "edit_theme": return { kind: "write", verb: args["validate_only"] ? "Validating" : "Updating", target: "theme" };
    case "capture_ui": return { kind: "read", verb: "Capturing", target: "current interface" };
    // Path-based read/edit/inspect/list/grep — the workhorses.
    case "read": return { kind: "read", verb: "Reading", target: describePath(s("path")) };
    case "inspect": return { kind: "read", verb: "Inspecting", target: describePath(s("path")) };
    case "list": return { kind: "read", verb: "Listing", target: describePathContainer(s("path") ?? "") ?? describePath(s("path")) };
    case "grep": { const p = s("pattern"); return { kind: "search", verb: "Searching", target: p ? `for ${JSON.stringify(truncate(p, 40))}` : "the card" }; }
    case "edit": return { kind: "write", verb: "Editing", target: describePath(s("path")) };
    case "rewrite": return { kind: "write", verb: "Rewriting", target: describePath(s("path")) };
    case "set": return { kind: "write", verb: "Setting", target: describePath(s("path")) };
    case "list_characters": return { kind: "read", verb: "Listing", target: "characters" };
    case "list_connections": return { kind: "read", verb: "Listing", target: "connections" };
    case "inspect_council": return { kind: "read", verb: "Inspecting", target: `Council ${s("section") ?? "settings"}` };
    case "inspect_dlc": return { kind: "read", verb: "Inspecting", target: `DLC ${s("category") ?? "catalog"}` };
    case "list_memory_vaults": return { kind: "read", verb: "Listing", target: "memory vaults" };
    case "read_memory_vault": return { kind: "read", verb: "Reading", target: `memory vault ${s("section") ?? "summary"}` };
    case "create_memory_vault": return { kind: "create", verb: "Creating", target: `memory vault ${s("name") ?? ""}` };
    case "rename_memory_vault": return { kind: "write", verb: "Renaming", target: `memory vault to ${s("name") ?? ""}` };
    case "list_memory_links": return { kind: "read", verb: "Listing", target: "memory links" };
    case "attach_memory_link": return { kind: "create", verb: "Attaching", target: s("vault_id") ? "memory vault" : "chat memories" };
    case "set_memory_link_enabled": return { kind: "write", verb: args["enabled"] === true ? "Enabling" : "Disabling", target: "memory link" };
    case "survey_cjk": return { kind: "search", verb: "Surveying", target: "CJK runs across the card" };
    case "audit_card_coverage": { const lang = s("source_lang") ?? "cjk"; return { kind: "search", verb: "Auditing", target: `${lang} coverage` }; }
    case "update_character": return { kind: "write", verb: "Updating", target: `character (${Object.keys((args["patch"] as Record<string, unknown>) ?? {}).join(", ")})` };
    case "update_regex_script": return { kind: "write", verb: "Updating", target: `regex ${shortId(s("script_id") ?? "?")} metadata` };
    case "update_world_book_entry": {
      const many = Array.isArray(args["entry_ids"]) ? args["entry_ids"].length : 0;
      const target = s("entry_id") ? `world book entry ${shortId(s("entry_id")!)} metadata`
        : many > 0 ? `${many} world book ${many === 1 ? "entry" : "entries"}`
        : s("book_id") ? `entries in world book ${shortId(s("book_id")!)}` : "world book entries";
      return { kind: "write", verb: "Updating", target };
    }
    case "create": return { kind: "create", verb: "Creating", target: describePath(s("path")) };
    case "delete": return { kind: "delete", verb: "Deleting", target: describePath(s("path")) };
    case "apply_glossary": { const e = (args["entries"] as Record<string, unknown>) ?? {}; const dry = args["dry_run"] === true; return { kind: dry ? "search" : "write", verb: dry ? "Dry-running" : "Applying", target: `glossary (${Object.keys(e).length} entries)` }; }
    case "test_regex": return { kind: "test", verb: "Testing", target: "regex pattern" };
    case "count_cjk_chars": return { kind: "read", verb: "Counting", target: "CJK chars" };
    // External provider surfaces (phone-line protocol).
    case "list_external": { const sid = s("surface_id"); return { kind: "read", verb: "Listing", target: sid ? `${humanizeSurfaceId(sid)} items` : "external items" }; }
    case "read_external": return { kind: "read", verb: "Reading", target: describeExternalTarget(s("surface_id"), s("item_id"), s("field")) };
    case "edit_external": return { kind: "write", verb: "Editing", target: describeExternalTarget(s("surface_id"), s("item_id"), s("field")) };
    case "update_external": return { kind: "write", verb: "Updating", target: describeExternalTarget(s("surface_id"), s("item_id"), s("field")) };
    case "grep_external": { const p = s("pattern"); const sid = humanizeSurfaceId(s("surface_id")); return { kind: "search", verb: "Searching", target: p ? `${sid} for ${JSON.stringify(truncate(p, 30))}` : sid }; }
    // Ledger.
    case "list_session_edits": { const sc = s("scope") ?? "current_message"; return { kind: "read", verb: "Listing", target: `edits (${sc.replace(/_/g, " ")})` }; }
    case "revert_session_edits": { const ids = Array.isArray(args["edit_ids"]) ? (args["edit_ids"] as unknown[]).length : 0; return { kind: "write", verb: "Reverting", target: ids === 1 ? "1 edit" : `${ids} edits` }; }
    case "squash_session_edits": return { kind: "write", verb: "Squashing", target: "session edits" };
    case "todo_write": {
      const todos = Array.isArray(args["todos"]) ? args["todos"] as TodoItem[] : [];
      const active = todos.find((t) => t && t.status === "in_progress");
      if (active) return { kind: "write", verb: "Working on", target: active.activeForm };
      return { kind: "write", verb: "Updating", target: `todos (${todos.length})` };
    }
    case "finish": return { kind: "finish", verb: "Marking", target: "task complete" };
    case "custom_tool_run": {
      const named = s("name");
      if (named) return { kind: "read", verb: "Running", target: `recipe '${named}'` };
      const steps = Array.isArray(args["steps"]) ? args["steps"] as Array<{ call?: unknown }> : [];
      const calls = steps.map((st) => typeof st?.call === "string" ? st.call : null).filter((c): c is string => c !== null);
      if (calls.length === 0) return { kind: "read", verb: "Chaining", target: "(empty pipe)" };
      const shown = calls.length <= 4 ? calls.join(" → ") : `${calls.slice(0, 3).join(" → ")} → … (${calls.length} steps)`;
      return { kind: "read", verb: "Chaining", target: shown };
    }
    case "delegate": { const agent = s("agent") ?? "worker"; const task = s("task") ?? ""; return { kind: agent === "explore" ? "search" : "write", verb: "Delegating to", target: `${agent}: ${truncate(task.replace(/\s+/g, " "), 60)}` }; }
    case "remember_note": return { kind: "write", verb: "Noting", target: truncate(s("text") ?? "a fact", 50) };
    default: return { kind: "read", verb: "Calling", target: name };
  }
}

function subcallMark(ok: boolean | undefined): string {
  return ok === undefined ? "→" : ok ? "✓" : "✗";
}

// Live tool list of a subagent, shown above the delegate card's body.
function renderSubagentPanel(subcalls: readonly SubcallRecord[]): HTMLElement {
  const panel = el("div", "la-subagent-panel");
  updateSubagentPanel(panel, subcalls);
  return panel;
}

function updateSubagentPanel(target: HTMLElement, subcalls: readonly SubcallRecord[]): void {
  const panel = target.classList.contains("la-subagent-panel") ? target : target.querySelector<HTMLElement>(".la-subagent-panel");
  if (!panel) return;
  panel.replaceChildren();
  const running = subcalls.filter((c) => c.ok === undefined).length;
  const failed = subcalls.filter((c) => c.ok === false).length;
  const head = el("div", "la-subagent-head", subcalls.length === 0
    ? "Subagent starting..."
    : `Subagent: ${subcalls.length} tool call${subcalls.length === 1 ? "" : "s"}${running > 0 ? `, ${running} running` : ""}${failed > 0 ? `, ${failed} failed` : ""}`);
  panel.appendChild(head);
  if (subcalls.length === 0) return;
  const list = el("ul", "la-subagent-list");
  const shown = subcalls.slice(-12);
  if (shown.length < subcalls.length) list.appendChild(el("li", "la-subagent-item la-subagent-more", `… ${subcalls.length - shown.length} earlier`));
  for (const c of shown) {
    const li = el("li", `la-subagent-item${c.ok === undefined ? " is-running" : c.ok ? " is-done" : " is-error"}`);
    li.append(el("span", "la-subagent-mark", subcallMark(c.ok)), el("span", "la-subagent-name", c.name), el("span", "la-subagent-summary", c.summary));
    list.appendChild(li);
  }
  panel.appendChild(list);
}

function todoMark(status: TodoStatus): string {
  switch (status) {
    case "completed": return "✓";
    case "in_progress": return "→";
    case "pending": return "·";
  }
}

function renderTodosPanel(todos: readonly TodoItem[]): HTMLElement {
  const panel = el("div", "la-todos-panel");
  if (todos.length === 0) {
    panel.appendChild(el("div", "la-todos-empty", "(no items)"));
    return panel;
  }
  const list = el("ul", "la-todos-list");
  for (const t of todos) {
    if (!t || typeof t !== "object") continue;
    const status = (t.status === "in_progress" || t.status === "completed") ? t.status : "pending";
    const li = el("li", `la-todo-item la-todo-${status}`);
    li.append(
      el("span", "la-todo-mark", todoMark(status)),
      el("span", "la-todo-label", status === "in_progress" ? (t.activeForm ?? t.content ?? "") : (t.content ?? "")),
    );
    list.appendChild(li);
  }
  panel.appendChild(list);
  return panel;
}

function buildToolCard(callId: string, name: string, args: Record<string, unknown>, deps?: ChatThreadDeps, subcalls?: readonly SubcallRecord[]): HTMLElement {
  const card = el("div", "la-tool-card la-msg-block is-running");
  card.dataset["callId"] = callId;
  const desc = describeToolActivity(name, args);
  card.dataset["kind"] = desc.kind;
  const head = el("div", "la-tool-head");
  head.tabIndex = 0;
  head.setAttribute("role", "button");
  head.setAttribute("aria-expanded", "false");
  const caret = el("span", "la-tool-caret");
  caret.setAttribute("aria-hidden", "true");
  caret.innerHTML = '<svg viewBox="0 0 20 20" width="16" height="16"><path d="m8 6 4 4-4 4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const spinner = el("span", "la-tool-spinner");
  spinner.setAttribute("aria-hidden", "true");
  const activity = el("span", "la-tool-activity");
  const verbSpan = el("span", "la-tool-verb", desc.verb);
  const targetSpan = el("span", "la-tool-target", " " + desc.target);
  activity.append(verbSpan, targetSpan);
  const sensBadge = el("span", "la-tool-sens");
  sensBadge.style.display = "none";
  const freeBtn = el("button", "la-tool-free-btn", "Forget result") as HTMLButtonElement;
  freeBtn.type = "button";
  freeBtn.dataset.canFree = String(!!deps?.onFreeToolResult);
  freeBtn.hidden = !deps?.onFreeToolResult;
  freeBtn.title = "Replace this result with a stub to save context. The model loses access to its content.";
  freeBtn.style.display = "none";
  let confirmTimer: ReturnType<typeof setTimeout> | null = null;
  const resetConfirm = () => {
    if (confirmTimer !== null) { clearTimeout(confirmTimer); confirmTimer = null; }
    freeBtn.classList.remove("is-confirming");
    freeBtn.textContent = "Forget result";
  };
  freeBtn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    if (!deps?.onFreeToolResult) return;
    const inCache = deps.isToolResultInCache?.(callId) ?? false;
    if (inCache) {
      // Cache-invalidating free goes through the modal in drawer.ts.
      void deps.onFreeToolResult(callId);
      return;
    }
    // Safe free, two-click inline confirm so a stray click can't drop content.
    if (freeBtn.classList.contains("is-confirming")) {
      resetConfirm();
      void deps.onFreeToolResult(callId);
      return;
    }
    freeBtn.classList.add("is-confirming");
    freeBtn.textContent = "Confirm?";
    confirmTimer = setTimeout(resetConfirm, 4000);
  });
  // The caret carries success/error state via color (is-done / is-error
  // classes on the card). Free stays anchored right next to the badge.
  head.append(caret, spinner, activity, sensBadge, freeBtn);
  const body = el("div", "la-tool-body");
  const argsSection = el("div", "la-tool-body-section");
  argsSection.append(
    el("div", "la-tool-body-section-label", `${name} args`),
    Object.assign(el("pre"), { textContent: JSON.stringify(args, null, 2) }),
  );
  body.appendChild(argsSection);
  const resultSection = el("div", "la-tool-body-section la-tool-body-result");
  resultSection.append(el("div", "la-tool-body-section-label", "result"), el("pre", undefined, ""));
  body.appendChild(resultSection);
  card.append(head);
  if (name === "todo_write" && Array.isArray(args["todos"])) {
    // Todos render above the expand/collapse body so they stay visible at a
    // glance without forcing the user to open the args/result panes.
    card.appendChild(renderTodosPanel(args["todos"] as readonly TodoItem[]));
  }
  if (name === "delegate") card.appendChild(renderSubagentPanel(subcalls ?? []));
  card.appendChild(body);
  head.addEventListener("click", (ev) => {
    const t = ev.target as HTMLElement;
    if (t.closest(".la-tool-free-btn")) return;
    card.classList.toggle("is-open");
    head.setAttribute("aria-expanded", String(card.classList.contains("is-open")));

  });
  head.addEventListener("keydown", event => { if (event.target === head && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); head.click(); } });
  return card;
}

function applyToolCardFreed(card: HTMLElement, freed: boolean | undefined): void {
  const badge = card.querySelector(".la-tool-sens") as HTMLElement | null;
  const freeBtn = card.querySelector(".la-tool-free-btn") as HTMLButtonElement | null;
  if (!badge || !freeBtn) return;
  freeBtn.hidden = freed === true || freeBtn.dataset.canFree !== "true";
  if (freed) {
    badge.textContent = "freed";
    badge.className = "la-tool-sens la-tool-sens-freed";
    badge.style.display = "";
    freeBtn.style.display = "none";
    return;
  }
  badge.style.display = "none";
  freeBtn.style.display = "";
}

function describeEditSurface(entry: EditLogEntry): { primary: string; secondary: string; statSummary: string } {
  const r = entry.record;
  if (r.op === "create") return { primary: `+ ${r.surfaceLabel}`, secondary: r.surface, statSummary: "created" };
  if (r.op === "delete") return { primary: `× ${r.surfaceLabel}`, secondary: r.surface, statSummary: "deleted" };
  const stats = computeDiffStats(r.before, r.after);
  return { primary: r.surfaceLabel, secondary: r.field, statSummary: `+${stats.added} -${stats.removed}` };
}

function buildEditRow(entry: EditLogEntry, deps: ChatThreadDeps): HTMLElement {
  const row = el("div", `la-edit-row ${entry.reverted ? "is-reverted" : ""}`);
  row.dataset["editId"] = entry.id;
  const head = el("div", "la-edit-row-head");
  const desc = describeEditSurface(entry);
  head.appendChild(el("span", "la-edit-row-surface", desc.secondary));
  head.appendChild(el("span", "la-edit-row-label", desc.primary));
  if (entry.record.op === "edit") {
    head.appendChild(el("span", "la-edit-row-field", `· ${entry.record.field}`));
  }
  head.appendChild(el("span", "la-edit-row-stat", `· ${desc.statSummary}`));
  if (entry.reverted) head.appendChild(el("span", "la-edit-row-stat", "· reverted"));
  const actions = el("div", "la-edit-row-actions");
  const fullBtn = el("button", "la-btn la-btn-mini la-btn-ghost", "Open full diff");
  fullBtn.addEventListener("click", () => deps.onOpenDiffModal(entry.id));
  actions.appendChild(fullBtn);
  if (canRevertEdit(entry)) {
    const revertBtn = el("button", "la-btn la-btn-mini la-btn-danger", "Revert") as HTMLButtonElement;
    revertBtn.addEventListener("click", async () => {
      revertBtn.disabled = true;
      revertBtn.textContent = "Reverting…";
      try {
        await deps.onRevertEdit(entry.id);
      } catch (err) {
        revertBtn.disabled = false;
        revertBtn.textContent = "Revert";
      }
    });
    actions.appendChild(revertBtn);
  }
  head.appendChild(actions);
  row.appendChild(head);

  const diffWrap = el("div", "la-edit-row-diff");
  const r = entry.record;
  if (r.op === "edit") {
    if (isShortField(r.before, r.after)) {
      diffWrap.appendChild(renderInlineFieldDiff(r.before, r.after));
    } else {
      diffWrap.appendChild(renderUnifiedDiff(r.before, r.after, 2));
    }
  } else if (r.op === "create") {
    diffWrap.textContent = "Created. Open full diff to inspect.";
  } else {
    diffWrap.textContent = "Deleted. Open full diff to inspect or revert.";
  }
  row.appendChild(diffWrap);
  return row;
}

function buildEditsCard(parentMsg: HTMLElement, deps: ChatThreadDeps): {
  card: HTMLElement;
  add(entry: EditLogEntry): void;
  rebuild(entries: readonly EditLogEntry[]): void;
  count(): number;
} {
  const card = el("details", "la-edits-card la-msg-block");
  const head = el("summary", "la-edits-head");
  const indicator = el("span", "la-activity-indicator");
  indicator.setAttribute("aria-hidden", "true");
  const title = el("span", "la-activity-label", "Edits");
  const count = el("span", "la-activity-count");
  const caret = el("span", "la-activity-chevron");
  caret.innerHTML = ICON_CHEVRON_DOWN;
  const actions = el("div", "la-edits-actions");
  const revertAllBtn = el("button", "la-btn la-btn-mini la-btn-danger", "Revert all") as HTMLButtonElement;
  revertAllBtn.style.display = "none";
  revertAllBtn.addEventListener("click", async (ev) => {
    ev.stopPropagation();
    const liveIds = entries.filter(canRevertEdit).map((e) => e.id);
    if (liveIds.length === 0) return;
    revertAllBtn.disabled = true;
    revertAllBtn.textContent = "Reverting…";
    try {
      if (deps.onRevertManyEdits) await deps.onRevertManyEdits(liveIds);
      else for (const id of [...liveIds].reverse()) await deps.onRevertEdit(id);
    } catch { /* outcome rendering happens via edit_reverted events */ }
    revertAllBtn.disabled = false;
    revertAllBtn.textContent = "Revert all";
  });
  const allBtn = el("button", "la-btn la-btn-mini", "Workshop");
  allBtn.addEventListener("click", (ev) => { ev.stopPropagation(); deps.onOpenDiffModal(undefined); });
  actions.append(revertAllBtn, allBtn);
  head.append(indicator, title, count, caret);
  const list = el("div", "la-edits-list");
  card.append(head, list, actions);
  const entries: EditLogEntry[] = [];
  const setTitle = () => {
    const liveCount = entries.filter(canRevertEdit).length;
    count.textContent = `${entries.length} ${entries.length === 1 ? "change" : "changes"}`;
    revertAllBtn.style.display = liveCount > 0 ? "" : "none";
  };
  const append = (entry: EditLogEntry) => {
    entries.push(entry);
    list.appendChild(buildEditRow(entry, deps));
    setTitle();
  };
  const rebuild = (next: readonly EditLogEntry[]) => {
    entries.length = 0;
    list.innerHTML = "";
    for (const e of next) {
      entries.push(e);
      list.appendChild(buildEditRow(e, deps));
    }
    setTitle();
  };
  return { card, add: append, rebuild, count: () => entries.length };
}

export function renderUserMessage(msg: ChatUserMessage, deps?: ChatThreadDeps): HTMLElement {
  const isPre = deps?.isPreCompaction?.(msg.ts) ?? false;
  const wrap = el("div", `la-msg la-msg-user${isPre ? " la-pre-compaction" : ""}`);
  const bubble = el("div", "la-msg-bubble");
  const hasImages = !!msg.images && msg.images.length > 0;
  const hasFiles = !!msg.files && msg.files.length > 0;
  if (hasImages) {
    const imgs = el("div", "la-msg-images");
    for (const im of msg.images!) {
      const img = document.createElement("img");
      img.className = "la-msg-image";
      img.alt = "attachment";
      void import("./image-cache").then((m) => m.loadImage(im.path, (url) => {
        if (url) img.src = url;
        else img.classList.add("la-msg-image-missing");
      }));
      imgs.appendChild(img);
    }
    bubble.appendChild(imgs);
  }
  if (hasFiles) {
    const fs = el("div", "la-msg-files");
    for (const f of msg.files!) {
      const chip = el("div", "la-msg-file");
      chip.append(el("span", "la-msg-file-name", f.name), el("span", "la-msg-file-size", `${f.size} B`));
      fs.appendChild(chip);
    }
    bubble.appendChild(fs);
  }
  if (hasImages || hasFiles) {
    if (msg.content.length > 0) {
      const txt = el("div", "la-msg-text");
      txt.textContent = msg.content;
      bubble.appendChild(txt);
    }
  } else {
    bubble.textContent = msg.content;
  }
  wrap.appendChild(bubble);
  if (msg.preview?.truncated && deps?.getMessageSource) mountInlineContent(bubble, offset => deps.getMessageSource!(msg.id).detail(0, offset));

  // Pre-compaction: model-level actions would silently undo the compaction.
  // Show only the fork button (always safe; creates a new session).
  if (isPre) {
    if (deps?.onForkMessage) {
      const actions = el("div", "la-msg-actions");
      const forkBtn = el("button", "la-msg-action-btn la-msg-action-btn-icon") as HTMLButtonElement;
      forkBtn.innerHTML = ICON_FORK;
      forkBtn.setAttribute("aria-label", "Fork into new session");
      forkBtn.title = "Fork from here into a new session";
      forkBtn.addEventListener("click", () => deps.onForkMessage!(msg.id));
      actions.appendChild(forkBtn);
      wrap.appendChild(actions);
    }
    return wrap;
  }

  if (deps?.onEditUserMessage || deps?.onDeleteMessage || deps?.onForkMessage) {
    const actions = el("div", "la-msg-actions");
    if (deps?.onEditUserMessage && !msg.preview?.truncated) {
      const editBtn = el("button", "la-msg-action-btn la-msg-action-btn-icon") as HTMLButtonElement;
      editBtn.innerHTML = ICON_EDIT;
      editBtn.setAttribute("aria-label", "Edit message");
      editBtn.title = "Edit message";
      editBtn.addEventListener("click", async () => {
        deps.onEditingChange?.(msg.id);
        try {
          const result = await enterEditMode(bubble, msg.content);
          if (result === null) return;
          const liveEdits = deps.liveEditsAfterUserMessage?.(msg.id) ?? 0;
          let action: "keep" | "revert" = "keep";
          if (liveEdits > 0 && deps.promptEditsAction) {
            const choice = await deps.promptEditsAction({ liveEditCount: liveEdits, action: "edit" });
            if (choice === "cancel") return;
            action = choice;
          }
          await deps.onEditUserMessage!(msg.id, result, action);
        } finally {
          deps.onEditingChange?.(null);
        }
      });
      actions.appendChild(editBtn);
    }
    if (deps?.onForkMessage) {
      const forkBtn = el("button", "la-msg-action-btn la-msg-action-btn-icon") as HTMLButtonElement;
      forkBtn.innerHTML = ICON_FORK;
      forkBtn.setAttribute("aria-label", "Fork into new session");
      forkBtn.title = "Fork from here into a new session";
      forkBtn.addEventListener("click", () => deps.onForkMessage!(msg.id));
      actions.appendChild(forkBtn);
    }
    if (deps?.onDeleteMessage) {
      const delBtn = el("button", "la-msg-action-btn la-msg-action-btn-icon la-msg-action-btn-danger") as HTMLButtonElement;
      delBtn.innerHTML = ICON_TRASH;
      delBtn.setAttribute("aria-label", "Delete message");
      delBtn.title = "Delete this message";
      delBtn.addEventListener("click", async () => {
        await deps.onDeleteMessage!(msg.id, "keep");
      });
      actions.appendChild(delBtn);
    }
    wrap.appendChild(actions);
  }
  return wrap;
}

function enterEditMode(bubble: HTMLElement, current: string): Promise<string | null> {
  return new Promise((resolve) => {
    const original = bubble.textContent ?? "";
    // Snapshot rendered height BEFORE wiping so the textarea preserves the
    // soft-wrapped line count from the static bubble. Width is owned by CSS:
    // `.is-editing` claims the full 80% lane.
    const renderedHeight = bubble.getBoundingClientRect().height;
    bubble.innerHTML = "";
    bubble.classList.add("is-editing");
    const ta = document.createElement("textarea");
    ta.className = "la-msg-edit-textarea";
    ta.value = current;
    ta.rows = Math.max(2, Math.min(10, current.split("\n").length));
    if (renderedHeight > 0) ta.style.minHeight = `${Math.ceil(renderedHeight)}px`;
    // Grow-only. Resetting height to "auto" before measuring scrollHeight
    // briefly collapses the textarea to its row default for one frame.
    const autoGrow = (): void => {
      if (ta.scrollHeight > ta.clientHeight) {
        ta.style.height = `${ta.scrollHeight}px`;
      }
    };
    const actions = el("div", "la-msg-edit-actions");
    const cancelBtn = el("button", "la-btn la-btn-mini la-btn-ghost", "Cancel");
    const saveBtn = el("button", "la-btn la-btn-mini la-btn-primary", "Save and resubmit");
    actions.append(cancelBtn, saveBtn);
    bubble.append(ta, actions);
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
    autoGrow();
    ta.addEventListener("input", autoGrow);
    const finish = (val: string | null) => {
      bubble.classList.remove("is-editing");
      if (val === null) bubble.textContent = original;
      resolve(val);
    };
    cancelBtn.addEventListener("click", () => finish(null));
    saveBtn.addEventListener("click", () => {
      const v = ta.value.trim();
      if (v.length === 0) { finish(null); return; }
      finish(v);
    });
    ta.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape") { ev.preventDefault(); finish(null); }
      else if ((ev.metaKey || ev.ctrlKey) && ev.key === "Enter") { ev.preventDefault(); saveBtn.click(); }
    });
  });
}

// Map<editId, EditLogEntry> built once per render pass by the caller. Saves
// the per-message O(edits) array scan that dominated long-thread renders.
export type EditIndex = ReadonlyMap<string, EditLogEntry>;

export function buildEditIndex(edits: readonly EditLogEntry[]): EditIndex {
  const m = new Map<string, EditLogEntry>();
  for (const e of edits) m.set(e.id, e);
  return m;
}

function hydrateToolCard(card: HTMLElement, source: MessageSource, blockIndex: number): void {
  let loaded = false;
  card.querySelector(".la-tool-head")?.addEventListener("click", () => {
    if (loaded || !card.classList.contains("is-open")) return;
    loaded = true;
    const sections = card.querySelectorAll<HTMLElement>(".la-tool-body-section");
    for (const [index, section] of sections.entries()) {
      const content = el("div", "la-inline-content");
      section.querySelector("pre")?.replaceWith(content);
      mountInlineContent(content, offset => source.detail(blockIndex, offset, index === 0 ? "args" : "content"));
    }
  });
}

function timelineStep(block: ChatAssistantMessage["blocks"][number], index: number, reveal: (id: string) => void, source?: MessageSource): ActivityStep {
  return { id: block.type === "tool" ? block.call_id : `reasoning-${index}`, title: "Reasoning", state: "done", render: () => {
    if (block.type === "tool") {
      const description = describeToolActivity(block.name, block.args);
      const link = el("button", "la-reasoning-tool", `${description.verb} ${description.target}`);
      link.addEventListener("click", () => reveal(block.call_id)); return link;
    }
    const text = el("div", "la-reasoning-text");
    if (block.type === "reasoning") text.append(renderMarkdown(block.content));
    if (source) mountInlineContent(text, offset => source.detail(index, offset), true);
    return text;
  } };
}

function buildThinkingBlock(onOpen?: (body: HTMLElement) => void): { root: HTMLElement; body: HTMLElement } {
  const root = el("div", "la-reasoning la-msg-block");
  const toggle = el("button", "la-reasoning-toggle", "▸ Thinking") as HTMLButtonElement;
  toggle.type = "button";
  toggle.setAttribute("aria-expanded", "false");
  const body = el("div", "la-reasoning-body");
  let opened = false;
  toggle.addEventListener("click", () => {
    const open = root.classList.toggle("is-open");
    toggle.textContent = open ? "▾ Thinking" : "▸ Thinking";
    toggle.setAttribute("aria-expanded", String(open));
    if (open && !opened) { opened = true; onOpen?.(body); }
  });
  root.append(toggle, body);
  return { root, body };
}

export function isCompactionPlaceholder(block: ChatAssistantMessage["blocks"][number]): boolean {
  return block.type === "text" && block.content === "[Compacting context, writing handoff notes...]";
}

export function isCompactionMessage(message: ChatAssistantMessage): boolean {
  return message.compaction === true || message.blocks.some(isCompactionPlaceholder);
}

function compactionStatus(status: ChatAssistantMessage["status"]): HTMLElement {
  return el("div", "la-compaction-status", status === "streaming" ? "Compacting context…" : "Context compaction");
}

export function renderStaticAssistant(msg: ChatAssistantMessage, deps: ChatThreadDeps, allEdits: EditIndex | readonly EditLogEntry[]): HTMLElement {
  const lookup = (id: string): EditLogEntry | undefined =>
    allEdits instanceof Map ? allEdits.get(id) : (allEdits as readonly EditLogEntry[]).find((e) => e.id === id);
  const isPre = deps.isPreCompaction?.(msg.ts) ?? false;
  const wrap = el("div", `la-msg la-msg-assistant${isPre ? " la-pre-compaction" : ""}`);
  const bubble = el("div", "la-msg-bubble");
  const collected: EditLogEntry[] = [];
  const source = deps.getMessageSource?.(msg.id);
  if (isCompactionMessage(msg)) bubble.append(compactionStatus(msg.status));
  const makeStep = (block: Extract<ChatAssistantMessage["blocks"][number], { type: "tool" }>, blockIndex: number): ActivityStep => {
    const description = describeToolActivity(block.name, block.args);
    return { id: block.call_id, title: `${description.verb} ${description.target}`, state: block.is_error ? "error" : block.result === undefined ? "running" : "done", render: () => {
      const card = buildToolCard(block.call_id, block.name, block.args, deps, block.subcalls);
      card.classList.toggle("is-running", msg.status === "streaming" && block.result === undefined);
      card.classList.add(block.is_error ? "is-error" : "is-done");
      const result = card.querySelector(".la-tool-body-result pre"); if (result) result.textContent = block.result ?? (msg.status === "streaming" ? "Waiting for result" : "No result received");
      applyToolCardFreed(card, block.freed);
      if (source) hydrateToolCard(card, source, blockIndex);
      return card;
    } };
  };
  const activity = createActivitySummary(source ? { load: async (start, callId) => {
    const page = await source.activity("tools", start, callId);
    return { ...page, steps: page.items.flatMap(item => item.block.type === "tool" ? [makeStep(item.block, item.blockIndex)] : []) };
  } } : {});
  const reasoning = createActivitySummary({ label: "Reasoning", className: "la-reasoning-summary", ...(source ? { load: async (start?: number) => {
    const page = await source.activity("timeline", start);
    return { ...page, steps: page.items.map(item => timelineStep(item.block, item.blockIndex, activity.reveal, source)) };
  } } : {}) });
  const progress = mountAssistantProgress(reasoning);
  activity.setActive(msg.status === "streaming");
  progress.update(msg.activity && msg.status !== "streaming" ? { ...msg.activity, phase: msg.status, thinkingSince: undefined } : msg.activity);
  if (msg.blocks.some(block => block.type === "tool") || msg.preview?.toolCount) bubble.append(activity.root);
  const splitThinking = deps.reasoningDisplay === "steps";
  if (!splitThinking && (msg.blocks.some(block => block.type === "tool" || block.type === "reasoning") || msg.preview?.toolCount)) bubble.append(reasoning.root);


  for (const [index, block] of msg.blocks.entries()) {
    if (isCompactionPlaceholder(block)) continue;
    const blockIndex = (msg.preview?.blocksBefore ?? 0) + index;
    if (block.type === "text") {
      if (block.content.length === 0) continue;
      const textBlock = el("div", "la-msg-block la-text-block");
      textBlock.appendChild(renderMarkdown(block.content));
      bubble.appendChild(textBlock);
      const truncated = msg.preview?.truncatedTextBlocks?.includes(blockIndex) ?? msg.preview?.truncated;
      if (truncated && source) mountInlineContent(textBlock, offset => source.detail(blockIndex, offset), true);
    } else if (block.type === "warning") {
      bubble.append(runNotice(block.message));
    } else if (block.type === "reasoning" && splitThinking) {
      // Whitespace is checked only on complete content, a clipped preview can be empty.
      if (!msg.preview?.truncated && block.content.trim().length === 0) continue;
      const thinking = buildThinkingBlock(source && msg.preview?.truncated
        ? body => mountInlineContent(body, offset => source.detail(blockIndex, offset), true) : undefined);
      thinking.body.append(renderMarkdown(block.content));
      bubble.append(thinking.root);
    } else if (block.type === "reasoning") {
      reasoning.add(timelineStep(block, blockIndex, activity.reveal, source));
    } else if (block.type === "tool") {
      activity.add(makeStep(block, blockIndex));
      reasoning.add(timelineStep(block, blockIndex, activity.reveal, source));
      for (const eid of block.edit_ids) {
        const entry = lookup(eid);
        if (entry) collected.push(entry);
      }
    }
  }

  if (msg.preview?.toolCount !== undefined) activity.setTotal(msg.preview.toolCount);
  if (msg.error) bubble.append(runNotice(msg.error, true));
  if (collected.length > 0) {
    const editsCard = buildEditsCard(wrap, deps);
    editsCard.rebuild(collected);
    bubble.appendChild(editsCard.card);
  }

  if (msg.status === "complete" && msg.usage) {
    const prefix = msg.usage.estimated ? "~" : "";
    const meta = el("div", "la-msg-meta", `${prefix}${msg.usage.total} tokens · turn ${msg.turn}`);
    if (msg.usage.estimated) meta.title = "Provider did not report usage; tokens estimated locally.";
    wrap.appendChild(meta);
  } else if (msg.status === "cancelled") {
    wrap.appendChild(el("div", "la-msg-meta", "cancelled"));
  } else if (msg.status === "errored") {
    wrap.appendChild(el("div", "la-msg-meta", "errored"));
  }
  wrap.appendChild(bubble);

  const canShowActions = msg.status === "complete" || msg.status === "cancelled" || msg.status === "errored";
  if (isPre && canShowActions && deps.onForkMessage) {
    // Pre-compaction assistant message: regen / delete would silently undo
    // compaction. Fork is always safe (creates a new session).
    const actions = el("div", "la-msg-actions la-msg-actions-right");
    const forkBtn = el("button", "la-msg-action-btn la-msg-action-btn-icon") as HTMLButtonElement;
    forkBtn.innerHTML = ICON_FORK;
    forkBtn.setAttribute("aria-label", "Fork into new session");
    forkBtn.title = "Fork from here into a new session";
    forkBtn.addEventListener("click", () => deps.onForkMessage!(msg.id));
    actions.appendChild(forkBtn);
    wrap.appendChild(actions);
    return wrap;
  }
  if (canShowActions && (deps.onRegenerateAssistant || deps.onDeleteMessage || deps.onForkMessage)) {
    const actions = el("div", "la-msg-actions la-msg-actions-right");
    if (deps.onRegenerateAssistant) {
      const regenBtn = el("button", "la-msg-action-btn la-msg-action-btn-icon") as HTMLButtonElement;
      regenBtn.innerHTML = ICON_RETRY;
      regenBtn.setAttribute("aria-label", "Regenerate response");
      regenBtn.title = "Regenerate";
      regenBtn.addEventListener("click", async () => {
        const liveEdits = deps.liveEditsForAssistantMessage?.(msg.id) ?? 0;
        let action: "keep" | "revert" = "keep";
        if (liveEdits > 0 && deps.promptEditsAction) {
          const choice = await deps.promptEditsAction({ liveEditCount: liveEdits, action: "regenerate" });
          if (choice === "cancel") return;
          action = choice;
        }
        await deps.onRegenerateAssistant!(msg.id, action);
      });
      actions.appendChild(regenBtn);
    }
    if (deps.onForkMessage) {
      const forkBtn = el("button", "la-msg-action-btn la-msg-action-btn-icon") as HTMLButtonElement;
      forkBtn.innerHTML = ICON_FORK;
      forkBtn.setAttribute("aria-label", "Fork into new session");
      forkBtn.title = "Fork from here into a new session";
      forkBtn.addEventListener("click", () => deps.onForkMessage!(msg.id));
      actions.appendChild(forkBtn);
    }
    if (deps.onDeleteMessage) {
      const delBtn = el("button", "la-msg-action-btn la-msg-action-btn-icon la-msg-action-btn-danger") as HTMLButtonElement;
      delBtn.innerHTML = ICON_TRASH;
      delBtn.setAttribute("aria-label", "Delete message");
      delBtn.title = "Delete this message";
      delBtn.addEventListener("click", async () => {
        const liveEdits = deps.liveEditsForAssistantMessage?.(msg.id) ?? 0;
        let action: "keep" | "revert" = "keep";
        if (liveEdits > 0 && deps.promptEditsAction) {
          const choice = await deps.promptEditsAction({ liveEditCount: liveEdits, action: "delete" });
          if (choice === "cancel") return;
          action = choice;
        }
        await deps.onDeleteMessage!(msg.id, action);
      });
      actions.appendChild(delBtn);
    }
    wrap.appendChild(actions);
  }
  return wrap;
}

export function createStreamingAssistant(deps: ChatThreadDeps, source?: MessageSource, compaction = false): AssistantHandle {
  const wrap = el("div", "la-msg la-msg-assistant");
  wrap.dataset.liveMessage = "true";
  const bubble = el("div", "la-msg-bubble");
  wrap.appendChild(bubble);
  const compactionLabel = compaction ? compactionStatus("streaming") : null;
  if (compactionLabel) bubble.append(compactionLabel);

  let loadingHandle: LoadingHandle | null = null;
  let responseStatus: ChatAssistantMessage["status"] = "streaming";
  let destroyed = false;
  const loadingHost = el("div", "la-streaming-loading");
  const setLoading = (active: boolean): void => {
    active = active && responseStatus === "streaming" && !destroyed;
    const isActive = loadingHandle !== null;
    if (active === isActive) return;
    if (active) {
      loadingHandle = mountLoading(loadingHost);
      bubble.after(loadingHost);
    } else if (loadingHandle) {
      loadingHandle.destroy();
      loadingHandle = null;
      if (loadingHost.parentElement) loadingHost.remove();
    }
  };

  let textBlock: HTMLElement | null = null;
  let liveReasoning: { id: string; content: string } | null = null;
  let reasoningSequence = 0;
  const splitThinking = deps.reasoningDisplay === "steps";
  let liveThinking: { body: HTMLElement; content: string } | null = null;
  const activity = createActivitySummary(source ? { load: async (start, callId) => {
    const page = await source.activity("tools", start, callId);
    return { ...page, steps: page.items.flatMap(({ block, blockIndex }): ActivityStep[] => block.type !== "tool" ? [] : [{ id: block.call_id, title: block.name, state: block.is_error ? "error" : block.result === undefined ? "running" : "done", render() {
      const card = buildToolCard(block.call_id, block.name, block.args, deps, block.subcalls);
      card.classList.toggle("is-running", block.result === undefined);
      const pre = card.querySelector(".la-tool-body-result pre"); if (pre) pre.textContent = block.result ?? "Waiting for result";
      hydrateToolCard(card, source, blockIndex); return card;
    } }]) };
  } } : {});
  const reasoning = createActivitySummary({ label: "Reasoning", className: "la-reasoning-summary", ...(source ? { load: async (start?: number) => {
    const page = await source.activity("timeline", start);
    return { ...page, steps: page.items.map(item => timelineStep(item.block, item.blockIndex, activity.reveal, source)) };
  } } : {}) });
  const progress = mountAssistantProgress(reasoning, label => {
    let caption = loadingHost.querySelector<HTMLSpanElement>(".la-progress-label");
    if (label !== null) {
      if (!caption) { caption = el("span", "la-progress-label"); loadingHost.prepend(caption); }
      caption.textContent = label;
    } else caption?.remove();
  });
  const toolStates = new Map<string, { name: string; args: Record<string, unknown>; result?: string; error?: boolean; subcalls?: readonly SubcallRecord[] }>();
  let editsCardHandle: ReturnType<typeof buildEditsCard> | null = null;
  let metaLine: HTMLElement | null = null;
  const editIndex = new Map<string, EditLogEntry>();
  // Per-block raw markdown buffer (a message can have several text blocks split by tool cards). Re-render throttled to cap reparse cost.
  const textRaw = new Map<HTMLElement, string>();
  const dirtyBlocks = new Set<HTMLElement>();
  let pendingRenderTimer: ReturnType<typeof setTimeout> | null = null;
  const flushDirtyBlocks = (): void => {
    if (liveReasoning) reasoning.refresh(liveReasoning.id);
    if (liveThinking) liveThinking.body.replaceChildren(renderMarkdown(liveThinking.content));
    for (const tb of dirtyBlocks) {
      const raw = textRaw.get(tb) ?? "";
      tb.innerHTML = "";
      tb.appendChild(renderMarkdown(raw));
    }
    dirtyBlocks.clear();
  };
  const scheduleStreamingRender = (): void => {
    if (pendingRenderTimer !== null) return;
    pendingRenderTimer = setTimeout(() => {
      pendingRenderTimer = null;
      flushDirtyBlocks();
    }, 80);
  };
  const pendingForTools = new Map<string, string[]>();

  const ensureEditsCard = () => {
    if (!editsCardHandle) editsCardHandle = buildEditsCard(wrap, deps);
    // Re-append on every access so the card follows the most recent tool / edit.
    // appendChild moves an already-attached node, so this is a no-op when the
    // card is already last.
    bubble.appendChild(editsCardHandle.card);
    return editsCardHandle;
  };

  setLoading(true);
  return {
    root: wrap,
    destroy() {
      destroyed = true;
      delete wrap.dataset.liveMessage;
      setLoading(false);
      activity.destroy(); reasoning.destroy(); progress.destroy();
      if (pendingRenderTimer !== null) clearTimeout(pendingRenderTimer);
      dirtyBlocks.clear();
      textRaw.clear();
      toolStates.clear();
    },
    appendToken(token) {
      if (token.length === 0) return;
      if (liveThinking) { flushDirtyBlocks(); liveThinking = null; }
      if (!textBlock) {
        textBlock = el("div", "la-msg-block la-text-block");
        bubble.appendChild(textBlock);
        textRaw.set(textBlock, "");
      }
      textRaw.set(textBlock, ((textRaw.get(textBlock) ?? "") + token).slice(-24000));
      dirtyBlocks.add(textBlock);
      scheduleStreamingRender();
    },
    appendReasoning(token) {
      if (token.length === 0) return;
      if (splitThinking) {
        if (!liveThinking) {
          const thinking = buildThinkingBlock();
          liveThinking = { body: thinking.body, content: "" };
          bubble.append(thinking.root);
          textBlock = null;
        }
        liveThinking.content = (liveThinking.content + token).slice(-24000);
        scheduleStreamingRender();
        return;
      }
      if (!reasoning.root.parentElement) bubble.prepend(reasoning.root);
      if (!liveReasoning) {
        const record = { id: `live-reasoning-${reasoningSequence++}`, content: "" }; liveReasoning = record;
        reasoning.add({ id: record.id, title: "Reasoning", state: "done", render() { const text = el("div", "la-reasoning-text"); text.append(renderMarkdown(record.content)); return text; } });
      }
      liveReasoning.content = (liveReasoning.content + token).slice(-8000);
      scheduleStreamingRender();
    },
    startTool(callId, name, args) {
      // End any open text block so subsequent tokens start a new one after the tool card.
      if (liveThinking) { flushDirtyBlocks(); liveThinking = null; }
      textBlock = null;
      liveReasoning = null;
      if (!splitThinking && !reasoning.root.parentElement) bubble.prepend(reasoning.root);
      if (!activity.root.parentElement) bubble.prepend(activity.root);
      const record: { name: string; args: Record<string, unknown>; result?: string; error?: boolean; subcalls?: readonly SubcallRecord[] } = { name, args };
      toolStates.set(callId, record);
      const description = describeToolActivity(name, args);
      reasoning.add({ id: callId, title: name, state: "done", render() { const link = el("button", "la-reasoning-tool", `${description.verb} ${description.target}`); link.onclick = () => activity.reveal(callId); return link; } });
      activity.add({ id: callId, title: `${description.verb} ${description.target}`, state: "running", render: () => {
        const card = buildToolCard(callId, record.name, record.args, deps, record.subcalls);
        if (record.result !== undefined) {
          card.classList.remove("is-running");
          card.classList.add(record.error ? "is-error" : "is-done");
          const pre = card.querySelector(".la-tool-body-result pre");
          if (pre) pre.textContent = record.result;
        }
        return card;
      } });
    },
    subagentProgress(callId, subcalls) {
      const record = toolStates.get(callId);
      if (record) record.subcalls = subcalls;
      const card = wrap.querySelector<HTMLElement>(`.la-tool-card[data-call-id="${callId}"]`);
      if (card) updateSubagentPanel(card, subcalls);
    },
    finishTool(callId, result, isError, editIds) {
      const record = toolStates.get(callId);
      if (!record) return;
      record.result = result.slice(0, 8000);
      if (toolStates.size > 128) { const oldest = toolStates.keys().next().value; if (oldest !== undefined && toolStates.get(oldest)?.result !== undefined) toolStates.delete(oldest); }
      record.error = isError;
      activity.finish(callId, isError);
      pendingForTools.set(callId, [...editIds]);
      if (editIds.length === 0) return;
      const card2 = ensureEditsCard();
      for (const id of editIds) {
        const entry = editIndex.get(id);
        if (entry) card2.add(entry);
      }
    },
    attachEdits(edits) {
      for (const e of edits) editIndex.set(e.id, e);
      if (edits.length === 0) return;
      // Fills in late-arriving edits for tools that finished earlier.
      const card = ensureEditsCard();
      const all: EditLogEntry[] = [];
      for (const [, ids] of pendingForTools) {
        for (const id of ids) {
          const entry = editIndex.get(id);
          if (entry) all.push(entry);
        }
      }
      if (all.length > 0) card.rebuild(all);
    },
    addWarning(message) { bubble.append(runNotice(message)); },
    setLoading,
    setActivity(value) {
      if (destroyed || responseStatus !== "streaming") return;
      progress.update(value);
      if (value && (value.phase === "complete" || value.phase === "cancelled" || value.phase === "errored")) responseStatus = value.phase;
      setLoading(responseStatus === "streaming");
    },
    setStatus(status) {
      responseStatus = status;
      setLoading(status === "streaming");
      if (compactionLabel) compactionLabel.textContent = status === "streaming" ? "Compacting context…" : "Context compaction";
      if (status !== "streaming") delete wrap.dataset.liveMessage;
      if (status !== "streaming") { progress.destroy(); activity.setActive(false); }
      if (status === "cancelled") {
        if (!metaLine) { metaLine = el("div", "la-msg-meta", "cancelled"); wrap.appendChild(metaLine); }
        else metaLine.textContent = "cancelled";
      } else if (status === "errored") {
        if (!metaLine) { metaLine = el("div", "la-msg-meta", "errored"); wrap.appendChild(metaLine); }
        else metaLine.textContent = "errored";
      } else if (status === "complete") {
        // Final flush from textRaw, the rendered DOM has already lost the markdown markers.
        if (pendingRenderTimer !== null) { clearTimeout(pendingRenderTimer); pendingRenderTimer = null; }
        for (const tb of Array.from(bubble.querySelectorAll(".la-text-block"))) {
          const raw = textRaw.get(tb as HTMLElement);
          if (raw === undefined) continue;
          (tb as HTMLElement).innerHTML = "";
          (tb as HTMLElement).appendChild(renderMarkdown(raw));
        }
        dirtyBlocks.clear();
      }
    },
    setUsage(usage) {
      if (!usage) return;
      if (!metaLine) {
        metaLine = el("div", "la-msg-meta");
        wrap.appendChild(metaLine);
      }
      const prefix = usage.estimated ? "~" : "";
      metaLine.textContent = `${prefix}${usage.total} tokens`;
      if (usage.estimated) metaLine.title = "Provider did not report usage; tokens estimated locally.";
    },
  };
}

export function renderMessage(msg: ChatMessage, deps: ChatThreadDeps, allEdits: EditIndex | readonly EditLogEntry[]): HTMLElement {
  if (msg.role === "user") return renderUserMessage(msg, deps);
  return renderStaticAssistant(msg, deps, allEdits);
}
