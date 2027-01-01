import { createUuid } from "./uuid";
import { coerceAutoRetries, DEFAULT_AUTO_RETRIES, MAX_AUTO_RETRIES } from "../agent/retry";
import { parseHooksText } from "../agent/hooks";
import { RequestFeedback } from "./request-feedback";
import { mergeHistoryPage, HISTORY_WINDOW_SIZE } from "./history-window";
import { SessionSync } from "./session-sync";
import { messageSessionId } from "../state/session-sync";
import { MessageReader } from "./message-reader";
import { organizeSettings } from "./settings-layout";
import { mountRecordPicker } from "./record-picker";
import { WorkspaceUploads } from "./workspace-upload";
import type { SpindleFrontendContext, SpindleModalHandle } from "lumiverse-spindle-types";
import type {
  BackendToFrontend,
  ChatAssistantMessage,
  ChatMessage,
  ChatSummary,
  ChatUserMessage,
  CharacterSummary,
  ConnectionSummary,
  CharacterStorageEntry,
  EditLogEntry,
  FrontendToBackend,
  MessageImage,
  MessageFile,
  WireImage,
  WireFile,
  RevertOutcomeWire,
  ScopeRef,
  SessionMode,
  SessionStatusWire,
  SessionSummaryWire,
  ChangeApprovalRequestWire,
} from "../types";
import { characterScope, scopeKeyString, canRevertEdit } from "../types";
import { STYLES } from "./styles";
import {
  type AssistantHandle,
  buildEditIndex,
  createStreamingAssistant,
  isCompactionMessage,
  isCompactionPlaceholder,
  renderMessage,
} from "./chat-thread";
import { ChatVirtualizer } from "./chat-virtualizer";
import { openDiffModal, type DiffModalHandle } from "./diff-modal";
import { mountWorkspacePanel, type WorkspacePanelHandle } from "./workspace-panel";
import { mountCombo, type ComboHandle } from "./combo";
import { handleAgentEvent, setTurnStartBlocks, type AgentEventCtx } from "./agent-event-handler";
import { ICON_TRASH, ICON_DOWNLOAD, ICON_PIN, ICON_PIN_OFF, ICON_NEW, ICON_SESSIONS, ICON_SETTINGS, ICON_TICK, ICON_WORKSHOP, ICON_EXPAND, ICON_COLLAPSE, ICON_LUMIAGENT } from "./icons";
import { MOUSEY_SITTING_DATA_URL } from "../generated/mousey";
import { BLOOD_POOL_DATA_URL } from "../generated/blood";
import { MOUSEY_EXPRESSIONS } from "../generated/expressions";
import { POOF_GIF_DATA_URL } from "../generated/poof";
import { createChangeApprovalController } from "./change-approval-modal";
import { createTutorial } from "./tutorial";
import { openCapabilitiesModal } from "./capabilities";

// Combobox sentinel for the "(No character)" entry. The dropdown stores it as
// a string id; everywhere else (state.characterId, wire messages, persisted
// sessions) carries the null directly.
const NO_CHARACTER_SENTINEL = "__none__";
const ICON_STORAGE_KEY = "lumiagent.customIcon.v1";
const MOUSEY_STORAGE_KEY = "lumiagent.customMousey.v1";
const DISPLAY_NAME_STORAGE_KEY = "lumiagent.displayName.v1";
const DEFAULT_DISPLAY_NAME = "LumiAgent";
const DEFAULT_DISPLAY_SHORT = "Agent";

function resolveCustomIconUrl(): string | null {
  try {
    const v = typeof localStorage !== "undefined" ? localStorage.getItem(ICON_STORAGE_KEY) : null;
    if (v && v.startsWith("data:image/")) return v;
  } catch { /* localStorage unavailable */ }
  return null;
}

function resolveMouseyImageUrl(): string {
  try {
    const v = typeof localStorage !== "undefined" ? localStorage.getItem(MOUSEY_STORAGE_KEY) : null;
    if (v && v.startsWith("data:image/")) return v;
  } catch { /* localStorage unavailable */ }
  return MOUSEY_SITTING_DATA_URL;
}

function resolveDisplayName(): { full: string; short: string } {
  try {
    const v = typeof localStorage !== "undefined" ? localStorage.getItem(DISPLAY_NAME_STORAGE_KEY) : null;
    if (v && v.trim().length > 0) {
      const trimmed = v.trim();
      return { full: trimmed, short: trimmed.length > 8 ? trimmed.slice(0, 8) : trimmed };
    }
  } catch { /* localStorage unavailable */ }
  return { full: DEFAULT_DISPLAY_NAME, short: DEFAULT_DISPLAY_SHORT };
}


interface UiState {
  characters: CharacterSummary[];
  connections: ConnectionSummary[];
  sessions: SessionSummaryWire[];
  sessionId: string | null;
  characterId: string | null;
  characterName: string | null;
  connectionId: string | null;
  messages: ChatMessage[];
  edits: EditLogEntry[];
  // Authoritative per-scope ledger snapshots, keyed by scopeKeyString. The
  // backend is the only writer of truth: every scope_edits_pushed replaces
  // one slot. The header badge and the workshop modal both read from here,
  // so there is no second cache to reconcile.
  scopeLedgers: Map<string, readonly EditLogEntry[]>;
  chatsForCharacter: ChatSummary[];
  pinnedChatId: string | null;
  settings: { persona: string; systemPromptOverride: string | null; defaultPersona: string; defaultSystemPromptBody?: string; samplers?: Readonly<Record<string, number | null>>; jailbreak?: string; jailbreakPlacement?: "system_suffix" | "user_suffix" | "assistant_prefill"; workspaceCapBytes?: number | null; workspaceCapDefaultBytes?: number; workspaceFileCapBytes?: number; toolOutputCapTokens?: number | null; toolOutputCapDefaultTokens?: number; cacheMode?: "off" | "system_only" | "full"; parallelToolCalls?: boolean; autoCompaction?: boolean; autoRetries?: number; tpmLimit?: number | null; rpmLimit?: number | null; debugLogging?: boolean; requireChangeApproval?: boolean; reasoningEffort?: "inherit" | "off" | "minimal" | "low" | "medium" | "high" | "max"; reasoningDisplay?: "combined" | "steps"; askMaxQuestions?: number; askMaxOptions?: number; askHeaderMaxChars?: number; askTimeoutMinutes?: number; spendCapTokens?: number | null; hooks?: readonly import("../agent/hooks").HookRule[] } | null;
  pendingPinChatId: string | null;
  // Single-shot, reset after consume so a later list_chats won't re-pin after the user explicitly unpinned.
  autoPinNeeded: boolean;
  // Backend-authoritative session status. isGenerating / compacting are
  // derived from this on every push/load, never inferred locally. Null until
  // the first session_loaded / session_status arrives.
  sessionStatus: SessionStatusWire | null;
  isGenerating: boolean;
  startingSession: boolean;
  compacting: boolean;
  // Set when the current session has a successful compaction boundary. Messages
  // with ts < compactedAt are pre-compaction (read-only, greyed).
  compactedAt: number | null;
  sessionMode: SessionMode;
  contextPromptTokens: number;
  contextTokens: number;
  pendingMessage: string | null;
  pendingMessageId: string | null;
  // Resized image attachments queued in the composer (base64 + mime), sent with
  // the next message. The workspace path is assigned at send time (needs sessionId).
  attachments: { id: string; data: string; mime_type: string }[];
  // Non-image file attachments queued in the composer. Uploaded (chunked) to the
  // workspace at ATTACH time so send is instant; only refs go on the message.
  fileAttachments: { id: string; file: File; name: string; size: number; mime: string; kind: "text" | "binary"; inlineContent?: string; path: string; status: "uploading" | "ready" | "error"; progress: number; error?: string; uploadController?: AbortController }[];
  // Session id the queued attachments were uploaded under. For a not-yet-started
  // session this is generated eagerly so attach-time paths match the send.
  attachmentSessionId: string | null;
  // Wire attachments carried with pendingMessage across the start_session round-trip.
  pendingMessageImages: readonly WireImage[] | null;
  pendingMessageFiles: readonly WireFile[] | null;
  startSessionTimeout: ReturnType<typeof setTimeout> | null;
  streamingAssistant: AssistantHandle | null;
  currentAssistantMessage: ChatAssistantMessage | null;
  diffModal: DiffModalHandle | null;
  workspacePanel: WorkspacePanelHandle | null;
  scopeStorage: readonly CharacterStorageEntry[];
  // View-only: which scope the workshop combo is focused on. Null = follow
  // the active session's scope. Never an authority for the header badge.
  workshopFocusScope: ScopeRef | null;
  loading: boolean;
  // Message id whose bubble currently hosts an inline edit textarea.
  // rerenderThread preserves that bubble while this is set.
  editingMessageId: string | null;
}

function makeId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function showToast(text: string, durationMs = 4000): void {
  const t = document.createElement("div");
  t.className = "la-toast";
  t.textContent = text;
  document.body.appendChild(t);
  requestAnimationFrame(() => t.classList.add("is-visible"));
  setTimeout(() => {
    t.classList.remove("is-visible");
    setTimeout(() => t.remove(), 300);
  }, durationMs);
}

function el(tag: string, cls?: string, text?: string): HTMLElement {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

export function mountDrawer(ctx: SpindleFrontendContext): () => void {
  const removeStyle = ctx.dom.addStyle(STYLES);
  // Namespaced diagnostic logger. Cheap enough to leave on; filterable via the
  // browser console's text filter ("[lumiagent]").
  const dlog = (...args: unknown[]): void => { console.log("[lumiagent]", ...args); };
  const displayName = resolveDisplayName();
  const customIconUrl = resolveCustomIconUrl();
  const tab = ctx.ui.registerDrawerTab({
    id: "lumiagent",
    title: displayName.full,
    shortName: displayName.short,
    description: "Agentic editor for character cards",
    keywords: ["agent", "edit", "translate", "lorebook", "regex"],
    ...(customIconUrl ? { iconUrl: customIconUrl } : { iconSvg: ICON_LUMIAGENT }),
  });

  const root = tab.root;
  root.setAttribute('data-lumiagent-capture-exclude', '');
  root.classList.add("la-drawer");
  const changeApprovals = createChangeApprovalController(ctx);

  const state: UiState = {
    characters: [],
    connections: [],
    sessions: [],
    sessionId: null,
    characterId: null,
    characterName: null,
    connectionId: null,
    messages: [],
    edits: [],
    scopeLedgers: new Map(),
    chatsForCharacter: [],
    pinnedChatId: null,
    settings: null,
    pendingPinChatId: null,
    autoPinNeeded: false,
    sessionStatus: null,
    isGenerating: false,
    startingSession: false,
    compacting: false,
    compactedAt: null,
    sessionMode: "normal",
    contextPromptTokens: 0,
    contextTokens: 128_000,
    pendingMessage: null,
    pendingMessageId: null,
    attachments: [],
    fileAttachments: [],
    attachmentSessionId: null,
    pendingMessageImages: null,
    pendingMessageFiles: null,
    startSessionTimeout: null,
    streamingAssistant: null,
    currentAssistantMessage: null,
    diffModal: null,
    workspacePanel: null,
    scopeStorage: [],
    workshopFocusScope: null,
    loading: false,
    editingMessageId: null,
  };

  const header = el("header", "la-header");

  const makeIconBtn = (cls: string, svg: string, label: string, hint: string): HTMLButtonElement => {
    const b = el("button", `la-btn la-icon-btn ${cls}`) as HTMLButtonElement;
    b.type = "button";
    b.setAttribute("aria-label", label);
    b.title = hint;
    b.innerHTML = svg;
    return b;
  };

  const rowChar = el("div", "la-header-row la-header-row-char");
  const charComboRoot = el("div", "la-combo-host la-combo-host-char");
  charComboRoot.setAttribute("aria-label", "Character");
  const charCombo: ComboHandle = mountCombo(charComboRoot);
  charCombo.setPlaceholder("Pick character");
  const chatPinBtn = makeIconBtn("la-chat-pin-btn", ICON_PIN_OFF, "Pin a chat to share with the agent",
    "Pin a chat (gives the agent message-history access)");
  // Swap both the class (drives the active-tint CSS) and the icon SVG.
  const setChatPinned = (pinned: boolean): void => {
    chatPinBtn.classList.toggle("has-pinned", pinned);
    chatPinBtn.innerHTML = pinned ? ICON_PIN : ICON_PIN_OFF;
  };
  const switchSessionBtn = makeIconBtn("", ICON_SESSIONS, "Switch session", "Switch session");
  const newSessionBtn = makeIconBtn("", ICON_NEW, "Start a new chat session", "New session");
  const expandBtn = makeIconBtn("la-expand-btn", ICON_EXPAND, "Expand to fullscreen", "Expand to fullscreen");
  const settingsBtn = makeIconBtn("", ICON_SETTINGS, "Agent settings", "Agent settings (persona & prompt)");
  const menuBtn = el("button", "la-btn la-icon-btn") as HTMLButtonElement;
  menuBtn.setAttribute("aria-label", "More");
  menuBtn.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/></svg>';
  const connComboRoot = el("div", "la-combo-host la-combo-host-conn");
  connComboRoot.setAttribute("aria-label", "Connection");
  const connCombo: ComboHandle = mountCombo(connComboRoot);
  connCombo.setPlaceholder("Default connection");
  // Session buttons share one tutorial spotlight, so they get a real wrapper
  // (display:contents would report an empty rect to the spotlight).
  const sessionBtns = el("span", "la-session-btns");
  sessionBtns.append(switchSessionBtn, newSessionBtn);
  sessionBtns.setAttribute("data-tut", "sessions");
  rowChar.append(charComboRoot, chatPinBtn, sessionBtns);
  rowChar.setAttribute("data-tut", "char-row");
  settingsBtn.setAttribute("data-tut", "settings");
  connComboRoot.setAttribute("data-tut", "conn");
  expandBtn.setAttribute("data-tut", "expand");

  const rowMeta = el("div", "la-header-row la-header-row-meta");
  const editsBadge = makeIconBtn("la-changes-btn", ICON_WORKSHOP, "Open diff viewer", "Workshop");
  editsBadge.setAttribute("data-tut", "workshop");
  const editsCount = el("span", "la-changes-count", "0");
  editsBadge.appendChild(editsCount);
  rowMeta.append(connComboRoot, editsBadge, expandBtn, settingsBtn, menuBtn);

  let isExpanded = false;
  let originalParent: Node | null = null;
  let originalNextSibling: Node | null = null;
  const setExpanded = (next: boolean): void => {
    if (isExpanded === next) return;
    isExpanded = next;
    if (next) {
      originalParent = root.parentNode;
      originalNextSibling = root.nextSibling;
      document.body.appendChild(root);
    } else if (originalParent) {
      if (originalNextSibling && originalNextSibling.parentNode === originalParent) {
        originalParent.insertBefore(root, originalNextSibling);
      } else {
        originalParent.appendChild(root);
      }
      originalParent = null;
      originalNextSibling = null;
    }
    root.classList.toggle("la-drawer-expanded", next);
    expandBtn.innerHTML = next ? ICON_COLLAPSE : ICON_EXPAND;
    expandBtn.title = next ? "Collapse to drawer" : "Expand to fullscreen";
    expandBtn.setAttribute("aria-label", expandBtn.title);
  };
  expandBtn.addEventListener("click", () => setExpanded(!isExpanded));
  // Esc collapses while focus is anywhere inside the drawer. Doesn't fight the
  // composer textarea because the composer doesn't capture Esc.
  root.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && isExpanded) {
      ev.preventDefault();
      setExpanded(false);
    }
  });

  header.append(rowChar, rowMeta);

  // Thread
  const thread = el("div", "la-thread");
  const emptyState = el("div", "la-empty");
  emptyState.append(
    Object.assign(el("h3"), { textContent: "What can I do?" }),
    Object.assign(el("p"), { textContent: "Pick a character and ask me to translate, refactor, audit, add lorebook entries, or anything else. Every edit shows as a diff you can review and revert. Here are some examples:" }),
  );

  const SUGGESTIONS: ReadonlyArray<{ label: string; send: string }> = [
    {
      label: "Translate this card to English",
      send: "Translate this card to English. Run `survey_cjk` first to see where the source-language content lives; plan from what it reports, not memory. Cover greetings (first_mes + alternate_greetings), UI surfaces (regex replace_string, trigger displays/values, bg-html, scriptstate_defaults), and card System/Post-History instructions. Skip anything already bilingual and internal identifiers. For greetings, `rewrite` the message and be careful of strings that have regex matches. Avoid using mechanical translation methods as sub-string matching will kill your translation, always manually edit surfaces -- unfortunately, there is no easy way to do this, you must inspect every surface and write to it. Ensure you read the full trigger scripts/lua, and find regex surfaces, and default variables before you touch anything, as those contain sensitive string semantics. Avoid touching any regex_find strings and their occurances in the rest of the card. Summarise findings and ask which surfaces to touch before writing. At each stage, please check in with the user to get them to test whether the card surfaces still work as expected, or if anything is broken."
    },
    {
      label: "Add/update a lorebook entry",
      send: "Help me add or update a lorebook entry for a character in this card. First ask which character and what to cover. Use `grep` / `list({path:'wb'})` to check for an existing entry; if one exists, summarise it and ask whether to update or replace. Apply via tool after I confirm, don't paste the entry's prose into chat.",
    },
    {
      label: "Explain this card",
      send: "Audit this card and explain it in plain English: what it's about (setting, premise, characters), what mechanics it runs (status panels, command syntax, regex outputs, time/weather/location systems, mode toggles, dice — name the actual fields), and how the user interacts with it. Skim metadata + world book + regex; if a chat is pinned, glance at a few recent messages for tone. Read-only, no edits.",
    },
    {
      label: "Change a character's gender",
      send: "Help me change the gender of one or more characters. First ask which character(s) and what new gender for each. Then `grep` for every reference: name, pronouns, honorifics, gendered nouns. Map out the surfaces that need to change and show me the plan as (surface, what changes) before applying. Pronouns, possessives, and gendered nouns all need to flip together.",
    },

  ];
  // Onboarding tour chip. Shown until the tour has been opened once; the
  // ⋯ menu keeps a permanent entry for retakes.
  const tourChip = el("button", "la-empty-suggestion la-tour-chip", "New here? Take the two-minute tour ✨") as HTMLButtonElement;
  tourChip.type = "button";
  tourChip.style.display = "none";
  tourChip.addEventListener("click", () => tutorial.open());
  emptyState.appendChild(tourChip);
  let tutorialSeen = true;
  const updateTourChip = (): void => {
    tourChip.style.display = tutorialSeen ? "none" : "";
  };

  const suggestions = el("div", "la-empty-suggestions");
  for (const item of SUGGESTIONS) {
    const s = el("button", "la-empty-suggestion", item.label);
    s.title = item.send;
    s.addEventListener("click", () => {
      setComposerText(item.send);
      void doSend();
    });
    suggestions.appendChild(s);
  }
  emptyState.appendChild(suggestions);

  // Composer
  const composer = el("div", "la-composer");
  const mouseyImg = document.createElement("img");
  mouseyImg.className = "la-mousey";
  mouseyImg.src = resolveMouseyImageUrl();
  mouseyImg.alt = "";
  mouseyImg.setAttribute("aria-hidden", "true");
  mouseyImg.draggable = false;
  composer.appendChild(mouseyImg);
  const mouseyHit = document.createElement("button");
  mouseyHit.type = "button";
  mouseyHit.className = "la-mousey-hit";
  mouseyHit.setAttribute("aria-label", "Play Mousey animation");
  mouseyHit.hidden = true;
  composer.appendChild(mouseyHit);
  const composerInner = el("div", "la-composer-inner");
  const composerArea = el("div", "la-composer-area");
  const textarea = document.createElement("textarea");
  textarea.className = "la-textarea";
  textarea.rows = 1;
  textarea.placeholder = "Ask anything";
  const composerActions = el("div", "la-composer-actions");
  const attachBtn = el("button", "la-attach-btn") as HTMLButtonElement;
  attachBtn.type = "button";
  attachBtn.setAttribute("aria-label", "Attach files or images");
  attachBtn.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>';
  const fileInput = document.createElement("input");
  fileInput.type = "file";
  fileInput.multiple = true;
  fileInput.style.display = "none";
  const sendBtn = el("button", "la-send-btn") as HTMLButtonElement;
  sendBtn.setAttribute("aria-label", "Send");
  sendBtn.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5"/><path d="M5 12l7-7 7 7"/></svg>';
  const cancelBtn = el("button", "la-cancel-btn") as HTMLButtonElement;
  cancelBtn.setAttribute("aria-label", "Stop");
  cancelBtn.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="1.5"/></svg>';
  cancelBtn.style.display = "none";

  // Compaction indicator: a small circular ring whose fill grows with prompt-
  // token usage. Click (when idle) to compact early; the runtime auto-compacts
  // when usage crosses ~84% of the configured context size.
  const compactBtn = el("button", "la-compact-btn") as HTMLButtonElement;
  compactBtn.type = "button";
  compactBtn.setAttribute("aria-label", "Compact context");
  compactBtn.setAttribute("data-tut", "compact");
  const compactRing = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  compactRing.setAttribute("viewBox", "0 0 36 36");
  compactRing.classList.add("la-compact-ring");
  compactRing.innerHTML = `
    <circle class="la-compact-track" cx="18" cy="18" r="15" fill="none" stroke-width="3"/>
    <circle class="la-compact-fill" cx="18" cy="18" r="15" fill="none" stroke-width="3" stroke-dasharray="94.2 94.2" stroke-dashoffset="94.2" transform="rotate(-90 18 18)" stroke-linecap="round"/>
  `;
  compactBtn.appendChild(compactRing);
  const compactTip = el("div", "la-compact-tooltip");
  const compactTipMain = el("div", "la-compact-tooltip-main", "Context fully available.");
  const compactTipSub = el("div", "la-compact-tooltip-sub", "Click to compact now.");
  compactTip.append(compactTipMain, compactTipSub);
  compactBtn.appendChild(compactTip);

  // Plan mode: the session runs read-only until flipped back. Persisted on the
  // session by the backend; the button mirrors session_mode_set.
  const planBtn = el("button", "la-plan-btn") as HTMLButtonElement;
  planBtn.type = "button";
  planBtn.setAttribute("aria-label", "Toggle plan mode (read-only)");
  planBtn.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M8 12.5l3 3 5-6"/></svg>';
  const planTip = el("div", "la-compact-tooltip");
  const planTipMain = el("div", "la-compact-tooltip-main", "Plan mode off");
  planTip.append(planTipMain, el("div", "la-compact-tooltip-sub", "Click to make the agent read-only: it investigates and proposes, you apply."));
  planBtn.appendChild(planTip);
  const updatePlanButton = (): void => {
    const on = state.sessionMode === "plan";
    planBtn.classList.toggle("is-on", on);
    planTipMain.textContent = on ? "Plan mode on (read-only)" : "Plan mode off";
    planBtn.setAttribute("aria-pressed", String(on));
    textarea.placeholder = on ? "Plan mode: ask for analysis or a plan" : "Ask anything";
  };
  planBtn.addEventListener("click", () => {
    const next = state.sessionMode === "plan" ? "normal" : "plan";
    state.sessionMode = next;
    updatePlanButton();
    if (state.sessionId) sendBackend({ type: "set_session_mode", sessionId: state.sessionId, mode: next });
  });

  composerActions.append(planBtn, compactBtn, attachBtn, sendBtn, cancelBtn);
  composerArea.append(textarea, composerActions);
  composerArea.setAttribute("data-tut", "composer");
  const queuedWrap = el("div", "la-queued");
  queuedWrap.style.display = "none";
  const composerAttachments = el("div", "la-attachments");
  composerAttachments.style.display = "none";
  const composerStatus = el("div", "la-composer-status");
  composerStatus.setAttribute("role", "status");
  composerInner.append(queuedWrap, composerAttachments, composerArea, composerStatus);
  composer.appendChild(composerInner);
  composer.appendChild(fileInput);

  // ───── debug snapshot ─────
  // Call __laGeom() from devtools to dump every layout number relevant to
  // the mousey / message / composer overlap. Paste the output back here.
  // Cheap, attached once, never wired into hot paths.
  const dumpGeometry = (): Record<string, unknown> => {
    const threadRect = thread.getBoundingClientRect();
    const composerRect = composer.getBoundingClientRect();
    const mouseyRect = mouseyImg.getBoundingClientRect();
    const threadCS = getComputedStyle(thread);
    const composerCS = getComputedStyle(composer);
    const mouseyCS = getComputedStyle(mouseyImg);
    const drawerCS = thread.parentElement ? getComputedStyle(thread.parentElement) : null;
    // Last rendered message in the virtualizer's inner block.
    const innerEl = thread.querySelector(".la-virt-inner") as HTMLElement | null;
    const messages = innerEl ? Array.from(innerEl.children) as HTMLElement[] : [];
    const lastMsg = messages[messages.length - 1] ?? null;
    const lastMsgRect = lastMsg?.getBoundingClientRect() ?? null;
    const lastMsgActions = lastMsg?.querySelector(".la-msg-actions") as HTMLElement | null;
    const lastActionsRect = lastMsgActions?.getBoundingClientRect() ?? null;
    const spacerEl = thread.querySelector(".la-virt-spacer") as HTMLElement | null;
    const spacerRect = spacerEl?.getBoundingClientRect() ?? null;

    return {
      viewport: { innerWidth: window.innerWidth, innerHeight: window.innerHeight },
      drawer: {
        containerType: drawerCS?.containerType,
        containerName: drawerCS?.containerName,
        width: thread.parentElement?.getBoundingClientRect().width ?? null,
      },
      thread: {
        rect: { top: threadRect.top, bottom: threadRect.bottom, height: threadRect.height, width: threadRect.width },
        paddingTop: threadCS.paddingTop,
        paddingBottom: threadCS.paddingBottom,
        scrollTop: thread.scrollTop,
        scrollHeight: thread.scrollHeight,
        clientHeight: thread.clientHeight,
        overflowAnchor: threadCS.overflowAnchor,
        contain: threadCS.contain,
      },
      composer: {
        rect: { top: composerRect.top, bottom: composerRect.bottom, height: composerRect.height },
        paddingTop: composerCS.paddingTop,
      },
      mousey: {
        rect: { top: mouseyRect.top, bottom: mouseyRect.bottom, height: mouseyRect.height, width: mouseyRect.width },
        cssHeight: mouseyCS.height,
        transform: mouseyCS.transform,
        bottom: mouseyCS.bottom,
        position: mouseyCS.position,
        // How far does mousey extend ABOVE composer top?
        extentAboveComposer: composerRect.top - mouseyRect.top,
        // Where does mousey's TOP sit relative to thread bottom?
        topRelativeToThreadBottom: mouseyRect.top - threadRect.bottom,
      },
      spacer: spacerRect ? {
        rect: { top: spacerRect.top, bottom: spacerRect.bottom, height: spacerRect.height },
        cssHeight: spacerEl ? getComputedStyle(spacerEl).height : null,
      } : null,
      lastMessage: lastMsgRect ? {
        rect: { top: lastMsgRect.top, bottom: lastMsgRect.bottom, height: lastMsgRect.height },
        // The number that matters: distance between message bottom and composer top.
        clearanceToComposerTop: composerRect.top - lastMsgRect.bottom,
        // And from the visible mousey top (the actual overlap hazard).
        clearanceToMouseyTop: mouseyRect.top - lastMsgRect.bottom,
      } : null,
      lastActions: lastActionsRect ? {
        rect: { top: lastActionsRect.top, bottom: lastActionsRect.bottom, height: lastActionsRect.height },
        clearanceToComposerTop: composerRect.top - lastActionsRect.bottom,
        clearanceToMouseyTop: mouseyRect.top - lastActionsRect.bottom,
      } : null,
      messageCount: messages.length,
    };
  };
  type DebugGlobal = { __laGeom?: () => Record<string, unknown> };
  (globalThis as DebugGlobal).__laGeom = dumpGeometry;
  // Log once after first paint so the user has a baseline without typing in
  // devtools. Run again with __laGeom() any time the layout looks wrong.
  queueMicrotask(() => {
    // eslint-disable-next-line no-console
    console.log("[la-geom] initial layout snapshot", dumpGeometry());
  });

  // Auto-grow textarea
  const TEXTAREA_MAX_PX = 84;
  const autosizeTextarea = (): void => {
    if (textarea.clientWidth === 0) return;
    textarea.style.height = "auto";
    const style = getComputedStyle(textarea);
    const border = parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth);
    textarea.style.height = Math.min(textarea.scrollHeight + border, TEXTAREA_MAX_PX) + "px";
  };
  const setComposerText = (value: string): void => {
    textarea.value = value;
    autosizeTextarea();
  };
  let textareaWidth = 0;
  let textareaResizeFrame = 0;
  const textareaObserver = new ResizeObserver(([entry]) => {
    const width = entry?.contentRect.width ?? 0;
    if (width === textareaWidth) return;
    textareaWidth = width;
    cancelAnimationFrame(textareaResizeFrame);
    textareaResizeFrame = requestAnimationFrame(() => {
      textareaResizeFrame = 0;
      autosizeTextarea();
    });
  });
  textareaObserver.observe(textarea);
  textarea.addEventListener("input", autosizeTextarea);
  // Refresh send-button enabled state as the user types (text vs empty
  // changes whether send is allowed depending on last-message role).
  textarea.addEventListener("input", () => updateComposer());

  // Toggle the mousey image's bottom-edge alpha falloff ONLY when there is text
  // that would otherwise hard-edge through the figure. Idle drawer (no typed
  // input, empty / scrolled-away thread) keeps the figure fully opaque.
  let mouseyOverlapRaf: number | null = null;
  const detectMouseyOverlap = (): void => {
    if (mouseyOverlapRaf !== null) return;
    mouseyOverlapRaf = requestAnimationFrame(() => {
      mouseyOverlapRaf = null;
      const m = mouseyImg.getBoundingClientRect();
      const parent = composer.getBoundingClientRect();
      const inputTop = composerArea.getBoundingClientRect().top;
      const hitHeight = Math.max(0, Math.min(m.bottom, inputTop) - m.top);
      mouseyHit.hidden = m.width === 0 || hitHeight === 0;
      mouseyHit.style.left = `${m.left - parent.left - composer.clientLeft}px`;
      mouseyHit.style.top = `${m.top - parent.top - composer.clientTop}px`;
      mouseyHit.style.width = `${m.width}px`;
      mouseyHit.style.height = `${hitHeight}px`;
      if (m.width === 0 || m.height === 0) {
        mouseyImg.classList.remove("la-mousey-overlap");
        return;
      }
      // Only fade against the chat-bar textarea. Thread messages were also
      // being checked, which fired the fade whenever the user scrolled up
      // far enough for a message to pass under the figure.
      const t = textarea.getBoundingClientRect();
      const overlap =
        textarea.value.length > 0 &&
        t.right > m.left && t.left < m.right &&
        t.bottom > m.top && t.top < m.bottom;
      mouseyImg.classList.toggle("la-mousey-overlap", overlap);
    });
  };
  textarea.addEventListener("input", detectMouseyOverlap);
  window.addEventListener("resize", detectMouseyOverlap);
  mouseyImg.addEventListener("load", detectMouseyOverlap);
  const mouseyObserver = new ResizeObserver(detectMouseyOverlap);
  for (const element of [mouseyImg, composer, composerArea]) mouseyObserver.observe(element);

  // Meet-Mousey banner: sits above the header and pushes the UI down until
  // the tour has been played to its finale.
  const meetBanner = el("button", "la-meet-banner") as HTMLButtonElement;
  meetBanner.type = "button";
  meetBanner.style.display = "none";
  meetBanner.append(
    el("span", "la-meet-banner-main", "Click to Meet Mousey!!!"),
    el("span", "la-meet-banner-please", "(please)"),
  );
  meetBanner.addEventListener("click", () => tutorial.open());
  let tutorialDone = true;
  const updateMeetBanner = (): void => {
    meetBanner.style.display = tutorialDone ? "none" : "";
  };

  const threadShell = el("div", "la-thread-shell");
  threadShell.append(thread);
  // Jump buttons. Top goes to the oldest loaded message (scrolling there
  // triggers the next older page as usual); bottom reloads the tail when the
  // newest page is not in memory, otherwise scrolls to the end.
  const jumpWrap = el("div", "la-jump-wrap");
  const jumpTopBtn = el("button", "la-jump-btn la-jump-top") as HTMLButtonElement;
  jumpTopBtn.type = "button";
  jumpTopBtn.setAttribute("aria-label", "Jump to top");
  jumpTopBtn.title = "Jump to top";
  jumpTopBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V6"/><path d="m5 12 7-7 7 7"/></svg>';
  const jumpBottomBtn = el("button", "la-jump-btn la-jump-bottom") as HTMLButtonElement;
  jumpBottomBtn.type = "button";
  jumpBottomBtn.setAttribute("aria-label", "Jump to bottom");
  jumpBottomBtn.title = "Jump to latest";
  jumpBottomBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v13"/><path d="m19 12-7 7-7-7"/></svg>';
  jumpWrap.append(jumpTopBtn, jumpBottomBtn);
  threadShell.appendChild(jumpWrap);
  const JUMP_SHOW_PX = 400;
  const updateJumpButtons = (): void => {
    const fromTop = thread.scrollTop;
    const fromBottom = thread.scrollHeight - thread.scrollTop - thread.clientHeight;
    jumpTopBtn.classList.toggle("is-visible", fromTop > JUMP_SHOW_PX);
    jumpBottomBtn.classList.toggle("is-visible", fromBottom > JUMP_SHOW_PX);
  };
  thread.addEventListener("scroll", updateJumpButtons, { passive: true });
  new ResizeObserver(updateJumpButtons).observe(thread);
  root.append(meetBanner, header, threadShell, composer);
  const historyFeedback = new RequestFeedback(threadShell);
  const commandFeedback = new RequestFeedback(threadShell);
  let waitingCommandSession: string | null = null;
  let openingConversation = false;

  const sessionSync = new SessionSync();
  let historyPage = { start: 0, end: 0, total: 0 };
  let pendingHistory: { requestId: string; sessionId: string; direction: "before" | "after" } | null = null;
  let historySettling = false;
  let historyScrollFrame = 0;
  let historyRestoreFrame = 0;
  let lastHistoryScroll = 0;
  const sendBackend = (msg: FrontendToBackend) => {
    if (msg.type === "load_session") {
      const requestId = sessionSync.request(msg.sessionId, msg.before);
      if (!requestId) return;
      if (waitingCommandSession && waitingCommandSession !== msg.sessionId) {
        commandFeedback.clear();
        waitingCommandSession = null;
      }
      msg = { ...msg, requestId };
      pendingHistory = null;

      openingConversation = state.sessionId !== msg.sessionId;
      const blocking = openingConversation || msg.before === undefined;
      thread.inert = blocking;
      threadShell.classList.toggle("is-syncing", blocking);
      threadShell.classList.toggle("is-opening", openingConversation);
      thread.setAttribute("aria-busy", "true");
      updateComposer();
      const request = msg;
      historyFeedback.begin(msg.requestId!, { label: openingConversation ? "Loading conversation…" : blocking ? "Syncing…" : "Loading messages…",
        position: state.messages.length && state.sessionId === msg.sessionId ? "top" : "center",
        retry: () => sendBackend({ type: "load_session", sessionId: request.sessionId, ...(request.before !== undefined ? { before: request.before } : {}) }),
        onTimeout: () => {
          thread.removeAttribute("aria-busy");
          if (!openingConversation) { thread.inert = false; threadShell.classList.remove("is-syncing"); }
        },
      });
    }
    if (["start_session", "send_message", "continue_session", "edit_user_message", "regenerate_assistant_message", "delete_message", "free_tool_result", "compact_session", "cancel_generation"].includes(msg.type) && "sessionId" in msg && typeof msg.sessionId === "string") {
      const id = msg.sessionId;
      waitingCommandSession = id;
      commandFeedback.begin(id, { label: msg.type === "delete_message" ? "Deleting…" : msg.type === "cancel_generation" ? "Stopping…" : "Waiting…", position: "bottom",
        timeoutMessage: "Still waiting for the server", retryLabel: "Reconnect",
        retry: () => sendBackend({ type: "load_session", sessionId: id }),
      });
    }
    try { ctx.sendToBackend(msg); }
    catch {
      if (msg.type === "load_session" || msg.type === "load_session_page") {
        historyFeedback.fail(msg.requestId!, "Couldn’t reach the server");
        if (msg.type === "load_session") sessionSync.requestId = null;
        else pendingHistory = null;
        thread.removeAttribute("aria-busy");
        if (!openingConversation) { thread.inert = false; threadShell.classList.remove("is-syncing"); }
      } else if (waitingCommandSession) commandFeedback.fail(waitingCommandSession, "Couldn’t reach the server");
    }
  };
  const messageReader = new MessageReader(sendBackend);
  const requestHistory = (direction: "before" | "after") => {
    if (!state.sessionId || sessionSync.requestId || pendingHistory || historySettling) return;
    if (direction === "before" ? historyPage.start <= 0 : historyPage.end >= historyPage.total) return;
    const requestId = createUuid();
    pendingHistory = { requestId, sessionId: state.sessionId, direction };
    historyFeedback.begin(requestId, { label: "Loading messages…", position: direction === "before" ? "top" : "bottom",
      retry: () => requestHistory(direction),
      onTimeout: () => { if (pendingHistory?.requestId === requestId) pendingHistory = null; thread.removeAttribute("aria-busy"); },
    });
    thread.setAttribute("aria-busy", "true");
    sendBackend({ type: "load_session_page", sessionId: state.sessionId, requestId,
      before: direction === "before" ? historyPage.start : Math.min(historyPage.total, historyPage.end + 30) });
  };
  const onHistoryScroll = () => {
    if (historyScrollFrame) return;
    historyScrollFrame = requestAnimationFrame(() => {
      historyScrollFrame = 0;
      const position = thread.scrollTop;
      const delta = position - lastHistoryScroll;
      lastHistoryScroll = position;
      if (historySettling || state.editingMessageId) return;
      if (delta < 0 && position < 600) requestHistory("before");
      else if (delta > 0 && thread.scrollHeight - position - thread.clientHeight < 600) requestHistory("after");
    });
  };
  jumpTopBtn.addEventListener("click", () => {
    thread.scrollTo({ top: 0, behavior: "smooth" });
    requestHistory("before");
  });
  jumpBottomBtn.addEventListener("click", () => {
    if (state.sessionId && historyPage.end < historyPage.total) {
      sendBackend({ type: "load_session", sessionId: state.sessionId });
      return;
    }
    virtualizer.scrollToBottom();
    thread.scrollTo({ top: thread.scrollHeight, behavior: "smooth" });
  });
  const receiveHistoryPage = (msg: Extract<BackendToFrontend, { type: "session_page" }>) => {
    const pending = pendingHistory;
    if (!pending || pending.requestId !== msg.requestId || pending.sessionId !== msg.sessionId || state.sessionId !== msg.sessionId) return;
    pendingHistory = null;
    historyFeedback.finish(msg.requestId!);

    thread.removeAttribute("aria-busy");
    if (!msg.sync || msg.sync.epoch !== sessionSync.revision?.epoch || msg.sync.sequence < sessionSync.revision.sequence) return;
    const merged = mergeHistoryPage({ ...historyPage, messages: state.messages }, { ...msg.page, messages: msg.messages }, pending.direction);
    if (!merged) {
      const anchor = virtualizer.captureAnchor();
      const index = anchor ? state.messages.findIndex(message => message.id === anchor.id) : 0;
      sendBackend({ type: "load_session", sessionId: msg.sessionId, before: Math.min(msg.page.total, historyPage.start + Math.max(0, index) + 15) });
      return;
    }
    const anchor = virtualizer.captureAnchor();
    historySettling = true;
    state.messages = [...merged.messages];
    historyPage = { start: merged.start, end: merged.end, total: merged.total };
    if (state.currentAssistantMessage && !state.messages.some(message => message.id === state.currentAssistantMessage!.id)) {
      state.streamingAssistant?.destroy();
      state.streamingAssistant = null;
      state.currentAssistantMessage = null;
    }
    if (merged.end === merged.total) {
      sessionSync.revision = msg.sync;
      if (!state.streamingAssistant && msg.status.phase !== "idle") rehydrateStreamingTurn();
      applyStatus(msg.status);
    }
    if (anchor) virtualizer.restoreAnchor(anchor);
    else virtualizer.setCount();
    historyRestoreFrame = requestAnimationFrame(() => {
      historyRestoreFrame = 0;
      if (state.sessionId !== msg.sessionId || sessionSync.requestId) { historySettling = false; return; }
      if (anchor) virtualizer.restoreAnchor(anchor);
      lastHistoryScroll = thread.scrollTop;
      historySettling = false;
    });
  };
  void import("./image-cache").then((m) => m.configureImageCache((path) => sendBackend({ type: "ws_read_image", path })));

  // The picker may show a default before preferences arrive.
  const withConnection = <T extends object>(msg: T): T => {
    let id = connCombo.getValue() ?? state.connectionId;
    if (!id || !state.connections.some((c) => c.id === id)) {
      id = state.connections.find((c) => c.is_default)?.id ?? null;
    }
    return id ? { ...msg, connectionId: id } : msg;
  };

  const refreshLists = () => {
    if (!state.settings) sendBackend({ type: "get_settings" });
    sendBackend({ type: "list_characters" });
    sendBackend({ type: "list_connections" });
    sendBackend({ type: "list_sessions" });
    sendBackend({ type: "get_ui_prefs" });
    sendBackend({ type: "get_phoneline_pairings" });
  };

  const renderCharOptions = () => {
    charCombo.setDisabled(false);
    charCombo.setPlaceholder("Pick character");
    // Top entry: general-purpose chat with no character context. Tools that
    // need a character are filtered out of the schema in this mode.
    const noneItem = { id: NO_CHARACTER_SENTINEL, label: "All Characters", sublabel: "no focus, address any character by id" };
    if (state.characters.length === 0) {
      charCombo.setItems([noneItem]);
    } else {
      charCombo.setItems([
        noneItem,
        ...state.characters.map((c) => ({
          id: c.id,
          label: c.id === state.characterId ? `${c.name} (Active)` : c.name,
          sublabel: `${c.chat_count} chats · ${c.world_book_ids.length} WB · ${c.regex_script_count} regex`,
        })),
      ]);
    }
    charCombo.setValue(state.characterId ?? NO_CHARACTER_SENTINEL, true);
    // Re-list responses can land mid-generation; reassert the busy lock so a
    // refresh never silently re-enables character switching.
    updateLocks();
  };

  const renderConnOptions = () => {
    const cur = connCombo.getValue();
    if (state.connections.length === 0) {
      connCombo.setItems([]);
      connCombo.setPlaceholder("No connections");
      connCombo.setDisabled(true);
      return;
    }
    connCombo.setDisabled(false);
    connCombo.setPlaceholder("Default connection");
    connCombo.setItems(state.connections.map((c) => ({
      id: c.id,
      label: `${c.name}${c.is_default ? " *" : ""}`,
      sublabel: `${c.provider}${c.model ? ` · ${c.model}` : ""}`,
    })));
    // Resolution: persisted -> current value -> default. connections_pushed
    // often arrives BEFORE ui_prefs_pushed; without this ordering the initial
    // render picks the default and pins it as the "current" value, then the
    // persisted choice that arrives moments later would lose the tiebreak.
    if (state.connectionId && state.connections.some((c) => c.id === state.connectionId)) {
      connCombo.setValue(state.connectionId, true);
    } else if (cur && state.connections.some((c) => c.id === cur)) {
      connCombo.setValue(cur, true);
    } else {
      const def = state.connections.find((c) => c.is_default);
      if (def) connCombo.setValue(def.id, true);
    }
    updateLocks();
  };

  // The scope the active session points at. A no-character chat has no
  // active scope, so its header badge is always 0 (Lumiverse-scope edits
  // surface in the workshop, not the header).
  const activeScope = (): ScopeRef | null =>
    state.characterId !== null ? characterScope(state.characterId) : null;

  // Pure projection of one authoritative snapshot. Never reconciles.
  const scopeEntries = (scope: ScopeRef | null): readonly EditLogEntry[] =>
    scope ? state.scopeLedgers.get(scopeKeyString(scope)) ?? [] : [];

  // What the workshop modal shows: the combo-focused scope if the user
  // picked one, otherwise the active session's scope.
  const workshopScope = (): ScopeRef | null => state.workshopFocusScope ?? activeScope();

  // Combo options for the workshop. scopeStorage only lists scopes that
  // already have a ledger, so a freshly-selected diffless character would be
  // absent and the combo would fall through to the first character that does
  // have edits. Always surface the active character so opening the workshop
  // lands on it (empty diff is the correct, ephemeral view).
  const buildScopeOptions = (): ReadonlyArray<{ scope: ScopeRef; label: string; changeCount: number; chatCount?: number; msgCount?: number; attachedToPersona?: { id: string; name: string } }> => {
    const opts = state.scopeStorage.map((e) => ({
      scope: e.scope ?? characterScope(e.characterId),
      label: e.label ?? e.characterName,
      // Reverted commits are purged, so editCount is the live change count.
      changeCount: e.editCount,
      ...(e.chatCount !== undefined ? { chatCount: e.chatCount } : {}),
      ...(e.msgCount !== undefined ? { msgCount: e.msgCount } : {}),
      ...(e.attachedToPersona ? { attachedToPersona: e.attachedToPersona } : {}),
    }));
    const active = activeScope();
    if (active && !opts.some((o) => scopeKeyString(o.scope) === scopeKeyString(active))) {
      opts.unshift({ scope: active, label: state.characterName ?? "Current character", changeCount: 0 });
    }
    return opts;
  };

  const updateSessionBar = () => {
    const scope = activeScope();
    if (scope) {
      const source = scopeEntries(scope);
      const liveEdits = source.filter((e) => !e.reverted).length;
      editsCount.textContent = String(liveEdits);
      editsBadge.classList.toggle("has-edits", source.length > 0);
      return;
    }
    // No-character session: there is no active scope, so the badge reflects
    // Lumiverse-scope changes (persona / preset / world_book / regex / chat),
    // summed from the scope storage list (non-character entries carry `scope`).
    let total = 0;
    for (const e of state.scopeStorage) if (e.scope && e.scope.kind !== "character") total += e.liveEditCount;
    editsCount.textContent = String(total);
    editsBadge.classList.toggle("has-edits", total > 0);
  };

  const COMPACT_RING_CIRC = 94.2;
  const COMPACT_AUTO_THRESHOLD = 0.84;
  const updateCompactButton = (): void => {
    const ctxTokens = Math.max(1, state.contextTokens);
    const used = state.contextPromptTokens / ctxTokens;
    const clamped = Math.max(0, Math.min(1, used));
    const fill = compactRing.querySelector(".la-compact-fill") as SVGCircleElement | null;
    if (fill) {
      fill.style.strokeDashoffset = String(COMPACT_RING_CIRC * (1 - clamped));
    }
    compactBtn.classList.toggle("is-near-limit", clamped >= 0.6 && clamped < COMPACT_AUTO_THRESHOLD);
    compactBtn.classList.toggle("is-at-limit", clamped >= COMPACT_AUTO_THRESHOLD);
    compactBtn.classList.toggle("is-busy", state.compacting);
    const remaining = Math.max(0, 1 - clamped);
    const remainingPct = Math.round(remaining * 100);
    if (state.compacting) {
      compactTipMain.textContent = "Compacting...";
      compactTipSub.textContent = "Replacing history with a handoff primer.";
    } else if (state.contextPromptTokens === 0) {
      compactTipMain.textContent = "Context fully available.";
    } else {
      compactTipMain.textContent = `${remainingPct}% context remaining.`;
    }
    if (!state.compacting) compactTipSub.textContent = state.settings?.autoCompaction === false
      ? "Automatic compaction is off. Click to compact manually."
      : "Automatic compaction at 84% used. Click to compact now.";
    const canClick = !!state.sessionId && !state.isGenerating && !state.startingSession && !state.compacting;
    compactBtn.disabled = !canClick;
  };

  compactBtn.addEventListener("click", () => {
    if (!state.sessionId || state.isGenerating || state.startingSession || state.compacting) return;
    state.compacting = true;
    updateCompactButton();
    // Refresh composer + input locks: compaction holds the session for several
    // seconds, during which Send must disable and the character / pin / connection
    // controls must lock, exactly as they do during a generation.
    updateComposer();
    sendBackend(withConnection({ type: "compact_session", sessionId: state.sessionId }));
  });

  // What a Send click does, derived from the backend-authoritative status
  // (with a local-message fallback only for the pre-first-status window of a
  // brand-new session). The click handler dispatches on this; it never
  // recomputes the decision.
  let sendMode: "new" | "continue" | "recover" | "disabled" = "disabled";

  // Lock the surfaces that mutate the session the agent is using. Anything
  // other than an idle session means a generation or compaction is live.
  const updateLocks = () => {
    const busy = state.isGenerating || state.startingSession || state.compacting;
    charCombo.setDisabled(busy);
    chatPinBtn.disabled = busy;
    // connCombo is also disabled when there are no connections; don't
    // re-enable it here in that case.
    if (state.connections.length > 0) connCombo.setDisabled(busy);
  };

  const setComposerStatus = (text: string) => {
    // Never stomp a sticky error (e.g. the start_session timeout notice).
    // doSend clears is-error before a fresh attempt.
    if (composerStatus.classList.contains("is-error")) return;
    composerStatus.textContent = text;
  };

  // Death easter egg state. deathPending arms on a successful mousey_die tool
  // call and fires the explosion when the farewell turn ends.
  let mouseyDead = false;
  let deathPending = false;

  const updateComposer = () => {
    if (openingConversation) {
      sendBtn.style.display = "flex";
      sendBtn.disabled = true;
      cancelBtn.style.display = "none";
      sendMode = "disabled";
      return;
    }
    if (mouseyDead) {
      sendBtn.style.display = "";
      sendBtn.disabled = true;
      cancelBtn.style.display = "none";
      textarea.disabled = true;
      textarea.placeholder = "Mousey is Dead...";
      composer.classList.add("la-composer-dead");
      setComposerStatus("");
      sendMode = "disabled";
      updateLocks();
      updateCompactButton();
      return;
    }
    textarea.placeholder = "Ask anything";
    composer.classList.remove("la-composer-dead");
    sendBtn.disabled = false;
    const busy = state.isGenerating || state.startingSession || state.compacting;
    if (busy) {
      const hasDraft = textarea.value.trim().length > 0 || state.attachments.length > 0 || state.fileAttachments.length > 0;
      sendBtn.style.display = hasDraft ? "flex" : "none";
      cancelBtn.style.display = hasDraft ? "none" : "flex";
      sendBtn.disabled = state.startingSession || state.compacting || state.fileAttachments.some(attachment => attachment.status === "uploading");
      cancelBtn.disabled = state.startingSession;
      textarea.disabled = false;
      setComposerStatus("");
      sendMode = "disabled";
    } else {
      sendBtn.style.display = "";
      cancelBtn.style.display = "none";
      textarea.disabled = false;

      const st = state.sessionStatus;
      const statusFresh = !!st && st.sessionId === state.sessionId;
      // Attachments alone are sendable (image/file-only message), so they count
      // as content for send-mode purposes.
      const hasText = textarea.value.trim().length > 0 || state.attachments.length > 0 || state.fileAttachments.length > 0;
      const recoverable = statusFresh && st!.phase === "idle"
        && st!.lastAssistantStatus === "errored" && st!.lastAssistantEmpty
        && st!.lastAssistantId !== null;
      // Authoritative last-role; fall back to the local mirror only before the
      // first status arrives (typing into a brand-new unsent session).
      const lastRole = statusFresh
        ? st!.lastMessageRole
        : (state.messages[state.messages.length - 1]?.role ?? null);

      if (hasText) {
        // Typed text always sends: new session, new user turn, or a follow-up
        // after a completed assistant message.
        sendMode = "new";
        setComposerStatus(state.sessionId ? "" : "Type a message and press Send. A new session will start automatically.");
      } else if (recoverable) {
        sendMode = "recover";
        setComposerStatus("Last response failed empty. Press Send to retry it.");
      } else if (!!state.sessionId && (lastRole === "user" || (statusFresh && (st!.lastAssistantStatus === "errored" || st!.lastAssistantStatus === "cancelled")))) {
        sendMode = "continue";
        setComposerStatus("Continue from saved progress");
      } else {
        // Assistant message last (completed/cancelled), or empty thread with
        // no text: nothing to send.
        sendMode = "disabled";
        setComposerStatus(state.sessionId ? "" : "Type a message and press Send. A new session will start automatically.");
      }
      // Block send until every queued file finishes uploading.
      const uploading = state.fileAttachments.some((a) => a.status === "uploading");
      sendBtn.disabled = sendMode === "disabled" || uploading;
      if (uploading) setComposerStatus("Uploading attachments…");
    }
    updateLocks();
    updateCompactButton();
  };

  // The single point where backend-authoritative status becomes UI state.
  // Every session_loaded / session_status flows through here so a reload mid
  // generation reconstructs the button, locks, and ring correctly.
  const applyStatus = (st: SessionStatusWire): void => {
    if (st.sessionId !== state.sessionId) return;
    state.sessionStatus = st;
    state.isGenerating = st.phase === "generating";
    state.compacting = st.phase === "compacting";
    state.startingSession = false;
    clearStartTimeout();
    if (st.phase === "idle") {
      state.streamingAssistant?.setLoading(false);
      state.loading = false;
    }
    state.contextPromptTokens = st.promptTokens;
    if (st.contextTokens > 0) state.contextTokens = st.contextTokens;
    updateComposer();
    updateSessionBar();
  };

  // ───── death easter egg ─────
  // The mousey_die tool sets prefs.mouseyDead; the portrait explodes into a
  // blood pool once the farewell turn ends, and chat locks until the user
  // clicks the remains.
  const deathCallIds = new Set<string>();
  // Clicks on the remains revive her, so the same rapid clicking that killed
  // her must not bounce her straight back. Revive opens 1s after the pool lands.
  const REVIVE_COOLDOWN_MS = 1000;
  let reviveAllowedAt = 0;
  const enterDeadState = (animated: boolean): void => {
    if (mouseyDead) return;
    mouseyDead = true;
    reviveAllowedAt = Number.POSITIVE_INFINITY;
    setComposerText("");
    // A lingering overlap mask would clip the blood pool's glow to the
    // image box (masks cut the drop-shadow painted outside it).
    mouseyImg.classList.remove("la-mousey-overlap");
    updateComposer();
    const becomeBlood = (): void => {
      mouseyImg.classList.remove("la-mousey-exploding");
      mouseyImg.src = BLOOD_POOL_DATA_URL;
      mouseyImg.classList.add("la-mousey-blood");
      mouseyHit.setAttribute("aria-label", "Restore Mousey from backup");
      reviveAllowedAt = Date.now() + REVIVE_COOLDOWN_MS;
    };
    if (animated) {
      mouseyImg.classList.add("la-mousey-exploding");
      setTimeout(becomeBlood, 480);
    } else {
      becomeBlood();
    }
  };
  // Portrait-width poof cloud centered on the portrait; the gif loops, so it
  // is removed just before its 900ms cycle restarts.
  const playRevivePoof = (): void => {
    const parent = mouseyImg.parentElement;
    if (!parent) return;
    const pr = parent.getBoundingClientRect();
    const mr = mouseyImg.getBoundingClientRect();
    const img = document.createElement("img");
    img.className = "la-mousey-poof";
    img.src = POOF_GIF_DATA_URL;
    img.alt = "";
    const size = mr.width;
    img.style.width = `${size}px`;
    img.style.left = `${mr.left - pr.left}px`;
    img.style.top = `${mr.top - pr.top + (mr.height - size) / 2}px`;
    parent.appendChild(img);
    setTimeout(() => img.remove(), 880);
  };

  const reviveMousey = (): void => {
    if (!mouseyDead) return;
    mouseyDead = false;
    mouseyImg.classList.remove("la-mousey-blood");
    mouseyImg.src = resolveMouseyImageUrl();
    mouseyImg.classList.add("la-mousey-reviving");
    // Measure after the swap has laid out so the cloud centers on the
    // restored portrait, not the blood pool.
    requestAnimationFrame(() => playRevivePoof());
    setTimeout(() => mouseyImg.classList.remove("la-mousey-reviving"), 700);
    mouseyImg.title = "";
    mouseyImg.setAttribute("aria-hidden", "true");
    mouseyImg.removeAttribute("role");
    mouseyImg.removeAttribute("aria-label");
    mouseyHit.setAttribute("aria-label", "Play Mousey animation");
    updateComposer();
    sendBackend({ type: "update_ui_prefs", connectionId: state.connectionId, lastSessionId: state.sessionId, mouseyDead: false });
    sendBackend({ type: "mousey_revived", sessionId: state.sessionId });
  };
  // Poke easter egg: only the stock portrait complains, a custom one stays
  // quiet. The count resets on death so the revived Mousey starts fresh.
  const POKE_LINES: ReadonlyArray<{ at: number; text: string }> = [
    { at: 10, text: "What?" },
    { at: 20, text: "Hey! Stop that >:(" },
    { at: 40, text: "If you don't stop... something bad will happen." },
  ];
  const POKE_DEATH_AT = 55;
  let pokeCount = 0;
  let pokeBubbleTimer: ReturnType<typeof setTimeout> | null = null;
  const pokeBubble = el("div", "la-mousey-bubble");
  pokeBubble.setAttribute("role", "status");
  pokeBubble.hidden = true;
  composer.appendChild(pokeBubble);
  const showPokeBubble = (text: string, ms: number): void => {
    const m = mouseyImg.getBoundingClientRect();
    const parent = composer.getBoundingClientRect();
    pokeBubble.textContent = text;
    pokeBubble.hidden = false;
    pokeBubble.style.left = `${Math.max(4, m.left - parent.left + m.width * 0.55)}px`;
    pokeBubble.style.bottom = `${parent.bottom - m.top + 4}px`;
    if (pokeBubbleTimer !== null) clearTimeout(pokeBubbleTimer);
    pokeBubbleTimer = setTimeout(() => { pokeBubble.hidden = true; pokeBubbleTimer = null; }, ms);
  };
  const isStockPortrait = (): boolean => resolveMouseyImageUrl() === MOUSEY_SITTING_DATA_URL;
  mouseyHit.addEventListener("click", () => {
    if (mouseyDead) {
      if (Date.now() >= reviveAllowedAt) reviveMousey();
      return;
    }
    // Alive: a little nudge. Remove-reflow-add so rapid clicks retrigger.
    mouseyImg.classList.remove("la-mousey-nudge");
    void mouseyImg.offsetWidth;
    mouseyImg.classList.add("la-mousey-nudge");
    if (!isStockPortrait()) return;
    pokeCount++;
    const line = POKE_LINES.find((l) => l.at === pokeCount);
    if (line) { showPokeBubble(line.text, 2600); return; }
    if (pokeCount >= POKE_DEATH_AT) {
      pokeCount = 0;
      showPokeBubble("...I warned you.", 1200);
      enterDeadState(true);
      sendBackend({ type: "update_ui_prefs", connectionId: state.connectionId, lastSessionId: state.sessionId, mouseyDead: true });
    }
  });
  mouseyImg.addEventListener("animationend", (ev) => {
    if (ev.animationName === "la-mousey-nudge") mouseyImg.classList.remove("la-mousey-nudge");
  });

  // Optimistic prune so the UI doesn't flash the reverted row before the
  // backend's authoritative scope_edits_pushed arrives. The session mirror
  // and every scope slot drop the id; the push then re-syncs the one scope.
  const spliceEntries = (ids: ReadonlySet<string>): void => {
    if (ids.size === 0) return;
    state.edits = state.edits.filter((e) => !ids.has(e.id));
    for (const [key, entries] of state.scopeLedgers) {
      state.scopeLedgers.set(key, entries.filter((e) => !ids.has(e.id)));
    }
  };

  const handleRevertOutcome = async (editId: string, outcome: RevertOutcomeWire, scope: ScopeRef): Promise<void> => {
    if (outcome.kind === "clean" || outcome.kind === "noop_already_reverted") {
      const removed = new Set<string>([editId]);
      if (outcome.kind === "clean" && outcome.cascadedEditIds && outcome.cascadedEditIds.length > 0) {
        for (const id of outcome.cascadedEditIds) removed.add(id);
        const n = outcome.cascadedEditIds.length;
        composerStatus.textContent = `Reverted, along with ${n} dependent edit${n === 1 ? "" : "s"} that built on it.`;
        composerStatus.classList.remove("is-error");
      }
      spliceEntries(removed);
      rerenderThread();
      updateSessionBar();
      if (state.diffModal) state.diffModal.setEdits(scopeEntries(workshopScope()));
      return;
    }
    if (outcome.kind === "failed") {
      composerStatus.textContent = `Revert failed: ${outcome.error}`;
      composerStatus.classList.add("is-error");
      // Reset the modal's revert button (stuck on "Reverting…"): only a clean
      // revert pushes scope_edits_pushed, so a failure leaves it disabled.
      if (state.diffModal) state.diffModal.setEdits(scopeEntries(workshopScope()));
      return;
    }
    if (outcome.kind === "external_diverged" && outcome.canForce === false) {
      const message = `Undo stopped to preserve current memory state. ${outcome.currentSample}`;
      composerStatus.textContent = message;
      composerStatus.classList.add("is-error");
      showToast(message, 8000);
      if (state.diffModal) state.diffModal.setEdits(scopeEntries(workshopScope()));
      return;
    }
    // External-divergence path: spindle value drifted outside the agent.
    // (superseded is now a defensive case; cascade-by-default in the backend
    // means we shouldn't normally land here for chained edits.)
    const message = outcome.kind === "superseded"
      ? `${outcome.laterEditIds.length} later edit(s) couldn't be re-applied without this one. Force-revert anyway? Affected later edits will also be marked reverted.`
      : `The field has been changed outside the agent since this edit.\n\nCurrent value starts with:\n${outcome.currentSample.slice(0, 200)}\n\nForce-revert anyway (this overwrites the external change)?`;
    const c = await ctx.ui.showConfirm({
      title: outcome.kind === "superseded" ? "Dependent edits exist" : "External change detected",
      message,
      variant: "warning",
      confirmLabel: "Force revert",
    });
    if (c.confirmed) {
      // Use the edit's own scope (persona / chat / preset / world_book /
      // regex_script), not state.characterId, so a force-revert of a
      // non-character edit hits the right ledger and works in no-character chats.
      sendBackend({ type: "revert_edit", characterId: scope.id, editId, force: true, scope });
    } else if (state.diffModal) {
      // Cancelled the force-revert confirm: reset the modal's stuck button.
      state.diffModal.setEdits(scopeEntries(workshopScope()));
    }
  };

  // Open the workshop on the Files tab and focus a specific file. Used by
  // the Settings → Open agent notes shortcut. Mounts the panels lazily if
  // the modal has never been opened.
  const openWorkshopOnFile = (path: string): void => {
    openDiffs();
    state.diffModal?.focusTab("files");
    state.workspacePanel?.focusFile(path);
  };

  const openDiffs = (initialEditId?: string) => {
    if (state.diffModal && state.diffModal.isOpen()) {
      state.diffModal.setEdits(scopeEntries(workshopScope()));
      if (initialEditId) state.diffModal.focusEdit(initialEditId);
      return;
    }
    state.diffModal = null;
    // Build (or reuse) the workspace panel so its tree survives modal reopens
    // and its in-flight requests don't get re-fired every time.
    if (!state.workspacePanel) {
      state.workspacePanel = mountWorkspacePanel({ ctx, sendBackend, upload: (file, path, progress) => workspaceUploads.upload(file, path, progress) });
    }
    state.diffModal = openDiffModal(ctx, {
      getEdits: () => scopeEntries(workshopScope()),
      getScopes: () => buildScopeOptions(),
      getSelectedScope: () => workshopScope(),
      readEdit: (entry, part, offset) => messageReader.edit(entry.scope, entry.id, part, offset),
      onSelectScope: (scope) => {
        state.workshopFocusScope = scope;
        sendBackend({ type: "load_character_workshop", characterId: scope.id, scope });
      },
      onRevert: async (editId) => {
        const scope = workshopScope();
        if (!scope) return;
        sendBackend({ type: "revert_edit", characterId: scope.id, editId, scope });
      },
      onRevertAll: async (scope) => {
        const c = await ctx.ui.showConfirm({
          title: "Revert all edits",
          message: "Revert every live edit in this scope? Cascade-aware. The ledger keeps history so reverts can be undone individually.",
          variant: "danger",
          confirmLabel: "Revert all",
        });
        if (c.confirmed) sendBackend({ type: "revert_character_all", characterId: scope.id, scope });
      },
      onForget: async (scope) => {
        const c = await ctx.ui.showConfirm({
          title: "Forget changes",
          message: "Permanently clear this scope's edit ledger? The underlying data is NOT touched, but you won't be able to revert any of these edits afterwards.",
          variant: "danger",
          confirmLabel: "Forget",
        });
        if (c.confirmed) sendBackend({ type: "squash_character", characterId: scope.id, scope });
      },
      onScopesNeeded: () => sendBackend({ type: "list_characters_storage" }),
      onClose: () => {
        state.diffModal = null;
        // Drop the combo focus so reopening follows the active session's
        // scope again. No refetch: the active scope's slot is already cached
        // and the badge reads it directly.
        state.workshopFocusScope = null;
      },
      filesPanel: state.workspacePanel.root,
    }, {
      ...(initialEditId !== undefined ? { initialEditId } : {}),
      // No character in this chat: open straight to the Lumiverse tab,
      // since the Characters tab would have nothing to show.
      ...(state.characterId === null ? { initialTab: "lumiverse" as const } : {}),
    });
  };

  // ChatVirtualizer renders only the messages currently in the viewport
  // (plus an overscan window). For long sessions this drops per-rerender
  // cost from O(messages) to O(visible), and the per-message edit-id
  // lookup becomes O(1) via the indexed map.
  let renderEditIndex = buildEditIndex(state.edits);
  const virtualizer = new ChatVirtualizer({
    scrollContainer: thread,
    getMessages: () => state.messages,
    renderMessage: (msg) => {
      // Streaming message → hand back the live AssistantHandle's root so
      // tokens / tool events continue to mutate the same DOM node.
      if (state.streamingAssistant && msg.id === state.currentAssistantMessage?.id) {
        return state.streamingAssistant.root;
      }
      const deps = makeThreadDeps();
      const anchorId = rollingAnchorId();
      const node = renderMessage(msg, deps, renderEditIndex);
      if (anchorId !== null && msg.id === anchorId) {
        const wrap = document.createElement("div");
        wrap.appendChild(node);
        const divider = el("div", "la-cache-divider");
        divider.appendChild(el("span", "la-cache-divider-label", "messages above this line are cached"));
        wrap.appendChild(divider);
        return wrap;
      }
      return node;
    },
    // Rough first-paint estimates by role; ResizeObserver corrects after
    // mount. User bubbles are short; assistant turns with tool cards are
    // taller.
    estimateSize: (msg) => msg.role === "user" ? 80 : 280,
  });

  // Redraws finished bubbles without touching the live turn's loading state.
  const refreshRenderedMessages = (): void => {
    if (!state.sessionId || state.messages.length === 0) return;
    if (state.editingMessageId) virtualizer.clearExcept(state.editingMessageId);
    else virtualizer.clear();
    virtualizer.setCount();
  };

  const rerenderThread = () => {
    state.loading = false;
    if (!state.sessionId || state.messages.length === 0) {
      virtualizer.clear();
      if (!thread.contains(emptyState)) thread.appendChild(emptyState);
      virtualizer.setCount();
      return;
    }
    if (thread.contains(emptyState)) thread.removeChild(emptyState);
    renderEditIndex = buildEditIndex(state.edits);
    // Evict every cached message so revert / edit-id splices propagate to
    // the per-message "Edits" cards. Preserve a bubble in inline-edit mode
    // so its live textarea's focus and cursor survive the re-sync.
    if (state.editingMessageId) virtualizer.clearExcept(state.editingMessageId);
    else virtualizer.clear();
    virtualizer.setCount();
  };

  // Error banners are appended directly to the scroll container (outside the
  // virtualizer), so they survive rerenderThread by design. Call this on
  // session change and on the next generation start so they don't accumulate.
  const clearErrorBanners = (): void => {
    for (const node of Array.from(thread.querySelectorAll(".la-error-banner"))) {
      node.remove();
    }
  };

  // Single render pass: thread + session bar + composer in one call. Handlers
  // that change "shape of conversation" state (session switch, message
  // add/edit/delete, edit revert, generation lifecycle) call this so no one
  // forgets one of the three. Hot-path streaming events still update parts
  // surgically; this is for state transitions, not per-token churn.
  const render = (): void => {
    rerenderThread();
    updateSessionBar();
    updateComposer();
  };

  // Per-message banners count edits this session attributed to a message,
  // across every scope, so the session mirror is the right source.
  const liveEditsForAssistantMessage = (assistantMessageId: string): number => {
    return state.messages.find(message => message.id === assistantMessageId)?.editCounts?.own ?? state.edits.filter((e) => e.assistantMessageId === assistantMessageId && canRevertEdit(e)).length;
  };
  const liveEditsAfterUserMessage = (userMessageId: string): number => {
    const idx = state.messages.findIndex((m) => m.id === userMessageId && m.role === "user");
    if (idx < 0) return 0;
    const counts = state.messages[idx]?.editCounts;
    if (counts) return counts.following;
    const tailAssistantIds = new Set(state.messages.slice(idx + 1).filter((m) => m.role === "assistant").map((m) => m.id));
    return state.edits.filter((e) => e.assistantMessageId !== undefined && tailAssistantIds.has(e.assistantMessageId) && canRevertEdit(e)).length;
  };
  const promptEditsAction = async (opts: { liveEditCount: number; action: "edit" | "regenerate" | "delete" }): Promise<"keep" | "revert" | "cancel"> => {
    const verb = opts.action === "edit"
      ? "editing this message"
      : opts.action === "regenerate"
        ? "regenerating this response"
        : "deleting this message";
    const tail = opts.action === "delete"
      ? `${opts.liveEditCount} edit${opts.liveEditCount === 1 ? " was" : "s were"} made by this response. Revert ${opts.liveEditCount === 1 ? "it" : "them"} on the character now, or leave ${opts.liveEditCount === 1 ? "it" : "them"} applied?`
      : `${verb} will discard the AI turns after this point. ${opts.liveEditCount} edit${opts.liveEditCount === 1 ? "" : "s"} the agent made are tracked in the ledger.\n\nRevert those edits to the character now, or leave them applied?`;
    const c = await ctx.ui.showConfirm({
      title: `${opts.liveEditCount} character edit${opts.liveEditCount === 1 ? "" : "s"} in this thread`,
      message: tail,
      variant: "warning",
      confirmLabel: "Revert edits",
      cancelLabel: "Keep edits",
    });
    return c.confirmed ? "revert" : "keep";
  };

  function makeThreadDeps() {
    return {
      reasoningDisplay: state.settings?.reasoningDisplay ?? "combined",
      getMessageSource: (id: string) => messageReader.source(state.sessionId!, id),
      onRevertEdit: async (editId: string) => {
        // Use the edit's OWN scope, not state.characterId: an edit can be filed
        // under persona/chat/preset/wb/rx, and in a no-character session
        // state.characterId is null. Without this the inline Revert hit the
        // wrong ledger (or was a dead no-op) — the modal path already does this.
        const scope = state.edits.find((e) => e.id === editId)?.scope ?? activeScope();
        if (!scope) return;
        sendBackend({ type: "revert_edit", characterId: scope.id, editId, scope });
      },
      onRevertManyEdits: async (editIds: readonly string[]) => {
        if (editIds.length === 0) return;
        const c = await ctx.ui.showConfirm({
          title: `Revert ${editIds.length} edit${editIds.length === 1 ? "" : "s"}?`,
          message: "Reverts every live edit in this card. Cascade-affected siblings revert too. Workshop history keeps the records (use Undo revert to restore individual ones).",
          variant: "danger",
          confirmLabel: "Revert all",
        });
        if (!c.confirmed) return;
        // revert_edits_bulk addresses ONE ledger, but a card's edits can span
        // scopes; group by each edit's scope and emit one bulk call per scope.
        const byScope = new Map<string, { scope: ScopeRef; ids: string[] }>();
        for (const editId of editIds) {
          const scope = state.edits.find((e) => e.id === editId)?.scope ?? activeScope();
          if (!scope) continue;
          const key = scopeKeyString(scope);
          let g = byScope.get(key);
          if (!g) { g = { scope, ids: [] }; byScope.set(key, g); }
          g.ids.push(editId);
        }
        for (const { scope, ids } of byScope.values()) {
          sendBackend({ type: "revert_edits_bulk", characterId: scope.id, editIds: ids, scope, ...(state.sessionId ? { sessionId: state.sessionId } : {}) });
        }
      },
      onOpenDiffModal: (initialEditId?: string) => openDiffs(initialEditId),
      onEditUserMessage: async (messageId: string, newContent: string, editsAction: "keep" | "revert") => {
        if (!state.sessionId) return;
        if (isCacheInvalidating(messageId)) {
          const c = await ctx.ui.showConfirm({
            title: "Editing this message will invalidate the prompt cache",
            message: "This message sits at or before the rolling cache anchor (2 user-turns back). Editing it forces the provider to rebuild ~the entire conversation prefix on the next send. Continue?",
            variant: "danger",
            confirmLabel: "Edit anyway",
          });
          if (!c.confirmed) return;
        }
        sendBackend(withConnection({ type: "edit_user_message", sessionId: state.sessionId, messageId, newContent, editsAction }));
      },
      onRegenerateAssistant: async (assistantMessageId: string, editsAction: "keep" | "revert") => {
        if (!state.sessionId) return;
        sendBackend(withConnection({ type: "regenerate_assistant_message", sessionId: state.sessionId, assistantMessageId, editsAction }));
      },
      onEditingChange: (messageId: string | null) => {
        state.editingMessageId = messageId;
      },
      onDeleteMessage: async (messageId: string, editsAction: "keep" | "revert") => {
        if (!state.sessionId) return;
        const cacheWarn = isCacheInvalidating(messageId);
        const c = await ctx.ui.showConfirm({
          title: "Delete message",
          message: cacheWarn
            ? "Permanently remove this message. It sits at or before the rolling cache anchor, so deleting it will invalidate the prompt cache and the provider rebuilds the prefix on the next send."
            : "Permanently remove this message from the conversation? Other messages stay in place.",
          variant: "danger",
          confirmLabel: "Delete",
        });
        if (!c.confirmed) return;
        sendBackend({ type: "delete_message", sessionId: state.sessionId, messageId, editsAction });
      },
      onFreeToolResult: async (callId: string) => {
        if (!state.sessionId) return;
        const ownerId = findAssistantMessageIdForCallId(callId);
        const willInvalidate = ownerId ? isCacheInvalidating(ownerId) : false;
        if (willInvalidate) {
          const c = await ctx.ui.showConfirm({
            title: "Free this tool result",
            message: "This tool result sits at or before the rolling cache anchor, so freeing it invalidates the prompt cache and the provider rebuilds the entire prefix on the next send. Free anyway?",
            variant: "danger",
            confirmLabel: "Free and rebuild cache",
          });
          if (!c.confirmed) return;
        }
        // Below the cache anchor (or caching off): the chat-thread free button
        // already did inline two-click confirmation, so just send.
        sendBackend({ type: "free_tool_result", sessionId: state.sessionId, callId });
      },
      isToolResultInCache: (callId: string) => {
        const ownerId = findAssistantMessageIdForCallId(callId);
        return ownerId ? isCacheInvalidating(ownerId) : false;
      },
      promptEditsAction,
      liveEditsForAssistantMessage,
      liveEditsAfterUserMessage,
      onForkMessage: (messageId: string) => {
        if (!state.sessionId) return;
        sendBackend({ type: "fork_session", sourceSessionId: state.sessionId, messageId });
      },
      isPreCompaction: (messageTs: number) => state.compactedAt !== null && messageTs < state.compactedAt,
    };
  }

  charCombo.onChange((rawId) => {
    // The "(No character)" entry in the dropdown carries a sentinel id; the
    // rest of the UI/backend models the no-character state as null.
    const id = rawId === NO_CHARACTER_SENTINEL ? null : rawId;
    if (id === state.characterId) return;
    if (state.isGenerating || state.startingSession) {
      composerStatus.textContent = "Wait for the current generation to finish before switching characters.";
      composerStatus.classList.add("is-error");
      renderCharOptions();
      return;
    }
    composerStatus.classList.remove("is-error");
    dlog("charCombo change", { newCharacterId: id, prevCharacterId: state.characterId, sessionId: state.sessionId });
    if (state.sessionId !== null) {
      // Switch focus in place, keeping the thread. The backend owns the switch
      // (mutates the session, keeps the cached prompt prefix, learns the agent
      // via a context note) and pushes authoritative state back via focus_set,
      // which updates the picker / pin / per-character lists. The frontend does
      // not mutate focus state itself.
      sendBackend({ type: "set_focus", sessionId: state.sessionId, characterId: id });
    } else {
      // No active session yet: create one focused on the pick.
      state.characterId = id;
      // Queue the newest chat to auto-pin once chats_pushed lands (the fresh
      // session has no pin yet); without this the first pick leaves no pin.
      state.autoPinNeeded = !!id;
      renderCharOptions();
      startNewSession();
      if (id) {
        sendBackend({ type: "list_character_edits", characterId: id });
        sendBackend({ type: "list_chats", characterId: id, ...(state.sessionId ? { sessionId: state.sessionId } : {}) });
      }
    }
  });
  // Sends the full ui-prefs blob to the backend. Cheap enough to call on every
  // change to either field; the alternative (separate connection / session
  // endpoints) duplicates plumbing without buying anything.
  const persistUiPrefs = (): void => {
    sendBackend({
      type: "update_ui_prefs",
      connectionId: state.connectionId,
      lastSessionId: state.sessionId,
    });
  };

  const tutorial = createTutorial({
    root,
    onOpened: () => {
      tutorialSeen = true;
      updateTourChip();
      sendBackend({
        type: "update_ui_prefs",
        connectionId: state.connectionId,
        lastSessionId: state.sessionId,
        tutorialSeen: true,
      });
    },
    onCompleted: () => {
      tutorialDone = true;
      updateMeetBanner();
      sendBackend({
        type: "update_ui_prefs",
        connectionId: state.connectionId,
        lastSessionId: state.sessionId,
        tutorialDone: true,
      });
    },
    onShowCapabilities: () => openCapabilitiesModal(ctx, resolveMouseyImageUrl()),
    onFinished: () => {
      const vw = typeof window !== "undefined" ? window.innerWidth : 1200;
      const vh = typeof window !== "undefined" ? window.innerHeight : 900;
      const handle = ctx.ui.showModal({ title: "Congrats!", width: Math.floor(vw * 0.96), maxHeight: Math.floor(vh * 0.96) });
      const wrap = el("div", "la-meet");
      const img = document.createElement("img");
      img.className = "la-congrats-img";
      img.src = MOUSEY_EXPRESSIONS["done"] ?? "";
      img.alt = "";
      wrap.appendChild(img);
      // The deadpan head, rolling laps around the frame. No reason.
      const roller = document.createElement("img");
      roller.className = "la-congrats-roller";
      roller.src = MOUSEY_EXPRESSIONS["deadpan-icon"] ?? "";
      roller.alt = "";
      wrap.appendChild(roller);
      // Head diameter tracks the artwork: a sixth of its rendered height.
      const sizeRoller = (): void => {
        const r = img.getBoundingClientRect();
        if (r.height > 0) wrap.style.setProperty("--la-roller", `${Math.round(r.height / 6)}px`);
      };
      img.addEventListener("load", () => requestAnimationFrame(sizeRoller));
      requestAnimationFrame(sizeRoller);
      const row = el("div", "la-meet-actions");
      const thanks = el("button", "la-btn la-meet-yes", "Thanks...") as HTMLButtonElement;
      thanks.type = "button";
      thanks.addEventListener("click", () => handle.dismiss());
      row.appendChild(thanks);
      wrap.appendChild(row);
      handle.root.classList.add("la-modal-body");
      handle.root.appendChild(wrap);
    },
  });

  // First-run / update greeting: "Do you want to meet Mousey?" once, ever.
  let meetPromptFired = false;
  const openMeetMouseyModal = (): void => {
    const handle = ctx.ui.showModal({ title: "A small introduction", width: 420, maxHeight: 680 });
    const wrap = el("div", "la-meet");
    const stage = (expr: string, question: string, yesLabel: string, noLabel: string, onNo: () => void): void => {
      wrap.replaceChildren();
      const img = document.createElement("img");
      img.className = "la-meet-img";
      img.src = MOUSEY_EXPRESSIONS[expr] ?? "";
      img.alt = "";
      wrap.appendChild(img);
      wrap.appendChild(el("div", "la-meet-question", question));
      const row = el("div", "la-meet-actions");
      const yes = el("button", "la-btn la-meet-yes", yesLabel) as HTMLButtonElement;
      yes.type = "button";
      yes.addEventListener("click", () => {
        handle.dismiss();
        tab.activate();
        tutorial.open();
      });
      const no = el("button", "la-btn la-btn-ghost", noLabel) as HTMLButtonElement;
      no.type = "button";
      no.addEventListener("click", onNo);
      row.append(yes, no);
      wrap.appendChild(row);
    };
    stage("bashful", "Do you want to meet Mousey?", "Yes!", "No", () => {
      stage("pleading", "Are... you sure, you don't want to meet Mousey?", "Okay, let's meet", "I'm sure", () => handle.dismiss());
    });
    handle.root.classList.add("la-modal-body");
    handle.root.appendChild(wrap);
  };

  connCombo.onChange((id) => {
    state.connectionId = id;
    persistUiPrefs();
  });

  // Spins up a fresh session for the active character. Shared by the
  // New-session button and the char-selector autopin flow (selecting a
  // character implicitly "moves us to a new chat" the same way).
  function startNewSession(): void {
    if (state.isGenerating || state.startingSession) {
      composerStatus.textContent = "Wait for the current generation to finish.";
      composerStatus.classList.add("is-error");
      return;
    }
    composerStatus.classList.remove("is-error");
    clearQueue();
    state.sessionId = makeId("sess");
    state.messages = [];
    state.edits = [];
    state.currentAssistantMessage = null;
    state.streamingAssistant = null;
    state.pendingMessage = null;
    state.pendingMessageId = null;
    state.attachments = [];
    state.fileAttachments = [];
    state.attachmentSessionId = null;
    state.pendingMessageImages = null;
    state.pendingMessageFiles = null;
    renderAttachments();
    // A fresh pending session gets no status / context_usage push from the
    // backend (nothing generates yet), so reset the context-derived UI here
    // or the compaction wheel keeps showing the previous session's usage.
    state.contextPromptTokens = 0;
    state.sessionStatus = null;
    state.startingSession = true;
    render();
    sendBackend(withConnection({
      type: "start_session",
      sessionId: state.sessionId,
      characterId: state.characterId,
    }));
    clearStartTimeout();
    state.startSessionTimeout = setTimeout(() => {
      if (!state.startingSession) return;
      state.startingSession = false;
      state.startSessionTimeout = null;
      composerStatus.textContent = "Backend did not respond to start_session. Restart Lumiverse (start.ps1 -b) and hard-refresh.";
      composerStatus.classList.add("is-error");
      updateComposer();
    }, 8000);
  }

  newSessionBtn.addEventListener("click", startNewSession);

  // Pins the chat to the active session, or queues the pin if no session exists yet.
  const pinChatOrQueue = (chatId: string | null): void => {
    dlog("pinChatOrQueue", { chatId, sessionId: state.sessionId, characterId: state.characterId, startingSession: state.startingSession, pendingMessage: state.pendingMessage });
    if (state.sessionId) {
      dlog("pinChatOrQueue: pinning to existing session", { sessionId: state.sessionId, chatId });
      sendBackend({ type: "set_pinned_chat", sessionId: state.sessionId, chatId });
      return;
    }
    if (state.startingSession) {
      state.pendingPinChatId = chatId;
      return;
    }
    composerStatus.classList.remove("is-error");
    const sessionId = makeId("sess");
    state.sessionId = sessionId;
    state.messages = [];
    state.edits = [];
    state.startingSession = true;
    state.pendingPinChatId = chatId;
    dlog("pinChatOrQueue: auto-starting session for pin", { sessionId, characterId: state.characterId, chatId });
    render();
    sendBackend(withConnection({
      type: "start_session",
      sessionId,
      characterId: state.characterId,
    }));
    clearStartTimeout();
    state.startSessionTimeout = setTimeout(() => {
      if (!state.startingSession) return;
      state.startingSession = false;
      state.pendingPinChatId = null;
      state.startSessionTimeout = null;
      composerStatus.textContent = "Backend did not respond to start_session. Restart Lumiverse and hard-refresh.";
      composerStatus.classList.add("is-error");
      updateComposer();
    }, 8000);
  };

  const openChatPickerModal = (): void => {
    sendBackend({ type: "list_chats", characterId: state.characterId, ...(state.sessionId ? { sessionId: state.sessionId } : {}) });
    const handle: SpindleModalHandle = ctx.ui.showModal({ title: "Pin a chat", width: 520, maxHeight: 560 });
    const note = el("p", "la-modal-note", "Pin a chat to avoid the agent having to search your chats to find the right one.");
    const list = el("div", "la-sessions-modal-list");
    const render = (): void => {
      list.innerHTML = "";
      const unpin = el("button", `la-session-item ${state.pinnedChatId === null ? "is-active" : ""}`);
      unpin.append(
        Object.assign(el("div"), { textContent: "(No chat pinned)" }),
        el("div", "la-session-item-meta", "Agent has no message-history access."),
      );
      unpin.addEventListener("click", () => {
        pinChatOrQueue(null);
        handle.dismiss();
      });
      list.appendChild(unpin);
      if (state.chatsForCharacter.length === 0) {
        list.appendChild(el("div", "la-diff-pane-empty", state.characterId ? "No chats yet for this character." : "No chats available."));
        return;
      }
      for (const c of state.chatsForCharacter) {
        const row = el("button", `la-session-item ${c.isPinned ? "is-active" : ""}`);
        const main = el("div", "la-session-item-main");
        main.append(Object.assign(el("div"), { textContent: c.name + (c.isActive ? "  (currently open)" : "") }));
        const memberNames = c.memberCharacterIds
          .map((id) => state.characters.find((character) => character.id === id)?.name ?? id)
          .join(", ");
        const kind = c.isGroup ? `Group: ${memberNames} · ` : "";
        main.append(el("div", "la-session-item-meta", `${kind}updated ${new Date(c.updatedAt).toLocaleString()}`));
        row.appendChild(main);
        if (c.isPinned) {
          // The chat this session is pinned to. Marker mirrors the Sessions
          // modal's "currently loaded" tick — both flag the manually-chosen
          // state. Colour stays the row's; tick adds redundant clarity.
          const tick = el("span", "la-session-item-tick");
          tick.title = "Currently pinned";
          tick.setAttribute("aria-label", "Currently pinned");
          tick.innerHTML = ICON_TICK;
          row.appendChild(tick);
        }
        row.addEventListener("click", () => {
          pinChatOrQueue(c.id);
          handle.dismiss();
        });
        list.appendChild(row);
      }
    };
    handle.root.classList.add("la-modal-body");
    handle.root.append(note, list);
    render();
    // Re-render when chats_pushed arrives (e.g. after a pin click).
    const detach = pushChatsListeners.push(render);
    handle.onDismiss(() => detach());
  };

  const pushChatsListeners: { handlers: Array<() => void>; push(h: () => void): () => void } = {
    handlers: [],
    push(h) { this.handlers.push(h); return () => { this.handlers = this.handlers.filter((x) => x !== h); }; },
  };

  // Same shape as pushChatsListeners — re-renders the open sessions modal when
  // a fresh sessions_pushed lands, so e.g. deletes drop their row immediately.
  const pushSessionsListeners: { handlers: Array<() => void>; push(h: () => void): () => void } = {
    handlers: [],
    push(h) { this.handlers.push(h); return () => { this.handlers = this.handlers.filter((x) => x !== h); }; },
  };

  chatPinBtn.addEventListener("click", () => openChatPickerModal());

  const openSessionsModal = (): void => {
    const handle: SpindleModalHandle = ctx.ui.showModal({ title: "Sessions", width: 520 });
    const picker = mountRecordPicker<(typeof state.sessions)[number] & { id: string }>(handle.root, {
      label: "Search conversations",
      reload: () => sendBackend({ type: "list_sessions" }),
      search: session => `${session.title ?? ""} ${session.characterName} ${session.sessionId}`,
      render: s => {
        const isCurrent = s.sessionId === state.sessionId;
        const row = el("div", `la-session-item ${isCurrent ? "is-active" : ""}`);
        const main = el("button", "la-session-item-main");
        main.append(el("div", "la-session-title", s.title || s.characterName || "Conversation"));
        main.append(el("div", "la-session-item-meta", `${s.messageCount} messages · ${s.editCount} changes · ${new Date(s.lastActivityAt).toLocaleDateString()}`));
        const exportBtn = el("button", "la-session-item-delete") as HTMLButtonElement;
        exportBtn.type = "button";
        exportBtn.title = "Export session as Markdown";
        exportBtn.setAttribute("aria-label", "Export session as Markdown");
        exportBtn.innerHTML = ICON_DOWNLOAD;
        exportBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          sendBackend({ type: "export_session_markdown", sessionId: s.sessionId });
        });
        const delBtn = el("button", "la-session-item-delete") as HTMLButtonElement;
        delBtn.type = "button";
        delBtn.title = "Delete session";
        delBtn.setAttribute("aria-label", "Delete session");
        delBtn.innerHTML = ICON_TRASH;
        delBtn.addEventListener("click", async (ev) => {
          ev.stopPropagation();
          const r = await ctx.ui.showConfirm({ title: "Delete session", message: "Permanently delete this session? Edits already committed to the card will NOT be reverted; use 'Revert session' first if you want those undone.", variant: "danger", confirmLabel: "Delete" });
          if (r.confirmed) {
            delBtn.disabled = true;
            sendBackend({ type: "delete_session", sessionId: s.sessionId });
          }
        });
        row.append(main);
        if (isCurrent) {
          // Marker only, no colouring beyond what is-active already provides.
          const tick = el("span", "la-session-item-tick");
          tick.title = "Active session";
          tick.setAttribute("aria-label", "Active session");
          tick.innerHTML = ICON_TICK;
          row.appendChild(tick);
        }
        row.append(exportBtn, delBtn);
        main.addEventListener("click", () => {
          sendBackend({ type: "load_session", sessionId: s.sessionId });
          handle.dismiss();
        });
        return row;
      },
    });
    const render = () => picker.setItems(state.sessions.map(session => ({ ...session, id: session.sessionId })));

    render();
    // Refresh the list whenever sessions_pushed comes in (e.g. after a delete).
    // Also re-request immediately in case state.sessions is stale.
    const detach = pushSessionsListeners.push(render);
    picker.refresh();
    handle.onDismiss(() => { detach(); picker.destroy(); });
    picker.focus();
  };

  editsBadge.addEventListener("click", () => openDiffs());

  switchSessionBtn.addEventListener("click", () => openSessionsModal());
  settingsBtn.addEventListener("click", () => openAgentSettingsModal());

  menuBtn.addEventListener("click", async () => {
    const rect = menuBtn.getBoundingClientRect();
    const res = await ctx.ui.showContextMenu({
      position: { x: rect.left, y: rect.bottom + 4 },
      items: [
        { key: "icon", label: "Visuals & display name..." },
        { key: "tutorial", label: "Meet Mousey" },
        { key: "capabilities", label: "Show capabilities" },
        { key: "revert_active", label: "Revert all edits in this session", disabled: !state.sessionId, danger: true },
        { key: "delete_active", label: "Delete current session", disabled: !state.sessionId, danger: true },
      ],
    });
    if (res.selectedKey === "icon") openIconSettingsModal();
    else if (res.selectedKey === "tutorial") tutorial.open();
    else if (res.selectedKey === "capabilities") openCapabilitiesModal(ctx, resolveMouseyImageUrl());
    else if (res.selectedKey === "revert_active" && state.sessionId) {
      const liveCount = state.edits.filter((e) => !e.reverted).length;
      if (liveCount === 0) {
        composerStatus.textContent = "No live edits in this session to revert.";
        return;
      }
      const c = await ctx.ui.showConfirm({
        title: "Revert all session edits",
        message: `Revert every live edit made during this session (${liveCount} edit${liveCount === 1 ? "" : "s"})? This restores the character to what it was before the conversation started. Cascade-aware. Cannot be undone in one click.`,
        variant: "danger",
        confirmLabel: "Revert all",
      });
      if (c.confirmed) sendBackend({ type: "revert_session", sessionId: state.sessionId });
    }
    else if (res.selectedKey === "delete_active" && state.sessionId) {
      const c = await ctx.ui.showConfirm({
        title: "Delete session",
        message: "Delete this conversation? Edits already applied to the character are NOT reverted; use the Changes panel to revert individual edits first if needed.",
        variant: "danger",
        confirmLabel: "Delete",
      });
      if (c.confirmed) sendBackend({ type: "delete_session", sessionId: state.sessionId });
    }
  });

  const MAX_ICON_BYTES = 2 * 1024 * 1024; // 2 MB

  const readImageAsDataUrl = (bytes: Uint8Array, mimeType: string): string => {
    let binary = "";
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
    return `data:${mimeType};base64,${btoa(binary)}`;
  };

  const openAgentSettingsModal = (): void => {
    sendBackend({ type: "get_settings" });
    // Width = 90vw clamped to [560, 1360] at open time. Host clamps to
    // viewport anyway, this just spends the slack on narrow screens
    // (laptops, side-by-side windows) instead of always hitting the cap.
    const viewportW = typeof window !== "undefined" ? window.innerWidth : 1360;
    const modalWidth = Math.max(280, Math.min(viewportW - 24, 1080));
    const handle = ctx.ui.showModal({ title: "Agent settings", width: modalWidth, maxHeight: 1080 });
    const wrap = el("div", "la-agent-settings");
    wrap.appendChild(el("p", "la-modal-note", "Saves automatically. Applies to your next message."));

    // --- Persona ---
    wrap.appendChild(el("label", "la-settings-label", "Persona"));
    wrap.appendChild(el("div", "la-settings-hint", "The agent’s identity and voice."));
    const personaArea = document.createElement("textarea");
    personaArea.className = "la-settings-textarea";
    personaArea.rows = 8;
    wrap.appendChild(personaArea);
    const personaResetRow = el("div", "la-settings-reset-row");
    const personaResetBtn = el("button", "la-btn la-btn-mini la-btn-ghost", "Reset to default") as HTMLButtonElement;
    personaResetRow.appendChild(personaResetBtn);
    wrap.appendChild(personaResetRow);

    // --- System prompt body ---
    wrap.appendChild(el("label", "la-settings-label", "System prompt body"));
    wrap.appendChild(el("div", "la-settings-hint", "Core instructions. Character and tool context is added automatically."));
    const promptArea = document.createElement("textarea");
    promptArea.className = "la-settings-textarea la-settings-textarea-tall";
    promptArea.rows = 12;
    wrap.appendChild(promptArea);
    const promptResetRow = el("div", "la-settings-reset-row");
    const promptResetBtn = el("button", "la-btn la-btn-mini la-btn-ghost", "Reset to default") as HTMLButtonElement;
    promptResetRow.appendChild(promptResetBtn);
    wrap.appendChild(promptResetRow);

    // --- Samplers ---
    wrap.appendChild(el("label", "la-settings-label", "Samplers"));
    wrap.appendChild(el("div", "la-settings-hint", "Leave a value empty to use the connection preset."));
    const samplersList = el("div", "la-samplers-list");
    wrap.appendChild(samplersList);
    const samplersResetRow = el("div", "la-settings-reset-row");
    const samplersResetBtn = el("button", "la-btn la-btn-mini la-btn-ghost", "Reset all") as HTMLButtonElement;
    samplersResetRow.appendChild(samplersResetBtn);
    wrap.appendChild(samplersResetRow);

    // --- Jailbreak ---
    const jbHead = el("div", "la-settings-section-head");
    jbHead.append(el("label", "la-settings-label", "Jailbreak / prefill"));
    wrap.appendChild(jbHead);
    wrap.appendChild(el("div", "la-settings-hint", "Optional text injected per message. Leave empty to disable."));
    const jbArea = document.createElement("textarea");
    jbArea.className = "la-settings-textarea";
    jbArea.rows = 4;
    wrap.appendChild(jbArea);
    const jbPlacementRow = el("div", "la-settings-row");
    jbPlacementRow.append(el("label", "la-settings-row-label", "Placement"));
    const jbPlacement = document.createElement("select");
    jbPlacement.className = "la-select";
    for (const [val, lbl] of [
      ["system_suffix", "End of system prompt"],
      ["user_suffix", "End of message list as user"],
      ["assistant_prefill", "End of message list as agent (prefill)"],
    ] as const) {
      const opt = document.createElement("option");
      opt.value = val;
      opt.textContent = lbl;
      jbPlacement.appendChild(opt);
    }
    jbPlacementRow.appendChild(jbPlacement);
    wrap.appendChild(jbPlacementRow);

    wrap.appendChild(el("hr", "la-settings-divider"));

    // --- Agent notes shortcut ---
    wrap.appendChild(el("label", "la-settings-label", "Agent notes"));
    wrap.appendChild(el("div", "la-settings-hint", "Long-term memory file the agent reads at the start of every session. Anything you put there is preloaded into context."));
    const notesRow = el("div", "la-settings-row");
    const notesBtn = el("button", "la-btn la-btn-mini", "Open agent notes") as HTMLButtonElement;
    notesBtn.addEventListener("click", () => {
      handle.dismiss();
      openWorkshopOnFile("agent/agent.md");
    });
    notesRow.appendChild(notesBtn);
    wrap.appendChild(notesRow);

    wrap.appendChild(el("hr", "la-settings-divider"));

    // --- Storage caps ---
    wrap.appendChild(el("label", "la-settings-label", "Storage limits"));
    wrap.appendChild(el("div", "la-settings-hint", "Per-user storage cap for the workspace."));
    const wsCapRow = el("div", "la-settings-row");
    wsCapRow.append(el("label", "la-settings-row-label", "Workspace cap (MB)"));
    const wsCapInput = document.createElement("input");
    wsCapInput.type = "number";
    wsCapInput.className = "la-slider-input";
    wsCapInput.min = "1";
    wsCapInput.step = "1";
    wsCapRow.appendChild(wsCapInput);
    wrap.appendChild(wsCapRow);

    wrap.appendChild(el("label", "la-settings-label", "Tool output cap"));
    wrap.appendChild(el("div", "la-settings-hint", "Set to dump any single tool result over that many tokens to a tmp file the agent can grep/read to avoid blowing up context."));
    const toolCapRow = el("div", "la-settings-row");
    toolCapRow.append(el("label", "la-settings-row-label", "Tool output cap (tk)"));
    const toolCapInput = document.createElement("input");
    toolCapInput.type = "number";
    toolCapInput.className = "la-slider-input";
    toolCapInput.min = "1";
    toolCapInput.step = "1";
    toolCapRow.appendChild(toolCapInput);
    wrap.appendChild(toolCapRow);

    const tpmRow = el("div", "la-settings-row");
    tpmRow.append(el("label", "la-settings-row-label", "TPM limit (tk/min)"));
    const tpmInput = document.createElement("input");
    tpmInput.type = "number";
    tpmInput.className = "la-slider-input";
    tpmInput.min = "1";
    tpmInput.step = "1";
    tpmInput.placeholder = "off";
    tpmRow.appendChild(tpmInput);
    wrap.appendChild(tpmRow);
    wrap.appendChild(el("div", "la-settings-hint", "Pauses requests when prompt+completion tokens in the last 60s would exceed this. Set to your provider's tokens-per-minute quota (e.g. 250000 for Gemini free tier). Empty = no throttle."));

    const rpmRow = el("div", "la-settings-row");
    rpmRow.append(el("label", "la-settings-row-label", "RPM limit (req/min)"));
    const rpmInput = document.createElement("input");
    rpmInput.type = "number";
    rpmInput.className = "la-slider-input";
    rpmInput.min = "1";
    rpmInput.step = "1";
    rpmInput.placeholder = "off";
    rpmRow.appendChild(rpmInput);
    wrap.appendChild(rpmRow);
    wrap.appendChild(el("div", "la-settings-hint", "Caps agent LLM requests per rolling 60s, for providers whose quota is request count rather than tokens. Empty = no throttle."));

    wrap.appendChild(el("hr", "la-settings-divider"));

    wrap.appendChild(el("label", "la-settings-label", "Change approval"));
    wrap.appendChild(el("div", "la-settings-hint", "Pause before each card, chat, lorebook, regex, external-provider, or workspace write so you can approve or reject it."));
    const changeApprovalRow = el("div", "la-settings-row");
    changeApprovalRow.append(el("label", "la-settings-row-label", "Ask before changes"));
    const changeApprovalInput = document.createElement("input");
    changeApprovalInput.type = "checkbox";
    changeApprovalInput.className = "la-checkbox";
    changeApprovalRow.appendChild(changeApprovalInput);
    wrap.appendChild(changeApprovalRow);

    wrap.appendChild(el("hr", "la-settings-divider"));

    wrap.appendChild(el("label", "la-settings-label", "Prompt caching"));
    wrap.appendChild(el("div", "la-settings-hint", "Anthropic-only. OpenAI, Gemini, DeepSeek, and other providers cache the prompt prefix automatically upstream regardless of this setting."));
    const cacheModeRow = el("div", "la-settings-row");
    cacheModeRow.append(el("label", "la-settings-row-label", "Cache mode"));
    const cacheModeSelect = document.createElement("select");
    cacheModeSelect.className = "la-select";
    for (const [val, label] of [["full", "Full"], ["system_only", "System only"], ["off", "Off"]] as const) {
      const o = document.createElement("option");
      o.value = val;
      o.textContent = label;
      cacheModeSelect.appendChild(o);
    }
    cacheModeRow.appendChild(cacheModeSelect);
    wrap.appendChild(cacheModeRow);

    const reasoningRow = el("div", "la-settings-row");
    wrap.appendChild(el("label", "la-settings-label", "Generation"));
    reasoningRow.append(el("label", "la-settings-row-label", "Reasoning effort"));
    const reasoningSelect = document.createElement("select");
    reasoningSelect.className = "la-select";
    for (const [val, label] of [["inherit", "Inherit connection"], ["off", "Off"], ["minimal", "Minimal"], ["low", "Low"], ["medium", "Medium"], ["high", "High"], ["max", "Max"]] as const) {
      const o = document.createElement("option");
      o.value = val;
      o.textContent = label;
      reasoningSelect.appendChild(o);
    }
    reasoningRow.appendChild(reasoningSelect);
    wrap.appendChild(reasoningRow);
    wrap.appendChild(el("div", "la-settings-hint", "Thinking budget for agent turns only. Inherit keeps the connection's own reasoning settings; Off disables thinking on models that allow it."));

    const thinkingStepsRow = el("div", "la-settings-row");
    thinkingStepsRow.append(el("label", "la-settings-row-label", "Show thinking per step"));
    const thinkingStepsInput = document.createElement("input");
    thinkingStepsInput.type = "checkbox";
    thinkingStepsInput.className = "la-checkbox";
    thinkingStepsRow.appendChild(thinkingStepsInput);
    wrap.appendChild(thinkingStepsRow);
    wrap.appendChild(el("div", "la-settings-hint", "Shows each thinking block where it happened in the reply. Off groups all thinking into one Reasoning panel."));

    const retriesRow = el("div", "la-settings-row");
    retriesRow.append(el("label", "la-settings-row-label", "Automatic retries"));
    const retriesInput = document.createElement("input");
    retriesInput.type = "number";
    retriesInput.className = "la-slider-input";
    retriesInput.min = "0";
    retriesInput.max = String(MAX_AUTO_RETRIES);
    retriesInput.step = "1";
    retriesInput.placeholder = String(DEFAULT_AUTO_RETRIES);
    retriesRow.append(retriesInput);
    wrap.append(retriesRow, el("div", "la-settings-hint", "Retry failed model requests from saved progress. Completed edits are kept. Default: 3. Set 0 to disable."));

    const spendCapRow = el("div", "la-settings-row");
    spendCapRow.append(el("label", "la-settings-row-label", "Spend cap per message (tk)"));
    const spendCapInput = document.createElement("input");
    spendCapInput.type = "number";
    spendCapInput.className = "la-slider-input";
    spendCapInput.min = "1";
    spendCapInput.step = "1";
    spendCapInput.placeholder = "off";
    spendCapRow.appendChild(spendCapInput);
    wrap.append(spendCapRow, el("div", "la-settings-hint", "Pause the agent once one message's run has used this many prompt+completion tokens. Send another message to continue. Empty = unlimited."));

    wrap.appendChild(el("hr", "la-settings-divider"));
    wrap.appendChild(el("label", "la-settings-label", "Questions (ask_user_question)"));
    wrap.appendChild(el("div", "la-settings-hint", "Shape of the question modal the agent can open. Larger caps go into the tool schema the model sees."));
    const mkNum = (label: string, min: number, max: number, hint: string): HTMLInputElement => {
      const row = el("div", "la-settings-row");
      row.append(el("label", "la-settings-row-label", label));
      const input = document.createElement("input");
      input.type = "number"; input.className = "la-slider-input"; input.min = String(min); input.max = String(max); input.step = "1";
      row.appendChild(input);
      wrap.append(row, el("div", "la-settings-hint", hint));
      return input;
    };
    const askQInput = mkNum("Max questions per call", 1, 20, "Default 4, up to 20.");
    const askOptInput = mkNum("Max options per question", 2, 12, "Default 4, up to 12. An Other free-text option is always added.");
    const askHeaderInput = mkNum("Header label max chars", 4, 40, "Default 12, up to 40.");
    const askTimeoutInput = mkNum("Answer timeout (minutes)", 0, 1440, "Default 10. 0 waits until you answer or close the tab. Typing in the modal keeps the timer alive.");

    wrap.appendChild(el("hr", "la-settings-divider"));
    wrap.appendChild(el("label", "la-settings-label", "Tool hooks"));
    wrap.appendChild(el("div", "la-settings-hint", "JSON array of rules matched against each tool call. Fields: tool (glob), action, path (globs), when (before|after), effect (deny|approve|run), custom_tool (for run), message. Example: [{\"tool\":\"workspace\",\"action\":\"delete\",\"when\":\"before\",\"effect\":\"deny\"}]"));
    const hooksArea = document.createElement("textarea");
    hooksArea.className = "la-textarea la-settings-textarea la-hooks-textarea";
    hooksArea.rows = 5;
    hooksArea.placeholder = "[]";
    hooksArea.spellcheck = false;
    wrap.appendChild(hooksArea);
    const hooksError = el("div", "la-settings-hint la-settings-hint-error");
    hooksError.style.display = "none";
    wrap.appendChild(hooksError);

    const parallelToolsRow = el("div", "la-settings-row");
    parallelToolsRow.append(el("label", "la-settings-row-label", "Parallel tool calls"));
    const parallelToolsInput = document.createElement("input");
    parallelToolsInput.type = "checkbox";
    parallelToolsInput.className = "la-checkbox";
    parallelToolsRow.appendChild(parallelToolsInput);
    wrap.appendChild(parallelToolsRow);
    wrap.appendChild(el("div", "la-settings-hint", "Leave ON for Anthropic, OpenAI, Google, most OpenRouter routes. Turn OFF for providers that error on parallel tool emission."));

    const autoCompactionRow = el("div", "la-settings-row");
    autoCompactionRow.append(el("label", "la-settings-row-label", "Automatic compaction"));
    const autoCompactionInput = document.createElement("input");
    autoCompactionInput.type = "checkbox";
    autoCompactionInput.className = "la-checkbox";
    autoCompactionRow.appendChild(autoCompactionInput);
    wrap.appendChild(autoCompactionRow);
    wrap.appendChild(el("div", "la-settings-hint", "Compact conversation history at 84% of the configured context size. Turn off to compact only when you click the context ring."));

    const debugLogRow = el("div", "la-settings-row");
    debugLogRow.append(el("label", "la-settings-row-label", "Debug logging"));
    const debugLogInput = document.createElement("input");
    debugLogInput.type = "checkbox";
    debugLogInput.className = "la-checkbox";
    debugLogRow.appendChild(debugLogInput);
    wrap.appendChild(debugLogRow);
    wrap.appendChild(el("div", "la-settings-hint", "OFF by default. When ON, verbose backend diagnostics (send_message, loop turns, llm stream, phone-line) are written to the host log. Warnings and errors always log."));

    wrap.appendChild(el("hr", "la-settings-divider"));

    wrap.appendChild(el("label", "la-settings-label", "Extension pairings"));
    wrap.appendChild(el("div", "la-settings-hint", "Other extensions that can communicate with LumiAgent."));
    const pairingsPanel = el("div", "la-pairings-panel");
    pairingsPanel.appendChild(el("div", "la-pairings-empty", "Loading..."));
    wrap.appendChild(pairingsPanel);
    const renderPairings = (pairings: readonly PairingWire[]): void => {
      while (pairingsPanel.firstChild) pairingsPanel.removeChild(pairingsPanel.firstChild);
      if (pairings.length === 0) {
        pairingsPanel.appendChild(el("div", "la-pairings-empty", "No pairings yet."));
        return;
      }
      for (const p of pairings) {
        const row = el("div", "la-pairing-row");
        const nameCol = el("div", "la-pairing-name-col");
        nameCol.appendChild(el("div", "la-pairing-name", p.displayName));
        nameCol.appendChild(el("div", "la-pairing-id", p.identifier));
        row.appendChild(nameCol);
        const toggleLabel = el("label", "la-pairing-toggle");
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.className = "la-checkbox";
        cb.checked = p.allowed;
        // Pairing state is read into the External Providers section of the
        // system message, so toggling it busts the prompt cache. Confirm.
        cb.addEventListener("click", async (ev) => {
          ev.preventDefault();
          const nextAllowed = !p.allowed;
          const c = await ctx.ui.showConfirm({
            title: nextAllowed ? "Allow this pairing?" : "Block this pairing?",
            message: `Pairing state is part of the system prompt's External Providers section. Toggling it invalidates the prompt cache on your next message in every active chat. ${nextAllowed ? "Allow" : "Block"} "${p.displayName}"?`,
            variant: "danger",
            confirmLabel: nextAllowed ? "Allow" : "Block",
          });
          if (!c.confirmed) return;
          cb.checked = nextAllowed;
          sendBackend({ type: "set_phoneline_pairing", identifier: p.identifier, allowed: nextAllowed });
        });
        toggleLabel.appendChild(cb);
        toggleLabel.appendChild(el("span", "la-pairing-toggle-label", "Allowed"));
        row.appendChild(toggleLabel);
        const revokeBtn = el("button", "la-btn la-btn-mini la-btn-ghost", "Forget") as HTMLButtonElement;
        revokeBtn.addEventListener("click", async () => {
          const c = await ctx.ui.showConfirm({
            title: "Forget this pairing?",
            message: `Removing "${p.displayName}" wipes its stored consent and invalidates the system prompt cache on the next message. You will be re-prompted for consent if the extension dials again.`,
            variant: "danger",
            confirmLabel: "Forget",
          });
          if (!c.confirmed) return;
          sendBackend({ type: "revoke_phoneline_pairing", identifier: p.identifier });
        });
        row.appendChild(revokeBtn);
        pairingsPanel.appendChild(row);
      }
    };
    const unregisterPairings = pairingsListeners.push((p) => renderPairings(p));
    handle.onDismiss(unregisterPairings);
    sendBackend({ type: "get_phoneline_pairings" });

    const status = el("div", "la-composer-status");
    status.setAttribute("role", "status");
    wrap.appendChild(status);
    let pendingSave = false;
    let formDirty = false;
    let formRevision = 0;
    wrap.addEventListener("input", () => { formDirty = true; formRevision++; status.textContent = "Unsaved changes"; });

    // Forward-declared so the sampler slider closures can call it. Real impl
    // installs below once all inputs are in scope.
    let commit: () => void = () => {};

    let samplerBag: Record<string, number | null> = {
      temperature: null, maxTokens: null, contextSize: null,
      topP: null, minP: null, topK: null,
      frequencyPenalty: null, presencePenalty: null, repetitionPenalty: null,
    };

    const populate = (): void => {
      if (pendingSave || formDirty) return;
      const s = state.settings;
      if (!s) {
        personaArea.value = "";
        personaArea.placeholder = "Loading...";
        promptArea.value = "";
        return;
      }
      // handleUpdateSettings re-sends settings after every commit (blur / drag
      // release). That async echo must not overwrite a text field the user is
      // currently editing, or it silently discards characters typed during the
      // round-trip. Skip the rewrite while one of the form's text fields is focused.
      const active = document.activeElement;
      if (active === personaArea || active === promptArea || active === jbArea
        || active === wsCapInput || active === toolCapInput || active === tpmInput || active === rpmInput || active === retriesInput) return;
      personaArea.value = s.persona;
      personaArea.placeholder = "(empty: agent has no persona)";
      // Show the default body when override is null so the user can see what's
      // active. We track an "isDefault" flag implicitly via the textarea value;
      // saving sets override to null only when it exactly matches the default.
      promptArea.value = s.systemPromptOverride ?? (s.defaultSystemPromptBody ?? "");
      if (s.samplers) samplerBag = { ...s.samplers };
      jbArea.value = s.jailbreak ?? "";
      jbPlacement.value = s.jailbreakPlacement ?? "system_suffix";
      const wsDefault = s.workspaceCapDefaultBytes ?? (5 * 1024 * 1024 * 1024);
      wsCapInput.placeholder = `${Math.round(wsDefault / 1024 / 1024)}`;
      wsCapInput.value = s.workspaceCapBytes ? String(Math.round(s.workspaceCapBytes / 1024 / 1024)) : "";
      const toolDefault = s.toolOutputCapDefaultTokens ?? 8000;
      toolCapInput.placeholder = `${toolDefault}`;
      toolCapInput.value = s.toolOutputCapTokens ? String(s.toolOutputCapTokens) : "";
      cacheModeSelect.value = s.cacheMode ?? "full";
      reasoningSelect.value = s.reasoningEffort ?? "inherit";
      thinkingStepsInput.checked = s.reasoningDisplay === "steps";
      parallelToolsInput.checked = s.parallelToolCalls ?? true;
      autoCompactionInput.checked = s.autoCompaction ?? true;
      debugLogInput.checked = s.debugLogging ?? false;
      changeApprovalInput.checked = s.requireChangeApproval ?? false;
      tpmInput.value = s.tpmLimit ? String(s.tpmLimit) : "";
      rpmInput.value = s.rpmLimit ? String(s.rpmLimit) : "";
      retriesInput.value = String(s.autoRetries ?? DEFAULT_AUTO_RETRIES);
      spendCapInput.value = s.spendCapTokens ? String(s.spendCapTokens) : "";
      askQInput.value = String(s.askMaxQuestions ?? 4);
      askOptInput.value = String(s.askMaxOptions ?? 4);
      askHeaderInput.value = String(s.askHeaderMaxChars ?? 12);
      askTimeoutInput.value = String(s.askTimeoutMinutes ?? 10);
      if (document.activeElement !== hooksArea) hooksArea.value = s.hooks && s.hooks.length > 0 ? JSON.stringify(s.hooks, null, 2) : "";
      renderSamplers();
    };

    const resetAllSamplers = (): void => {
      for (const k of Object.keys(samplerBag)) samplerBag[k] = null;
      renderSamplers();
    };

    // Mirror of state/samplers.ts SAMPLER_DEFS. Keep in sync.
    const SAMPLER_DEFS: ReadonlyArray<{ key: string; label: string; type: "int" | "float"; min: number; max: number; step: number; defaultHint: number }> = [
      { key: "temperature",       label: "Temperature",  type: "float", min: 0, max: 2,       step: 0.01, defaultHint: 1.0 },
      { key: "maxTokens",         label: "Max Response", type: "int",   min: 1, max: 128000,  step: 1,    defaultHint: 65536 },
      { key: "contextSize",       label: "Context Size", type: "int",   min: 1, max: 2000000, step: 1,    defaultHint: 400000 },
      { key: "topP",              label: "Top P",        type: "float", min: 0, max: 1,       step: 0.01, defaultHint: 0.95 },
      { key: "minP",              label: "Min P",        type: "float", min: 0, max: 1,       step: 0.01, defaultHint: 0 },
      { key: "topK",              label: "Top K",        type: "int",   min: 0, max: 500,     step: 1,    defaultHint: 0 },
      { key: "frequencyPenalty",  label: "Freq Penalty", type: "float", min: 0, max: 2,       step: 0.01, defaultHint: 0 },
      { key: "presencePenalty",   label: "Pres Penalty", type: "float", min: 0, max: 2,       step: 0.01, defaultHint: 0 },
      { key: "repetitionPenalty", label: "Rep Penalty",  type: "float", min: 0, max: 2,       step: 0.01, defaultHint: 0 },
    ];

    const buildSamplerSlider = (def: typeof SAMPLER_DEFS[number]): HTMLElement => {
      const row = el("div", "la-slider-row");
      const header = el("div", "la-slider-header");
      const label = el("span", "la-slider-label", def.label);
      const numInput = document.createElement("input");
      numInput.type = "number";
      numInput.className = "la-slider-input";
      numInput.min = String(def.min);
      numInput.max = String(def.max);
      numInput.step = String(def.step);
      numInput.placeholder = String(def.defaultHint);
      header.append(label, numInput);
      numInput.setAttribute("aria-label", def.label);
      const track = document.createElement("input");
      track.type = "range"; track.className = "la-slider-native";
      track.min = String(def.min); track.max = String(def.max); track.step = String(def.step);
      track.setAttribute("aria-label", def.label);
      const reset = el("button", "la-slider-reset", "Reset");
      reset.setAttribute("aria-label", `Reset ${def.label}`);
      header.append(reset); row.append(header, track);

      const decimals = (String(def.step).split(".")[1] || "").length;
      const snap = (raw: number): number => {
        const clamped = Math.min(def.max, Math.max(def.min, raw));
        const stepped = Math.round((clamped - def.min) / def.step) * def.step + def.min;
        return def.type === "int" ? Math.round(stepped) : parseFloat(stepped.toFixed(decimals));
      };
      const applyVisual = (displayValue: number, isSet: boolean): void => {
        track.value = String(displayValue);
        track.setAttribute("aria-valuetext", isSet ? String(displayValue) : `Connection preset (${displayValue})`);
        label.classList.toggle("la-slider-label-set", isSet);
        numInput.classList.toggle("la-slider-input-set", isSet);
      };
      const sync = (): void => {
        const v = samplerBag[def.key] ?? null;
        const isSet = v !== null;
        const display = isSet ? v! : def.defaultHint;
        if (document.activeElement !== numInput) numInput.value = isSet ? String(v) : "";
        applyVisual(display, isSet);
      };

      track.addEventListener("input", () => { numInput.value = track.value; });
      track.addEventListener("change", () => { samplerBag[def.key] = snap(Number(track.value)); sync(); commit(); });
      reset.addEventListener("click", () => { samplerBag[def.key] = null; sync(); commit(); });
      const commitFromInput = (raw: string): void => {
        if (raw === "") { samplerBag[def.key] = null; sync(); commit(); return; }
        const num = def.type === "int" ? parseInt(raw, 10) : parseFloat(raw);
        if (Number.isFinite(num)) { samplerBag[def.key] = snap(num); sync(); commit(); }
      };
      numInput.addEventListener("change", () => commitFromInput(numInput.value));
      numInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter") numInput.blur();
        else if (e.key === "Escape") { numInput.blur(); sync(); }
      });
      sync();
      return row;
    };

    const renderSamplers = (): void => {
      samplersList.innerHTML = "";
      for (const def of SAMPLER_DEFS) samplersList.appendChild(buildSamplerSlider(def));
    };

    const parseCapMb = (raw: string): number | null => {
      const n = parseInt(raw.trim(), 10);
      return Number.isFinite(n) && n > 0 ? n * 1024 * 1024 : null;
    };
    const parsePosInt = (raw: string): number | null => {
      const n = parseInt(raw.trim(), 10);
      return Number.isFinite(n) && n > 0 ? n : null;
    };

    let lastCommitted = "";
    commit = (): void => {
      if (!state.settings) return;
      const persona = personaArea.value.trim();
      const promptValue = promptArea.value.trim();
      const defaultBody = state.settings?.defaultSystemPromptBody?.trim() ?? "";
      // Body matching default verbatim becomes "no override" so future tweaks
      // to the default flow through automatically.
      const systemPromptOverride = promptValue.length === 0 || promptValue === defaultBody ? null : promptValue;
      const placement = (jbPlacement.value as "system_suffix" | "user_suffix" | "assistant_prefill");
      const newCacheMode = (cacheModeSelect.value as "off" | "system_only" | "full");
      let hooks: import("../agent/hooks").HookRule[];
      try {
        hooks = parseHooksText(hooksArea.value);
        hooksError.style.display = "none";
      } catch (err) {
        hooksError.textContent = (err as Error).message;
        hooksError.style.display = "";
        status.textContent = "Fix the hooks JSON to save.";
        status.classList.add("is-error");
        return;
      }
      const clampInt = (input: HTMLInputElement, fallback: number): number => {
        const n = parseInt(input.value.trim(), 10);
        if (!Number.isFinite(n)) return fallback;
        return Math.min(Number(input.max), Math.max(Number(input.min), n));
      };
      const payload = {
        type: "update_settings" as const,
        persona,
        systemPromptOverride,
        samplers: samplerBag,
        jailbreak: jbArea.value,
        jailbreakPlacement: placement,
        workspaceCapBytes: parseCapMb(wsCapInput.value),
        toolOutputCapTokens: parsePosInt(toolCapInput.value),
        cacheMode: newCacheMode,
        parallelToolCalls: parallelToolsInput.checked,
        autoCompaction: autoCompactionInput.checked,
        reasoningEffort: reasoningSelect.value as "inherit" | "off" | "minimal" | "low" | "medium" | "high" | "max",
        reasoningDisplay: thinkingStepsInput.checked ? "steps" as const : "combined" as const,
        tpmLimit: parsePosInt(tpmInput.value),
        rpmLimit: parsePosInt(rpmInput.value),
        autoRetries: coerceAutoRetries(retriesInput.value.trim() ? Number(retriesInput.value) : undefined),
        debugLogging: debugLogInput.checked,
        requireChangeApproval: changeApprovalInput.checked,
        spendCapTokens: parsePosInt(spendCapInput.value),
        askMaxQuestions: clampInt(askQInput, 4),
        askMaxOptions: clampInt(askOptInput, 4),
        askHeaderMaxChars: clampInt(askHeaderInput, 12),
        askTimeoutMinutes: clampInt(askTimeoutInput, 10),
        hooks,
      };
      const key = JSON.stringify(payload);
      if (key === lastCommitted) return;
      lastCommitted = key;
      const before = state.settings;
      const promptCacheBroken = !!before && (
        before.persona !== persona
        || (before.systemPromptOverride ?? null) !== systemPromptOverride
        || (before.jailbreak ?? "") !== jbArea.value
        || (before.jailbreakPlacement ?? "system_suffix") !== placement
        || (before.cacheMode ?? "full") !== newCacheMode
      );
      const requestId = createUuid();
      const submittedRevision = formRevision;
      pendingSave = true;
      status.textContent = "Saving…";
      const timer = setTimeout(() => {
        settingsSaveListeners.delete(requestId);
        if (lastCommitted !== key) return;
        pendingSave = false; lastCommitted = "";
        status.textContent = "Save not confirmed. Try again."; status.classList.add("is-error");
        const retry = el("button", "la-btn la-btn-mini", "Retry"); retry.onclick = () => commit(); status.append(retry);
      }, 15000);
      settingsSaveListeners.set(requestId, error => {
        clearTimeout(timer);
        if (lastCommitted !== key) return;
        pendingSave = false;
        formDirty = !!error || submittedRevision !== formRevision;
        status.textContent = error ? `Couldn’t save: ${error}` : formDirty ? "Unsaved changes" : promptCacheBroken ? "Saved. Applies to the next message." : "Saved";
        status.classList.toggle("is-error", !!error);
        if (error) { lastCommitted = ""; const retry = el("button", "la-btn la-btn-mini", "Retry"); retry.onclick = () => commit(); status.append(retry); }
      });
      sendBackend({ ...payload, requestId });
      status.classList.remove("is-error");
    };

    populate();
    const detach = settingsListeners.push(populate);
    handle.onDismiss(() => { commit(); detach(); });

    personaResetBtn.addEventListener("click", () => { if (state.settings) { personaArea.value = state.settings.defaultPersona; commit(); } });
    promptResetBtn.addEventListener("click", () => { if (state.settings?.defaultSystemPromptBody) { promptArea.value = state.settings.defaultSystemPromptBody; commit(); } });
    samplersResetBtn.addEventListener("click", () => { resetAllSamplers(); commit(); });

    for (const inp of [personaArea, promptArea, jbArea, wsCapInput, toolCapInput, tpmInput, rpmInput, retriesInput]) {
      inp.addEventListener("blur", () => commit());
    }
    for (const inp of [jbPlacement, cacheModeSelect, parallelToolsInput, autoCompactionInput, debugLogInput, changeApprovalInput, reasoningSelect, thinkingStepsInput]) {
      inp.addEventListener("change", () => commit());
    }

    organizeSettings(wrap);
    handle.root.classList.add("la-modal-body");
    handle.root.appendChild(wrap);
  };

  type PairingWire = { identifier: string; displayName: string; allowed: boolean; decidedAt: number };
  const settingsSaveListeners = new Map<string, (error?: string) => void>();
  const pairingsListeners: { handlers: Array<(p: readonly PairingWire[]) => void>; push(h: (p: readonly PairingWire[]) => void): () => void } = {
    handlers: [],
    push(h) { this.handlers.push(h); return () => { this.handlers = this.handlers.filter((x) => x !== h); }; },
  };

  const settingsListeners: { handlers: Array<() => void>; push(h: () => void): () => void } = {
    handlers: [],
    push(h) { this.handlers.push(h); return () => { this.handlers = this.handlers.filter((x) => x !== h); }; },
  };

  const MAX_MOUSEY_BYTES = 4 * 1024 * 1024;

  const openIconSettingsModal = (): void => {
    const handle = ctx.ui.showModal({ title: "Visuals & display name", width: 520, maxHeight: 720 });
    const wrap = el("div", "la-icon-settings");
    const note = el("p", "la-modal-note", "Customise the drawer icon, the sitting character image, and the display name. Stored in your browser. Reload the tab to apply.");
    wrap.appendChild(note);
    const status = el("div", "la-composer-status");

    // --- Display name section ---
    const nameHead = el("div", "la-settings-section-head");
    nameHead.append(el("label", "la-settings-label", "Display name"));
    wrap.appendChild(nameHead);
    wrap.appendChild(el("div", "la-settings-hint", "What this extension calls itself in the drawer tab + sidebar. Default: LumiAgent."));
    const nameInput = document.createElement("input");
    nameInput.type = "text";
    nameInput.className = "la-input";
    const currentName = resolveDisplayName();
    nameInput.value = currentName.full === DEFAULT_DISPLAY_NAME ? "" : currentName.full;
    nameInput.placeholder = DEFAULT_DISPLAY_NAME;
    nameInput.maxLength = 40;
    wrap.appendChild(nameInput);
    const nameActions = el("div", "la-icon-settings-actions");
    const nameSaveBtn = el("button", "la-btn la-btn-primary", "Save name") as HTMLButtonElement;
    const nameResetBtn = el("button", "la-btn", "Reset") as HTMLButtonElement;
    nameActions.append(nameSaveBtn, nameResetBtn);
    wrap.appendChild(nameActions);
    nameSaveBtn.addEventListener("click", () => {
      const v = nameInput.value.trim();
      try {
        if (v.length > 0) localStorage.setItem(DISPLAY_NAME_STORAGE_KEY, v);
        else localStorage.removeItem(DISPLAY_NAME_STORAGE_KEY);
      } catch { /* localStorage unavailable */ }
      status.textContent = "Display name saved. Reload to apply.";
      status.classList.remove("is-error");
    });
    nameResetBtn.addEventListener("click", () => {
      try { localStorage.removeItem(DISPLAY_NAME_STORAGE_KEY); } catch { /* localStorage unavailable */ }
      nameInput.value = "";
      status.textContent = "Display name reset. Reload to apply.";
      status.classList.remove("is-error");
    });

    // --- Drawer icon section ---
    const iconHead = el("div", "la-settings-section-head");
    iconHead.append(el("label", "la-settings-label", "Drawer icon"));
    wrap.appendChild(iconHead);
    wrap.appendChild(el("div", "la-settings-hint", "Replaces the icon shown in the Lumiverse sidebar."));
    const iconPreview = el("div", "la-icon-settings-preview");
    const iconFrame = el("div", "la-icon-settings-frame");
    const setIconPreview = (customUrl: string | null): void => {
      if (customUrl) {
        iconFrame.innerHTML = "";
        const img = document.createElement("img");
        img.src = customUrl;
        img.alt = "current icon";
        iconFrame.appendChild(img);
      } else {
        iconFrame.innerHTML = ICON_LUMIAGENT;
      }
    };
    setIconPreview(resolveCustomIconUrl());
    const iconCaption = el("div", "la-icon-settings-caption", "Current");
    iconPreview.append(iconCaption, iconFrame);
    wrap.appendChild(iconPreview);
    const iconActions = el("div", "la-icon-settings-actions");
    const iconPickBtn = el("button", "la-btn la-btn-primary", "Choose image...") as HTMLButtonElement;
    const iconResetBtn = el("button", "la-btn la-btn-danger", "Reset to default") as HTMLButtonElement;
    iconActions.append(iconPickBtn, iconResetBtn);
    wrap.appendChild(iconActions);

    iconPickBtn.addEventListener("click", async () => {
      status.textContent = "";
      status.classList.remove("is-error");
      try {
        const files = await ctx.uploads.pickFile({
          accept: ["image/png", "image/jpeg", "image/webp", "image/gif", "image/svg+xml"],
          multiple: false,
          maxSizeBytes: MAX_ICON_BYTES,
        });
        if (files.length === 0) return;
        const file = files[0]!;
        if (file.sizeBytes > MAX_ICON_BYTES) {
          status.textContent = `Image too large (${(file.sizeBytes / 1024 / 1024).toFixed(1)} MB). Max 2 MB.`;
          status.classList.add("is-error");
          return;
        }
        const dataUrl = readImageAsDataUrl(file.bytes, file.mimeType || "image/png");
        try { localStorage.setItem(ICON_STORAGE_KEY, dataUrl); } catch { /* localStorage unavailable */ }
        setIconPreview(dataUrl);
        iconCaption.textContent = "Selected (reload to apply)";
        status.textContent = "Icon saved. Reload to apply.";
      } catch (err) {
        status.textContent = `Failed: ${(err as Error).message}`;
        status.classList.add("is-error");
      }
    });
    iconResetBtn.addEventListener("click", () => {
      try { localStorage.removeItem(ICON_STORAGE_KEY); } catch { /* localStorage unavailable */ }
      setIconPreview(null);
      iconCaption.textContent = "Default (reload to apply)";
      status.textContent = "Icon reset. Reload to apply.";
      status.classList.remove("is-error");
    });

    // --- Mousey image section ---
    const mouseyHead = el("div", "la-settings-section-head");
    mouseyHead.append(el("label", "la-settings-label", "Sitting character image"));
    wrap.appendChild(mouseyHead);
    wrap.appendChild(el("div", "la-settings-hint", "The image perched on the composer ledge. Transparent PNG works best. For correct positioning the figure should be sitting around 2/3 of the way down the image."));
    const mouseyPreview = el("div", "la-icon-settings-preview");
    const mouseyImgPreview = document.createElement("img");
    mouseyImgPreview.src = resolveMouseyImageUrl();
    mouseyImgPreview.alt = "current sitting image";
    mouseyImgPreview.className = "la-icon-settings-image la-icon-settings-image-tall";
    const mouseyCaption = el("div", "la-icon-settings-caption", "Current");
    mouseyPreview.append(mouseyCaption, mouseyImgPreview);
    wrap.appendChild(mouseyPreview);
    const mouseyActions = el("div", "la-icon-settings-actions");
    const mouseyPickBtn = el("button", "la-btn la-btn-primary", "Choose image...") as HTMLButtonElement;
    const mouseyResetBtn = el("button", "la-btn la-btn-danger", "Reset to default") as HTMLButtonElement;
    mouseyActions.append(mouseyPickBtn, mouseyResetBtn);
    wrap.appendChild(mouseyActions);

    mouseyPickBtn.addEventListener("click", async () => {
      status.textContent = "";
      status.classList.remove("is-error");
      try {
        const files = await ctx.uploads.pickFile({
          accept: ["image/png", "image/jpeg", "image/webp", "image/gif", "image/svg+xml"],
          multiple: false,
          maxSizeBytes: MAX_MOUSEY_BYTES,
        });
        if (files.length === 0) return;
        const file = files[0]!;
        if (file.sizeBytes > MAX_MOUSEY_BYTES) {
          status.textContent = `Image too large (${(file.sizeBytes / 1024 / 1024).toFixed(1)} MB). Max 4 MB.`;
          status.classList.add("is-error");
          return;
        }
        const dataUrl = readImageAsDataUrl(file.bytes, file.mimeType || "image/png");
        try { localStorage.setItem(MOUSEY_STORAGE_KEY, dataUrl); } catch { /* localStorage unavailable */ }
        mouseyImgPreview.src = dataUrl;
        mouseyCaption.textContent = "Selected (reload to apply)";
        // Live-update the actual sitting image on the composer for instant gratification.
        mouseyImg.src = dataUrl;
        status.textContent = "Sitting image saved. Reload to apply across the rest of the drawer.";
      } catch (err) {
        status.textContent = `Failed: ${(err as Error).message}`;
        status.classList.add("is-error");
      }
    });
    mouseyResetBtn.addEventListener("click", () => {
      try { localStorage.removeItem(MOUSEY_STORAGE_KEY); } catch { /* localStorage unavailable */ }
      mouseyImgPreview.src = MOUSEY_SITTING_DATA_URL;
      mouseyCaption.textContent = "Default (reload to apply)";
      mouseyImg.src = MOUSEY_SITTING_DATA_URL;
      status.textContent = "Sitting image reset. Reload to apply.";
      status.classList.remove("is-error");
    });

    wrap.appendChild(status);
    handle.root.classList.add("la-modal-body");
    handle.root.appendChild(wrap);
  };

  const formatBytes = (n: number): string => n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(0)} KB` : `${(n / (1024 * 1024)).toFixed(1)} MB`;

  const renderAttachments = (): void => {
    composerAttachments.replaceChildren();
    if (state.attachments.length === 0 && state.fileAttachments.length === 0) {
      composerAttachments.style.display = "none"; updateComposer(); return;
    }
    composerAttachments.style.display = "";
    for (const att of state.attachments) {
      const chip = el("div", "la-attachment");
      const img = document.createElement("img");
      img.src = `data:${att.mime_type};base64,${att.data}`;
      img.alt = "attachment";
      const rm = el("button", "la-attachment-remove") as HTMLButtonElement;
      rm.type = "button";
      rm.setAttribute("aria-label", "Remove attachment");
      rm.textContent = "×";
      rm.addEventListener("click", () => {
        state.attachments = state.attachments.filter((a) => a.id !== att.id);
        renderAttachments();
      });
      chip.append(img, rm);
      composerAttachments.appendChild(chip);
    }
    for (const att of state.fileAttachments) {
      const chip = el("div", `la-file-attachment${att.status === "uploading" ? " is-uploading" : ""}${att.status === "error" ? " is-error" : ""}`);
      chip.setAttribute("data-att-id", att.id);
      const sizeText = att.status === "error" ? `failed: ${att.error ?? "upload error"}` : formatBytes(att.size);
      chip.append(
        el("span", "la-file-attachment-name", att.name),
        el("span", "la-file-attachment-size", sizeText),
      );
      const progress = el("div", "la-file-progress");
      const bar = el("div", "la-file-progress-bar");
      bar.style.width = `${Math.round(att.progress * 100)}%`;
      progress.appendChild(bar);
      chip.appendChild(progress);
      const rm = el("button", "la-attachment-remove") as HTMLButtonElement;
      rm.type = "button";
      rm.setAttribute("aria-label", "Remove file");
      rm.textContent = "×";
      rm.addEventListener("click", () => {
        att.uploadController?.abort();
        state.fileAttachments = state.fileAttachments.filter((a) => a.id !== att.id);
        renderAttachments();
      });
      chip.appendChild(rm);
      composerAttachments.appendChild(chip);
    }
    updateComposer();
  };

  const addImageBlobs = async (blobs: readonly Blob[]): Promise<void> => {
    const { resizeBlob, isSupportedImage, MAX_IMAGES } = await import("./image-resize");
    for (const blob of blobs) {
      if (state.attachments.length >= MAX_IMAGES) {
        composerStatus.textContent = `Up to ${MAX_IMAGES} images per message.`;
        composerStatus.classList.add("is-error");
        break;
      }
      if (!isSupportedImage(blob.type)) continue;
      try {
        const r = await resizeBlob(blob);
        state.attachments.push({ id: makeId("att"), data: r.data, mime_type: r.mime_type });
        composerStatus.classList.remove("is-error");
        renderAttachments();
      } catch (err) {
        composerStatus.textContent = `Couldn't attach image: ${(err as Error).message}`;
        composerStatus.classList.add("is-error");
      }
    }
  };

  const extForMime = (mime: string): string => {
    switch (mime) {
      case "image/png": return "png";
      case "image/jpeg": return "jpg";
      case "image/gif": return "gif";
      case "image/webp": return "webp";
      default: return "img";
    }
  };

  // Assign a workspace path per attachment (sessionId is known by send time),
  // pre-seed the image cache so the sent bubble renders instantly, and return
  // the wire payload (path + bytes) plus the persisted refs.
  const buildImagePayload = async (sid: string): Promise<{ wire: WireImage[]; refs: MessageImage[] }> => {
    const { seedImage } = await import("./image-cache");
    const wire: WireImage[] = [];
    const refs: MessageImage[] = [];
    for (const att of state.attachments) {
      const path = `attachments/${sid}/${att.id}.${extForMime(att.mime_type)}`;
      seedImage(path, `data:${att.mime_type};base64,${att.data}`);
      wire.push({ path, data: att.data, mime_type: att.mime_type });
      refs.push({ path, mime_type: att.mime_type });
    }
    return { wire, refs };
  };

  const workspaceUploads = new WorkspaceUploads(sendBackend);
  type FileAtt = (typeof state.fileAttachments)[number];

  // Session id the queued attachments upload under. For a not-yet-started
  // session, generated eagerly so attach-time paths match the eventual send.
  const composerSid = (): string => {
    if (state.sessionId) return state.sessionId;
    if (!state.attachmentSessionId) state.attachmentSessionId = makeId("sess");
    return state.attachmentSessionId;
  };

  // Update one file chip's progress bar / status in place (no full re-render).
  const setChipProgress = (att: FileAtt): void => {
    const chip = composerAttachments.querySelector(`[data-att-id="${att.id}"]`);
    if (!chip) return;
    chip.classList.toggle("is-uploading", att.status === "uploading");
    chip.classList.toggle("is-error", att.status === "error");
    chip.setAttribute("title", att.error ?? att.name);
    const bar = chip.querySelector(".la-file-progress-bar") as HTMLElement | null;
    if (bar) bar.style.width = `${Math.round(att.progress * 100)}%`;
  };

  const uploadAttachment = async (att: FileAtt): Promise<void> => {
    att.uploadController = new AbortController();
    try {
      await workspaceUploads.upload(att.file, att.path, fraction => {
        att.progress = fraction;
        setChipProgress(att);
      }, att.uploadController.signal);
      att.status = "ready";
      att.progress = 1;
    } catch (err) {
      att.status = "error";
      att.error = (err as Error).message;
    } finally {
      setChipProgress(att);
      updateComposer();
    }
  };

  const addFiles = async (files: readonly File[]): Promise<void> => {
    const { isTextFile, INLINE_TEXT_BYTES, MAX_FILES, safeAttachmentName } = await import("./file-upload");
    for (const file of files) {
      if (state.fileAttachments.length >= MAX_FILES) {
        composerStatus.textContent = `Up to ${MAX_FILES} files per message.`;
        composerStatus.classList.add("is-error");
        break;
      }
      const kind: "text" | "binary" = isTextFile(file) ? "text" : "binary";
      let inlineContent: string | undefined;
      if (kind === "text" && file.size <= INLINE_TEXT_BYTES) {
        try { inlineContent = await file.text(); } catch { /* fall back to ref-only */ }
      }
      const id = makeId("file");
      const path = `attachments/${composerSid()}/${id}-${safeAttachmentName(file.name)}`;
      const att: FileAtt = { id, file, name: file.name, size: file.size, mime: file.type, kind, ...(inlineContent !== undefined ? { inlineContent } : {}), path, status: "uploading", progress: 0 };
      state.fileAttachments.push(att);
      composerStatus.classList.remove("is-error");
      renderAttachments();
      void uploadAttachment(att);
    }
    updateComposer();
  };

  // Wire refs from the already-uploaded (ready) file attachments. Errored
  // uploads are dropped.
  const readyFileRefs = (): WireFile[] =>
    state.fileAttachments
      .filter((a) => a.status === "ready")
      .map((att) => ({ path: att.path, name: att.name, size: att.size, mime: att.mime, kind: att.kind, ...(att.inlineContent !== undefined ? { inlineContent: att.inlineContent } : {}) }));

  const appendUserMessage = (text: string, images?: readonly MessageImage[], files?: readonly MessageFile[]): ChatUserMessage => {
    const msg: ChatUserMessage = {
      id: makeId("msg"),
      role: "user",
      ts: Date.now(),
      content: text,
      ...(images && images.length > 0 ? { images } : {}),
      ...(files && files.length > 0 ? { files } : {}),
    };
    state.messages.push(msg);
    historyPage.end++;
    historyPage.total = Math.max(historyPage.total, historyPage.end);
    if (state.messages.length > HISTORY_WINDOW_SIZE) { const trim = state.messages.length - HISTORY_WINDOW_SIZE; state.messages.splice(0, trim); historyPage.start += trim; }
    if (state.messages.length === 1 && thread.contains(emptyState)) thread.removeChild(emptyState);
    virtualizer.setCount();
    return msg;
  };

  const dispatchSendForExisting = (sessionId: string, messageId: string, text: string, images?: readonly WireImage[], files?: readonly WireFile[]): void => {
    dlog("dispatchSendForExisting (LLM call)", { sessionId, messageId, textLen: text.length, images: images?.length ?? 0, files: files?.length ?? 0 });
    sendBackend(withConnection({
      type: "send_message",
      sessionId,
      userMessageId: messageId,
      content: text,
      ...(images && images.length > 0 ? { images } : {}),
      ...(files && files.length > 0 ? { files } : {}),
    }));
    state.isGenerating = true;
    updateComposer();
  };

  const clearStartTimeout = (): void => {
    if (state.startSessionTimeout !== null) {
      clearTimeout(state.startSessionTimeout);
      state.startSessionTimeout = null;
    }
  };

  let sending = false;
  const queuedMessages: string[] = [];
  let steerText: string | null = null;
  const doSend = async (): Promise<void> => {
    if (openingConversation) return;
    if (mouseyDead) return;
    const text = textarea.value.trim();
    if (sending || state.isGenerating || state.startingSession || state.compacting) {
      // Busy: divert to the queue instead of dropping the send. Flushed on
      // natural completion; cancel keeps it queued.
      if (text.length > 0 && !sending) {
        queuedMessages.push(text);
        setComposerText("");
        renderQueue();
        updateComposer();
      }
      return;
    }

    const hasImages = state.attachments.length > 0;
    const hasFiles = state.fileAttachments.length > 0;

    // Empty send with no attachments: the action is whatever sendMode resolved
    // to in updateComposer (authoritative-status driven). Never recompute here.
    if (text.length === 0 && !hasImages && !hasFiles) {
      if (sendMode === "recover") {
        const targetId = state.sessionStatus?.lastAssistantId;
        if (!targetId || !state.sessionId) return;
        composerStatus.classList.remove("is-error");
        // Drop the empty errored bubble locally so it doesn't linger; the
        // backend regenerate truncates from the preceding user message and
        // re-runs, replacing it.
        state.messages = state.messages.filter((m) => m.id !== targetId);
        rerenderThread();
        sendBackend(withConnection({
          type: "regenerate_assistant_message",
          sessionId: state.sessionId,
          assistantMessageId: targetId,
          editsAction: "keep",
        }));
            state.isGenerating = true;
        updateComposer();
        return;
      }
      if (sendMode === "continue" && state.sessionId) {
        composerStatus.classList.remove("is-error");
        sendBackend(withConnection({
          type: "continue_session",
          sessionId: state.sessionId,
        }));
            state.isGenerating = true;
        updateComposer();
        return;
      }
      return; // disabled: nothing to send
    }

    // Files upload on attach; block send until they finish. The send button is
    // already disabled while uploading, so this is just a safety net.
    if (state.fileAttachments.some((a) => a.status === "uploading")) {
      composerStatus.textContent = "Wait for attachments to finish uploading.";
      composerStatus.classList.add("is-error");
      return;
    }

    setComposerText("");
    composerStatus.classList.remove("is-error");

    const isNew = !state.sessionId;
    const sid = composerSid();
    const fileRefs = readyFileRefs();

    // Images are small (resized) and ride inline; build them now. Guard re-entry
    // across the brief async build.
    sending = true;
    updateComposer();
    let imageWire: WireImage[]; let imageRefs: MessageImage[];
    try {
      const img = await buildImagePayload(sid);
      imageWire = img.wire; imageRefs = img.refs;
    } catch (err) {
      composerStatus.textContent = `Attachment failed: ${(err as Error).message}`;
      composerStatus.classList.add("is-error");
      sending = false;
      updateComposer();
      return;
    }
    sending = false;
    composerStatus.textContent = "";
    state.attachments = [];
    state.fileAttachments = [];
    state.attachmentSessionId = null;
    renderAttachments();

    if (!isNew) {
      const msg = appendUserMessage(text, imageRefs, fileRefs);
      dispatchSendForExisting(sid, msg.id, text, imageWire, fileRefs);
      return;
    }

    state.sessionId = sid;
    state.messages = [];
    state.edits = [];
    state.contextPromptTokens = 0;
    state.sessionStatus = null;
    state.startingSession = true;
    rerenderThread();
    const userMsg = appendUserMessage(text, imageRefs, fileRefs);
    state.pendingMessage = text;
    state.pendingMessageId = userMsg.id;
    state.pendingMessageImages = imageWire.length > 0 ? imageWire : null;
    state.pendingMessageFiles = fileRefs.length > 0 ? fileRefs : null;
    updateSessionBar();
    updateComposer();
    sendBackend(withConnection({
      type: "start_session",
      sessionId: sid,
      characterId: state.characterId,
    }));
    clearStartTimeout();
    state.startSessionTimeout = setTimeout(() => {
      if (!state.startingSession) return;
      state.startingSession = false;
      state.pendingMessage = null;
      state.pendingMessageId = null;
      state.pendingMessageImages = null;
      state.pendingMessageFiles = null;
      state.startSessionTimeout = null;
      composerStatus.textContent = "Backend did not respond to start_session. Restart Lumiverse (start.ps1 -b) to pick up the new backend, then hard-refresh.";
      composerStatus.classList.add("is-error");
      updateComposer();
    }, 8000);
  };

  // Message queue: sends issued while a run is live wait here. Function
  // declarations so doSend (above) can call them despite lexical order.
  function renderQueue(): void {
    queuedWrap.replaceChildren();
    queuedWrap.style.display = queuedMessages.length > 0 ? "" : "none";
    queuedMessages.forEach((text, i) => {
      const chip = el("div", "la-queued-chip");
      const label = el("span", "la-queued-text", text.length > 120 ? `${text.slice(0, 117)}...` : text);
      label.title = text;
      const steerBtn = el("button", "la-queued-btn", "Steer") as HTMLButtonElement;
      steerBtn.title = "Stop the current run and send this now";
      steerBtn.addEventListener("click", () => requestSteer(i));
      const editBtn = el("button", "la-queued-btn", "Edit") as HTMLButtonElement;
      editBtn.addEventListener("click", () => {
        const [t] = queuedMessages.splice(i, 1);
        setComposerText(textarea.value.trim().length > 0 ? `${textarea.value}\n${t}` : t!);
        renderQueue();
        updateComposer();
        textarea.focus();
      });
      const delBtn = el("button", "la-queued-btn", "×") as HTMLButtonElement;
      delBtn.setAttribute("aria-label", "Discard queued message");
      delBtn.addEventListener("click", () => {
        queuedMessages.splice(i, 1);
        renderQueue();
        updateComposer();
      });
      chip.append(label, steerBtn, editBtn, delBtn);
      queuedWrap.appendChild(chip);
    });
  }

  function clearQueue(): void {
    queuedMessages.length = 0;
    steerText = null;
    renderQueue();
  }

  async function sendQueuedText(text: string): Promise<void> {
    if (sending || state.isGenerating || state.startingSession || state.compacting) {
      queuedMessages.unshift(text);
      renderQueue();
      return;
    }
    const draft = textarea.value;
    setComposerText(text);
    await doSend();
    if (textarea.value === text) {
      // Send didn't consume it (attachment failure etc). Put it back rather
      // than leaving it stranded in the composer over the user's draft.
      queuedMessages.unshift(text);
      setComposerText(draft);
      renderQueue();
    } else if (textarea.value.trim() === "" && draft.trim() !== "") {
      setComposerText(draft);
    }
    updateComposer();
  }

  // Natural completion only. Cancel deliberately does not flush.
  function flushQueue(): void {
    const next = queuedMessages.shift();
    if (next === undefined) return;
    renderQueue();
    void sendQueuedText(next);
  }

  function requestSteer(index: number): void {
    const [text] = queuedMessages.splice(index, 1);
    if (text === undefined) return;
    renderQueue();
    if (!state.isGenerating || !state.sessionId) {
      void sendQueuedText(text);
      return;
    }
    steerText = text;
    sendBackend({ type: "cancel_generation", sessionId: state.sessionId });
  }

  // Route attachments: images to the vision path, everything else to file upload.
  const intake = (files: readonly File[]): void => {
    const imgs = files.filter((f) => f.type.startsWith("image/"));
    const rest = files.filter((f) => !f.type.startsWith("image/"));
    if (imgs.length > 0) void addImageBlobs(imgs);
    if (rest.length > 0) void addFiles(rest);
  };
  sendBtn.addEventListener("click", () => void doSend());
  attachBtn.addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", () => {
    if (fileInput.files && fileInput.files.length > 0) intake([...fileInput.files]);
    fileInput.value = "";
  });
  textarea.addEventListener("paste", (ev) => {
    const items = ev.clipboardData?.items;
    if (!items) return;
    const blobs: File[] = [];
    for (const it of items) {
      if (it.kind === "file") {
        const f = it.getAsFile();
        if (f) blobs.push(f);
      }
    }
    if (blobs.length > 0) { ev.preventDefault(); intake(blobs); }
  });
  composer.addEventListener("dragover", (ev) => {
    if (ev.dataTransfer && [...ev.dataTransfer.items].some((i) => i.kind === "file")) {
      ev.preventDefault();
      composer.classList.add("la-composer-dragover");
    }
  });
  composer.addEventListener("dragleave", (ev) => {
    if (ev.target === composer) composer.classList.remove("la-composer-dragover");
  });
  composer.addEventListener("drop", (ev) => {
    composer.classList.remove("la-composer-dragover");
    const files = ev.dataTransfer?.files;
    if (!files || files.length === 0) return;
    ev.preventDefault();
    intake([...files]);
  });
  cancelBtn.addEventListener("click", () => {
    if (!state.sessionId) return;
    sendBackend({ type: "cancel_generation", sessionId: state.sessionId });
  });
  textarea.addEventListener("keydown", (ev) => {
    if ((ev.metaKey || ev.ctrlKey) && ev.key === "Enter") {
      ev.preventDefault();
      void doSend();
    }
  });

  // Returns the id of the user message that's the backend's PRIMARY rolling
  // cache anchor: 1 user-turn behind the latest, matching LAG_USER_TURNS=1 in
  // cache-control.ts. (Was off by one — anchored 2 turns back — so the divider
  // and the edit pre-warn pointed at the wrong message.) Anthropic-only gate on
  // cacheMode, because that setting only governs cache_control marker stamping.
  // Other providers (OpenAI, DeepSeek, Gemini, OpenRouter routes to them)
  // auto-cache the prompt prefix upstream regardless, so the cue still appears.
  const rollingAnchorId = (): string | null => {
    const conn = state.connections.find((c) => c.id === state.connectionId);
    const isAnthropic = (conn?.provider ?? "").toLowerCase().startsWith("anthropic");
    if (isAnthropic && (state.settings?.cacheMode ?? "full") !== "full") return null;
    const userMsgs = state.messages.filter((m) => m.role === "user");
    if (userMsgs.length <= 1) return null;
    return userMsgs[userMsgs.length - 1 - 1]?.id ?? null;
  };

  const isCacheInvalidating = (targetMessageId: string): boolean => {
    const anchorId = rollingAnchorId();
    if (!anchorId) return false;
    const anchorIdx = state.messages.findIndex((m) => m.id === anchorId);
    const targetIdx = state.messages.findIndex((m) => m.id === targetMessageId);
    if (anchorIdx < 0 || targetIdx < 0) return false;
    return targetIdx <= anchorIdx;
  };

  const findAssistantMessageIdForCallId = (callId: string): string | null => {
    for (const m of state.messages) {
      if (m.role !== "assistant") continue;
      for (const b of m.blocks) {
        if (b.type === "tool" && b.call_id === callId) return m.id;
      }
    }
    return null;
  };

  const hideLoading = (): void => {
    if (!state.loading) return;
    state.loading = false;
    state.streamingAssistant?.setLoading(false);
  };

  // Build a fresh streaming bubble + handle keyed by `id`. Caller owns the
  // decision of whether `id` is backend-provided (turn_started) or local
  // (token/reasoning/tool fired before turn_started arrived).
  const makeStreamingHandle = (id: string): AssistantHandle => createStreamingAssistant({
    reasoningDisplay: state.settings?.reasoningDisplay ?? "combined",
    onRevertEdit: async (editId: string) => {
      // Use the edit's own scope (see makeThreadDeps.onRevertEdit).
      const scope = state.edits.find((e) => e.id === editId)?.scope ?? activeScope();
      if (!scope) return;
      sendBackend({ type: "revert_edit", characterId: scope.id, editId, scope });
    },
    onOpenDiffModal: (eid?: string) => openDiffs(eid),
  }, messageReader.source(state.sessionId!, id), !!state.currentAssistantMessage && isCompactionMessage(state.currentAssistantMessage));

  let provisionalAssistantId: string | null = null;
  const createStreamingTurn = (id: string): AssistantHandle => {
    provisionalAssistantId = null;
    const assistant: ChatAssistantMessage = {
      id,
      role: "assistant",
      ts: Date.now(),
      turn: 0,
      blocks: [],
      status: "streaming",
      ...(state.compacting ? { compaction: true } : {}),
    };
    state.messages.push(assistant);
    historyPage.end++;
    historyPage.total = Math.max(historyPage.total, historyPage.end);
    if (state.messages.length > HISTORY_WINDOW_SIZE) { const trim = state.messages.length - HISTORY_WINDOW_SIZE; state.messages.splice(0, trim); historyPage.start += trim; }
    state.currentAssistantMessage = assistant;
    const handle = makeStreamingHandle(id);
    state.streamingAssistant = handle;
    virtualizer.setCount();
    handle.setLoading(true);
    state.loading = true;
    return handle;
  };

  // Refresh-mid-generation recovery: rebuild the live bubble by replaying the
  // snapshot's partial assistant message into a fresh handle, so chat_events
  // that arrive after session_loaded continue streaming into the same DOM.
  // If the snapshot ends before turn_started created the assistant message,
  // there is nothing to replay; the normal event flow builds the bubble.
  const rehydrateStreamingTurn = (): void => {
    const last = state.messages[state.messages.length - 1];
    if (!last || last.role !== "assistant" || last.status !== "streaming") return;
    state.currentAssistantMessage = last;
    const handle = makeStreamingHandle(last.id);
    for (const b of last.blocks) {
      if (isCompactionPlaceholder(b)) continue;
      if (b.type === "text") handle.appendToken(b.content);
      else if (b.type === "reasoning") handle.appendReasoning(b.content);
      else if (b.type === "warning") handle.addWarning(b.message);
      else if (b.type === "tool") {
        handle.startTool(b.call_id, b.name, b.args);
        if (b.result !== undefined) handle.finishTool(b.call_id, b.result, b.is_error ?? false, b.edit_ids);
      }
    }
    const editIds = new Set(last.blocks.flatMap((b) => (b.type === "tool" ? b.edit_ids : [])));
    if (editIds.size > 0) handle.attachEdits(state.edits.filter((e) => editIds.has(e.id)));
    // The in-flight turn's start boundary is unknowable mid-stream; assume the
    // trailing run of prose belongs to it so a turn_completed cleanedContent
    // replacement cannot eat earlier turns' text.
    let boundary = last.blocks.length;
    while (boundary > 0) {
      const b = last.blocks[boundary - 1]!;
      if (b.type === "text" || b.type === "reasoning") boundary--;
      else break;
    }
    setTurnStartBlocks(boundary);
    state.streamingAssistant = handle;
    handle.setLoading(true);
    handle.setActivity(last.activity);
    state.loading = true;
  };

  // Re-attach currentAssistantMessage when the streaming handle is still live
  // but the message pointer was cleared, so block-mutation events don't
  // silently no-op into a missing reference and desync from the live bubble.
  const rebindCurrentAssistantMessage = (): void => {
    if (state.currentAssistantMessage || !state.streamingAssistant) return;
    // A live handle proves a turn is in flight, so the message it backs is
    // the last assistant message regardless of its status field. Binding
    // only to status==="streaming" left token/tool events writing to the
    // DOM handle but not the message model when the status had already been
    // flipped, so the post-finalize static rerender drew an empty bubble.
    for (let i = state.messages.length - 1; i >= 0; i--) {
      const m = state.messages[i];
      if (m && m.role === "assistant") {
        state.currentAssistantMessage = m;
        return;
      }
    }
  };

  // turn_started entry point. Adopts the backend's assistantMessageId so
  // regenerate / edit lookups match server-side records.
  const adoptStreamingTurn = (assistantMessageId: string): AssistantHandle => {
    if (state.streamingAssistant) {
      rebindCurrentAssistantMessage();
      const current = state.currentAssistantMessage;
      if (current?.id === assistantMessageId) return state.streamingAssistant;
      if (current && current.id === provisionalAssistantId) {
        const index = state.messages.indexOf(current);
        state.messages[index] = { ...current, id: assistantMessageId };
        state.streamingAssistant.destroy();
        state.streamingAssistant = null;
        virtualizer.evict(current.id);
        provisionalAssistantId = null;
        rehydrateStreamingTurn();
        virtualizer.setCount();
        return state.streamingAssistant!;
      }
      finalizeAssistantTurn("complete");
    }
    return createStreamingTurn(assistantMessageId);
  };

  // Token / reasoning / tool entry point. Gets the existing handle, or
  // synthesizes one with a local id when an event raced ahead of turn_started.
  const ensureStreamingTurn = (): AssistantHandle => {
    if (state.streamingAssistant) { rebindCurrentAssistantMessage(); return state.streamingAssistant; }
    const id = makeId("msg");
    const handle = createStreamingTurn(id);
    provisionalAssistantId = id;
    return handle;
  };

  const finalizeAssistantTurn = (status: ChatAssistantMessage["status"]) => {
    hideLoading();
    const handle = state.streamingAssistant;
    if (!handle) return;
    // Recover the message pointer if it was cleared mid-stream. Bailing here
    // used to leave the turn half-finalized: the handle's DOM had the streamed
    // content but the message stayed status="streaming" with whatever blocks
    // it had, and the next rerenderThread drew it from the (possibly empty)
    // model instead of the live DOM, so the whole response vanished until a
    // reload rebuilt it from the backend-persisted session.
    rebindCurrentAssistantMessage();
    const msg = state.currentAssistantMessage;
    handle.setStatus(status);
    if (msg) msg.status = status;
    state.streamingAssistant = null;
    state.currentAssistantMessage = null;
  };

  const agentEventCtx: AgentEventCtx = {
    state,
    rebuildStreamingTurn() {
      const id = state.currentAssistantMessage?.id;
      state.streamingAssistant?.destroy();
      state.streamingAssistant = null;
      if (id) virtualizer.evict(id);
      rehydrateStreamingTurn();
      virtualizer.setCount();
    },
    adoptStreamingTurn,
    ensureStreamingTurn,
    rebindCurrentAssistantMessage,
    finalizeAssistantTurn,
    rerenderThread,
    updateSessionBar,
    clearErrorBanners,
  };

  const frontendRequests = new Map<string, AbortController>();
  const offBackendMessages = ctx.onBackendMessage((raw) => {
    const msg = raw as BackendToFrontend;
    messageReader.receive(msg);
    if (msg.type === "session_page") { receiveHistoryPage(msg); return; }
    if (msg.type === "session_loaded") {
      if (!msg.requestId && msg.sessionId === state.sessionId) {
        sendBackend({ type: "load_session", sessionId: msg.sessionId });
        return;
      }
      if (!sessionSync.snapshot(msg.sessionId, msg.requestId, msg.sync)) return;
      historyFeedback.finish(msg.requestId!);
      openingConversation = false; thread.inert = false; threadShell.classList.remove("is-opening", "is-syncing");
    } else if (msg.sync && msg.type !== "session_started" && msg.type !== "session_probe") {
      const id = messageSessionId(msg);
      if (id) {
        const action = sessionSync.event(id, msg.sync);
        if (action === "resync") sendBackend({ type: "load_session", sessionId: id, ...(historyPage.end < historyPage.total ? { before: historyPage.end } : {}) });
        if (action !== "apply") return;
        if (historyPage.end < historyPage.total && ["chat_event", "generation_done", "generation_cancelled", "generation_error", "session_truncated"].includes(msg.type)) {
          if (msg.type === "session_truncated") {
            pendingHistory = null;
            sendBackend({ type: "load_session", sessionId: msg.sessionId, before: historyPage.end });
          }
          return;
        }
      }
    }
    if (waitingCommandSession && "sessionId" in msg && msg.sessionId === waitingCommandSession && ["session_started", "session_loaded", "session_deleted", "chat_event", "generation_done", "generation_error", "generation_cancelled", "session_truncated", "compaction_started", "compaction_completed"].includes(msg.type)) {
      commandFeedback.finish(waitingCommandSession);
      waitingCommandSession = null;
    }
    if (msg.type !== "chat_event" && msg.assistantActivity && "sessionId" in msg && msg.sessionId === state.sessionId) {
      const message = state.messages.find(item => item.id === msg.assistantActivity!.messageId);
      if (message?.role === "assistant") message.activity = msg.assistantActivity.activity;
      if (state.currentAssistantMessage?.id === msg.assistantActivity.messageId) state.streamingAssistant?.setActivity(msg.assistantActivity.activity);
    }
    if (msg.type === "session_deleted" && sessionSync.sessionId === msg.sessionId) historyFeedback.clear();
    switch (msg.type) {
      case "session_probe": {
        const action = sessionSync.probe(msg.sessionId, msg.sync);
        if (action === "ignore") break;
        const wasLatest = historyPage.end === historyPage.total;
        if (msg.sessionId === state.sessionId && msg.total !== undefined) historyPage.total = msg.total;
        if (action === "resync") sendBackend({ type: "load_session", sessionId: msg.sessionId, ...(!wasLatest ? { before: historyPage.end } : {}) });
        break;
      }
      case "characters_pushed":
        state.characters = [...msg.characters];
        renderCharOptions();
        break;
      case "connections_pushed":
        state.connections = [...msg.connections];
        renderConnOptions();
        break;
      case "sessions_pushed":
        state.sessions = [...msg.sessions];
        for (const h of pushSessionsListeners.handlers) h();
        break;
      case "session_started":
        historyFeedback.clear();
        openingConversation = false; thread.inert = false; threadShell.classList.remove("is-opening", "is-syncing");
        sessionSync.sessionId = msg.sessionId;
        sessionSync.requestId = null;
        sessionSync.revision = msg.sync ?? null;
        clearStartTimeout();
        dlog("session_started received", { sessionId: msg.sessionId, characterId: msg.characterId, pendingPinChatId: state.pendingPinChatId, pendingMessage: state.pendingMessage, pendingMessageId: state.pendingMessageId });
        state.sessionId = msg.sessionId;
        if (state.sessionMode === "plan") sendBackend({ type: "set_session_mode", sessionId: msg.sessionId, mode: "plan" });
        state.characterId = msg.characterId;
        state.characterName = msg.characterName;
        state.startingSession = false;
        // Fresh session: no compaction yet.
        state.compactedAt = null;
        persistUiPrefs();
        if (msg.characterId !== null) sendBackend({ type: "list_character_edits", characterId: msg.characterId });
        // Flush a queued pin (from the chat picker auto-start flow).
        if (state.pendingPinChatId !== undefined && state.pendingPinChatId !== null) {
          dlog("session_started: flushing queued pin", { sessionId: msg.sessionId, chatId: state.pendingPinChatId });
          sendBackend({ type: "set_pinned_chat", sessionId: msg.sessionId, chatId: state.pendingPinChatId });
          state.pendingPinChatId = null;
        } else if (state.pendingPinChatId === null) {
          // Was explicitly "unpin" — clear pending flag.
          state.pendingPinChatId = null;
        }
        // If we got here from the auto-start flow, the user message is already
        // in state.messages and the thread. Keep them and just send the queued
        // message. Otherwise (manual + New chat with no pending), reset thread.
        if (state.pendingMessage !== null && state.pendingMessageId !== null) {
          const text = state.pendingMessage;
          const id = state.pendingMessageId;
          const imgs = state.pendingMessageImages ?? undefined;
          const files = state.pendingMessageFiles ?? undefined;
          state.pendingMessage = null;
          state.pendingMessageId = null;
          state.pendingMessageImages = null;
          state.pendingMessageFiles = null;
          dlog("session_started: dispatching queued message (this triggers an LLM call)", { sessionId: msg.sessionId, messageId: id, textLen: text.length });
          updateSessionBar();
          dispatchSendForExisting(msg.sessionId, id, text, imgs, files);
        } else {
          state.messages = [];
          state.edits = [];
          render();
        }
        historyPage = { start: 0, end: state.messages.length, total: state.messages.length };
        pendingHistory = null;
        break;
      case "session_loaded":
        const switchedSession = msg.sessionId !== state.sessionId;
        const restoreHistoryAnchor = !switchedSession && !virtualizer.isNearBottom() ? virtualizer.captureAnchor() : null;
        historyPage = msg.page ?? { start: 0, end: msg.messages.length, total: msg.messages.length };
        pendingHistory = null; thread.removeAttribute("aria-busy");
        clearErrorBanners();
        if (msg.sessionId !== state.sessionId) clearQueue();
        // Loading a session is a clean boundary. A sticky composer error from
        // a prior failed start would otherwise suppress setComposerStatus for
        // the freshly loaded session (the is-error guard never lifts on its
        // own across a session switch).
        composerStatus.classList.remove("is-error");
        composerStatus.textContent = "";
        // Drop any live streaming pointers from a previously-loaded session so
        // a still-running background generation can't keep mutating this thread.
        state.streamingAssistant?.destroy();
        state.streamingAssistant = null;
        state.currentAssistantMessage = null;
        state.sessionId = msg.sessionId;
        state.characterId = msg.characterId;
        state.characterName = msg.characterName;
        state.messages = [...msg.messages];
        state.edits = [...msg.edits];
        state.compactedAt = msg.compactedAt ?? null;
        state.sessionMode = msg.mode ?? "normal";
        updatePlanButton();
        // Drop composer attachments queued against the previous session.
        if (switchedSession) {
          state.attachments = [];
          for (const attachment of state.fileAttachments) attachment.uploadController?.abort();
          state.fileAttachments = [];
          state.attachmentSessionId = null;
          renderAttachments();
        }
        if (msg.characterId === null) charCombo.setValue(NO_CHARACTER_SENTINEL, true);
        else if (state.characters.some((c) => c.id === msg.characterId)) charCombo.setValue(msg.characterId, true);
        // Refresh picker labels so "(Active)" tracks the loaded session's char.
        renderCharOptions();
        // Loaded into a live generation (a refresh mid-stream): rebuild the
        // streaming bubble from the snapshot's partial assistant message so
        // the still-arriving chat_events continue it live. The snapshot is a
        // consistent cut (WS delivery is FIFO from one worker), so events
        // after session_loaded are exactly the continuation.
        if (msg.status.phase !== "idle" && historyPage.end === historyPage.total) rehydrateStreamingTurn();
        render();
        // Default to the latest message on every session open. The
        // virtualizer's sticky-bottom check would otherwise compare against
        // the prior session's scrollTop.
        if (restoreHistoryAnchor) virtualizer.restoreAnchor(restoreHistoryAnchor);
        else virtualizer.scrollToBottom();
        virtualizer.refresh();
        lastHistoryScroll = thread.scrollTop;
        persistUiPrefs();
        applyStatus(msg.status);
        if (msg.characterId !== null) {
          sendBackend({ type: "list_character_edits", characterId: msg.characterId });
          sendBackend({ type: "list_chats", characterId: msg.characterId, sessionId: msg.sessionId });
        } else {
          // No-character session: the header badge counts Lumiverse-scope
          // changes, sourced from the scope storage list. Fetch it so the
          // badge is populated without opening the workshop.
          sendBackend({ type: "list_characters_storage" });
          sendBackend({ type: "list_chats", characterId: null, sessionId: msg.sessionId });
        }
        break;
      case "session_status":
        applyStatus(msg.status);
        break;
      case "session_forked": {
        // The user stays in the current chat. The fork lives in a separate
        // session; surface a toast so they know it landed and can open it
        // via the Sessions menu. Critically we do NOT load the fork or touch
        // the current session's llmHistory/cache here.
        showToast("Forked into a new session. Open Sessions to switch to it.");
        sendBackend({ type: "list_sessions" });
        break;
      }
      case "session_deleted":
        if (sessionSync.sessionId === msg.sessionId) { openingConversation = false; thread.inert = false; threadShell.classList.remove("is-opening", "is-syncing"); }
        if (sessionSync.sessionId === msg.sessionId) { sessionSync.sessionId = null; sessionSync.requestId = null; sessionSync.revision = null; }
        if (state.sessionId === msg.sessionId) {
          // Deleting the ACTIVE session mid-generation: the backend aborts then
          // immediately sends session_deleted, and the trailing generation_cancelled
          // is then dropped (sessionId is now null). Reset the in-flight flags here
          // or the composer stays wedged in "working..." with a dead cancel button.
          state.isGenerating = false;
          state.startingSession = false;
          state.compacting = false;
                state.streamingAssistant = null;
          state.currentAssistantMessage = null;
          clearStartTimeout();
          clearQueue();
          state.sessionId = null;
          state.messages = [];
          state.edits = [];
          render();
          persistUiPrefs();
        }
        sendBackend({ type: "list_sessions" });
        break;
      case "session_markdown_ready": {
        const blob = new Blob([msg.content], { type: "text/markdown;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = msg.filename;
        a.style.display = "none";
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        // Revoke after a tick so the browser's save dialog has time to start.
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        break;
      }
      case "session_markdown_error":
        composerStatus.textContent = `Export failed: ${msg.error}`;
        break;
      case "session_reverted":
        composerStatus.textContent = `Session reverted: ${msg.entriesRestored} entries, ${msg.scriptsRestored} scripts. ${msg.entriesFailed + msg.scriptsFailed} failed.`;
        for (const e of state.edits) if (canRevertEdit(e)) e.reverted = true;
        rerenderThread();
        updateSessionBar();
        if (state.diffModal) state.diffModal.setEdits(scopeEntries(workshopScope()));
        break;
      case "chat_event":
        // Drop events for any session other than the one currently loaded.
        // Loading a different session while this one streams would otherwise
        // render its tokens / tool calls / edits into the wrong thread.
        if (msg.sessionId !== state.sessionId) break;
        // Death easter egg: arm the explosion on a successful mousey_die
        // call; it fires when this generation reaches its terminal event.
        if (msg.event.type === "tool_started" && msg.event.name === "mousey_die") deathCallIds.add(msg.event.call_id);
        else if (msg.event.type === "tool_finished" && deathCallIds.has(msg.event.call_id)) {
          deathCallIds.delete(msg.event.call_id);
          if (!msg.event.is_error) deathPending = true;
        }
        if (msg.assistantActivity) {
          adoptStreamingTurn(msg.assistantActivity.messageId);
          const message = state.messages.find(item => item.id === msg.assistantActivity!.messageId);
          if (message?.role === "assistant") message.activity = msg.assistantActivity.activity;
        }
        handleAgentEvent(msg.event, agentEventCtx);
        if (msg.assistantActivity && state.currentAssistantMessage?.id === msg.assistantActivity.messageId) {
          state.currentAssistantMessage.activity = msg.assistantActivity.activity;
          state.streamingAssistant?.setActivity(msg.assistantActivity.activity);
        }
        break;
      case "generation_done":
        // A terminal event for a different (backgrounded) session must not
        // finalize the currently-loaded thread.
        if (msg.sessionId !== state.sessionId) break;
        state.isGenerating = false;
        // No live handle (loaded into the tail end of a generation before any
        // further event arrived): the local model may be stale, reload.
        if (!state.streamingAssistant) {
          sendBackend({ type: "load_session", sessionId: msg.sessionId });
          if (deathPending) { deathPending = false; enterDeadState(true); }
          break;
        }
        finalizeAssistantTurn("complete");
        rerenderThread();
        updateComposer();
        if (deathPending) { deathPending = false; enterDeadState(true); }
        flushQueue();
        // No-character turn may have produced Lumiverse-scope edits; refresh
        // the scope storage so the header badge reflects them.
        if (state.characterId === null) sendBackend({ type: "list_characters_storage" });
        break;
      case "generation_cancelled":
        if (msg.sessionId !== state.sessionId) break;
        state.isGenerating = false;
        if (!state.streamingAssistant) {
          sendBackend({ type: "load_session", sessionId: msg.sessionId });
          if (deathPending) { deathPending = false; enterDeadState(true); }
          break;
        }
        finalizeAssistantTurn("cancelled");
        rerenderThread();
        updateComposer();
        if (deathPending) { deathPending = false; enterDeadState(true); }
        if (steerText !== null) {
          const t = steerText;
          steerText = null;
          void sendQueuedText(t);
        }
        break;
      case "generation_error": {
        if (msg.sessionId !== state.sessionId) break;
        // With no live handle (loaded into the tail of a generation) the
        // local model may be missing the errored turn; refresh it. The error
        // banner below still renders, session_loaded does not clear banners.
        if (!state.streamingAssistant) sendBackend({ type: "load_session", sessionId: msg.sessionId });
        if (deathPending) { deathPending = false; enterDeadState(true); }
        clearStartTimeout();
        state.isGenerating = false;
        state.startingSession = false;
        state.pendingMessage = null;
        state.pendingMessageId = null;
        const hasFailedAssistant = !!state.currentAssistantMessage;
        if (state.currentAssistantMessage) state.currentAssistantMessage.error = msg.error;
        finalizeAssistantTurn("errored");
        // Rerender so the errored assistant message gets the Regenerate
        // button via renderAssistantBubble (status === "errored" qualifies).
        rerenderThread();
        // Loud inline error block in the thread so the user can't miss it.
        // Cleared on the next turn_started, on session switch, or manually
        // via the dismiss button.
        if (!hasFailedAssistant) {
        const errBlock = el("div", "la-error-banner");
        const errHeader = el("div", "la-error-banner-header");
        const errTitle = el("div", "la-error-banner-title", "Generation failed");
        const errDismiss = el("button", "la-error-banner-dismiss", "✕") as HTMLButtonElement;
        errDismiss.setAttribute("aria-label", "Dismiss error");
        errDismiss.title = "Dismiss";
        errDismiss.addEventListener("click", () => { errBlock.remove(); });
        errHeader.append(errTitle, errDismiss);
        const errBody = el("pre", "la-error-banner-body", msg.error);
        errBlock.append(errHeader, errBody);
        // Banners sit below the virtualizer's spacer at the end of the
        // scroll container, outside the virtualized list.
        thread.appendChild(errBlock);
        }
        if (virtualizer.isNearBottom()) virtualizer.scrollToBottom();
        composerStatus.textContent = "";
        composerStatus.classList.remove("is-error");
        updateComposer();
        break;
      }
      case "edit_reverted":
        handleRevertOutcome(msg.editId, msg.outcome, msg.scope);
        break;
      case "edits_reverted_bulk": {
        const removed = new Set<string>();
        let okCount = 0; let cascadeCount = 0; let failed = 0; let conflicts = 0;
        for (const { editId, outcome } of msg.outcomes) {
          if (outcome.kind === "clean" || outcome.kind === "noop_already_reverted") {
            removed.add(editId);
            okCount++;
            if (outcome.kind === "clean" && outcome.cascadedEditIds) {
              for (const id of outcome.cascadedEditIds) removed.add(id);
              cascadeCount += outcome.cascadedEditIds.length;
            }
          } else if (outcome.kind === "failed") {
            failed++;
          } else {
            conflicts++;
          }
        }
        spliceEntries(removed);
        rerenderThread();
        updateSessionBar();
        if (state.diffModal) state.diffModal.setEdits(scopeEntries(workshopScope()));
        const parts: string[] = [];
        if (okCount > 0) parts.push(`Reverted ${okCount} edit${okCount === 1 ? "" : "s"}`);
        if (cascadeCount > 0) parts.push(`+${cascadeCount} cascaded`);
        if (failed > 0) parts.push(`${failed} failed`);
        if (conflicts > 0) parts.push(`${conflicts} kept because of conflicting changes or dependencies`);
        composerStatus.textContent = parts.join(", ");
        composerStatus.classList.toggle("is-error", failed > 0 || conflicts > 0);
        if (conflicts > 0) showToast(parts.join(", "), 8000);
        break;
      }
      case "scope_edits_pushed": {
        // Authoritative snapshot for exactly one scope. Replace its slot,
        // refresh the badge, and only re-render the modal if it is currently
        // showing this scope (a background push for another scope must not
        // yank the view the user is looking at).
        state.scopeLedgers.set(scopeKeyString(msg.scope), [...msg.entries]);
        updateSessionBar();
        const shown = workshopScope();
        if (state.diffModal && shown && scopeKeyString(shown) === scopeKeyString(msg.scope)) {
          state.diffModal.setEdits(msg.entries);
        }
        break;
      }
      case "session_truncated": {
        const anchor = !virtualizer.isNearBottom() ? virtualizer.captureAnchor() : null;
        if (msg.sessionId !== state.sessionId) break;
        if (pendingHistory) historyFeedback.clear();
        pendingHistory = null; thread.removeAttribute("aria-busy");
        if (msg.page) { historyPage = msg.page; }
        state.messages = [...msg.messages];
        state.edits = [...msg.edits];
        // The array was replaced with fresh objects. If a turn is in flight
        // (mid-turn squash emits this), rebind the streaming pointer to the new
        // element by id, else finalizeAssistantTurn would set "complete" on the
        // orphaned old object and the live message stays "streaming" (no actions).
        if (state.streamingAssistant && state.currentAssistantMessage) {
          const reboundId = state.currentAssistantMessage.id;
          const rebound = state.messages.find((m) => m.id === reboundId && m.role === "assistant");
          if (rebound && rebound.role === "assistant") state.currentAssistantMessage = rebound;
          else { state.streamingAssistant.destroy(); state.streamingAssistant = null; state.currentAssistantMessage = null; }
        }
        rerenderThread();
        if (anchor) virtualizer.restoreAnchor(anchor);
        updateSessionBar();
        updateComposer();
        if (state.characterId) sendBackend({ type: "list_character_edits", characterId: state.characterId });
        break;
      }
      case "chats_pushed":
        dlog("chats_pushed received", { msgCharacterId: msg.characterId, stateCharacterId: state.characterId, pinnedChatId: msg.pinnedChatId, chatCount: msg.chats.length, applies: state.characterId === msg.characterId });
        if (state.characterId === msg.characterId) {
          state.chatsForCharacter = [...msg.chats];
          state.pinnedChatId = msg.pinnedChatId;
          setChatPinned(msg.pinnedChatId !== null);
          if (state.autoPinNeeded && msg.pinnedChatId === null && msg.chats.length > 0) {
            state.autoPinNeeded = false;
            const newestId = msg.chats[0]!.id;
            if (state.sessionId) sendBackend({ type: "set_pinned_chat", sessionId: state.sessionId, chatId: newestId });
            else state.pendingPinChatId = newestId;
          }
          for (const h of pushChatsListeners.handlers) h();
        }
        break;
      case "pinned_chat_set":
        dlog("pinned_chat_set received", { sessionId: msg.sessionId, chatId: msg.chatId, stateSessionId: state.sessionId, stateCharacterId: state.characterId });
        // Gate on session match, a stale message from another session would otherwise light the pin icon falsely.
        if (msg.sessionId === state.sessionId) {
          state.pinnedChatId = msg.chatId;
          setChatPinned(msg.chatId !== null);
          sendBackend({ type: "list_chats", characterId: state.characterId, sessionId: msg.sessionId });
        }
        break;
      case "focus_set":
        // Authoritative focus state from the backend (it owns the switch). The
        // thread is preserved; only the focus marker, pin, and per-character
        // lists refresh.
        if (msg.sessionId === state.sessionId) {
          const changed = msg.characterId !== state.characterId;
          state.characterId = msg.characterId;
          state.characterName = msg.characterName;
          renderCharOptions();
          updateComposer();
          updateSessionBar();
          // A real switch refreshes the chat list. The backend may preserve a
          // group-chat pin when the new focus is another member.
          if (changed) {
            state.pinnedChatId = msg.pinnedChatId;
            state.chatsForCharacter = [];
            state.autoPinNeeded = msg.characterId !== null && msg.pinnedChatId === null;
            setChatPinned(msg.pinnedChatId !== null);
            if (msg.characterId) {
              sendBackend({ type: "list_character_edits", characterId: msg.characterId });
              sendBackend({ type: "list_chats", characterId: msg.characterId, sessionId: msg.sessionId });
            } else {
              // No-character focus: refresh the Lumiverse-scope workshop view.
              sendBackend({ type: "list_characters_storage" });
            }
          }
        }
        break;
      case "focus_rejected":
        // The backend refused the switch (generation in flight, character gone).
        // Non-destructive: snap the combo back to the real focus and surface a
        // status line. Never touch the streaming bubble / composer-generating state.
        if (msg.sessionId === state.sessionId) {
          renderCharOptions();
          composerStatus.textContent = msg.reason;
          composerStatus.classList.add("is-error");
        }
        break;
      case "settings_saved": {
        const listener = settingsSaveListeners.get(msg.requestId);
        settingsSaveListeners.delete(msg.requestId); listener?.(msg.error);
        break;
      }
      case "settings_pushed": {
        const priorReasoningDisplay = state.settings?.reasoningDisplay ?? "combined";
        state.settings = {
          persona: msg.persona,
          systemPromptOverride: msg.systemPromptOverride,
          defaultPersona: msg.defaultPersona,
          defaultSystemPromptBody: msg.defaultSystemPromptBody,
          samplers: msg.samplers,
          jailbreak: msg.jailbreak,
          jailbreakPlacement: msg.jailbreakPlacement,
          workspaceCapBytes: msg.workspaceCapBytes,
          workspaceCapDefaultBytes: msg.workspaceCapDefaultBytes,
          workspaceFileCapBytes: msg.workspaceFileCapBytes,
          toolOutputCapTokens: msg.toolOutputCapTokens,
          toolOutputCapDefaultTokens: msg.toolOutputCapDefaultTokens,
          cacheMode: msg.cacheMode,
          parallelToolCalls: msg.parallelToolCalls,
          autoCompaction: msg.autoCompaction ?? true,
          tpmLimit: msg.tpmLimit,
          rpmLimit: msg.rpmLimit,
          autoRetries: msg.autoRetries,
          debugLogging: msg.debugLogging,
          requireChangeApproval: msg.requireChangeApproval,
          ...(msg.reasoningEffort !== undefined ? { reasoningEffort: msg.reasoningEffort } : {}),
          ...(msg.reasoningDisplay !== undefined ? { reasoningDisplay: msg.reasoningDisplay } : {}),
          ...(msg.askMaxQuestions !== undefined ? { askMaxQuestions: msg.askMaxQuestions } : {}),
          ...(msg.askMaxOptions !== undefined ? { askMaxOptions: msg.askMaxOptions } : {}),
          ...(msg.askHeaderMaxChars !== undefined ? { askHeaderMaxChars: msg.askHeaderMaxChars } : {}),
          ...(msg.askTimeoutMinutes !== undefined ? { askTimeoutMinutes: msg.askTimeoutMinutes } : {}),
          ...(msg.spendCapTokens !== undefined ? { spendCapTokens: msg.spendCapTokens } : {}),
          ...(msg.hooks !== undefined ? { hooks: msg.hooks } : {}),
        };
        for (const h of settingsListeners.handlers) h();
        if ((state.settings.reasoningDisplay ?? "combined") !== priorReasoningDisplay) refreshRenderedMessages();
        updateCompactButton();
        break;
      }
      case "session_mode_set":
        if (msg.sessionId !== state.sessionId) break;
        state.sessionMode = msg.mode;
        updatePlanButton();
        break;
      case "subagent_event": {
        if (msg.sessionId !== state.sessionId) break;
        const a = state.currentAssistantMessage;
        if (!a) break;
        const block = a.blocks.find((b): b is Extract<typeof b, { type: "tool" }> => b.type === "tool" && b.call_id === msg.callId);
        if (!block) break;
        const subcalls = block.subcalls ?? (block.subcalls = []);
        const ev = msg.event;
        if (ev.type === "tool_started") { subcalls.push({ id: ev.id, name: ev.name, summary: ev.summary }); if (subcalls.length > 200) subcalls.splice(0, subcalls.length - 200); }
        else if (ev.type === "tool_finished") { const rec = subcalls.find((c) => c.id === ev.id); if (rec) rec.ok = ev.ok; }
        state.streamingAssistant?.subagentProgress(msg.callId, subcalls);
        break;
      }
      case "phoneline_pairings_pushed":
        for (const h of pairingsListeners.handlers) h(msg.pairings);
        break;
      case "ui_prefs_pushed":
        // Apply the stored selection once it arrives from the backend.
        // renderConnOptions has its own current-value / default fallback,
        // so if connections were already pushed we just re-render to pick up
        // the resolved id without churning the dropdown.
        tutorialSeen = msg.tutorialSeen;
        updateTourChip();
        tutorialDone = msg.tutorialDone;
        updateMeetBanner();
        // Update/first-run greeting, at most once ever: the flag persists
        // regardless of what they answer. Deliberately not gated on
        // tutorialSeen, existing testers would otherwise never see it.
        if (!msg.meetPromptShown && !meetPromptFired) {
          meetPromptFired = true;
          sendBackend({ type: "update_ui_prefs", connectionId: msg.connectionId, lastSessionId: msg.lastSessionId, meetPromptShown: true });
          openMeetMouseyModal();
        }
        // Death survives refresh: the pool is already on the floor, no boom.
        if (msg.mouseyDead && !mouseyDead) enterDeadState(false);
        state.connectionId = msg.connectionId;
        if (state.connections.length > 0) renderConnOptions();
        // Restore the last-open session if the user doesn't already have one
        // mounted. If the session file is gone the backend will log a warning
        // and we stay in fresh state.
        if (msg.lastSessionId && !state.sessionId && !state.startingSession) {
          sendBackend({ type: "load_session", sessionId: msg.lastSessionId });
        }
        break;
      case "workspace_response":
        state.workspacePanel?.receive(msg);
        break;
      case "ws_changed":
        state.workspacePanel?.onChanged();
        break;
      case "ws_image_ready":
        void import("./image-cache").then((m) => m.resolveImage(msg.path, `data:${msg.mimeType};base64,${msg.dataBase64}`));
        break;
      case "ws_image_error":
        void import("./image-cache").then((m) => m.failImage(msg.path));
        break;
      case "ws_upload_complete": {
        workspaceUploads.complete(msg.transferId, msg.error);
        break;
      }
      case "ws_error":
        state.workspacePanel?.onError(msg.error);
        break;
      case "context_usage":
        if (msg.sessionId === state.sessionId) {
          state.contextPromptTokens = msg.promptTokens;
          state.contextTokens = msg.contextTokens;
          updateCompactButton();
        }
        break;
      case "compaction_started":
        if (msg.sessionId === state.sessionId) {
          state.compacting = true;
          updateCompactButton();
          updateComposer();
        }
        break;
      case "compaction_completed":
        if (msg.sessionId === state.sessionId) {
          state.compacting = false;
          state.contextPromptTokens = msg.promptTokens;
          state.contextTokens = msg.contextTokens;
          updateCompactButton();
          // Reload the session so the user sees the inline compaction marker
          // that the backend appended.
          sendBackend({ type: "load_session", sessionId: msg.sessionId });
        }
        break;
      case "characters_storage_pushed": {
        // Scope list for the workshop combo only. The badge is NOT touched
        // here: it is a pure projection of scopeLedgers, refreshed by the
        // authoritative scope_edits_pushed the backend sends alongside this.
        state.scopeStorage = msg.entries;
        state.diffModal?.setScopes(buildScopeOptions());
        // No-character badge is derived from scopeStorage, so refresh it when
        // the list lands. (With a character it reads scopeLedgers; harmless.)
        updateSessionBar();
        break;
      }
      case "frontend_rpc_request": {
        // Backend asked us to do something only the browser can (currently:
        // run Chrome's on-device Translator API). Dispatch by op, post the
        // result (or error) back via frontend_rpc_response.
        void (async () => {
          try {
            let result: unknown;
            if (msg.op === "translate_batch") {
              const { handleTranslateBatch } = await import("./translator-bridge");
              result = await handleTranslateBatch(msg.args);
            } else if (msg.op === "ask_user_question") {
              const { showAskUserQuestion } = await import("./ask-user-modal");
              const controller = new AbortController();
              frontendRequests.set(msg.rpcId, controller);
              // Keepalive every 20s of activity so a slow typist never hits the backend timeout.
              let lastKeepalive = 0;
              const onActivity = (): void => {
                const now = Date.now();
                if (now - lastKeepalive < 20_000) return;
                lastKeepalive = now;
                sendBackend({ type: "frontend_rpc_keepalive", rpcId: msg.rpcId });
              };
              let askResult: import("./ask-user-modal").AskUserResult;
              try { askResult = await showAskUserQuestion(msg.args as Parameters<typeof showAskUserQuestion>[0], { signal: controller.signal, onActivity }); }
              finally { frontendRequests.delete(msg.rpcId); }
              if (askResult.cancelled && askResult.draft && textarea.value.trim().length === 0) {
                // The typed answer survives as a composer draft instead of vanishing.
                setComposerText(askResult.draft);
                updateComposer();
              }
              if (controller.signal.aborted) return;
              result = { cancelled: askResult.cancelled, answers: askResult.answers, notes: askResult.notes };
            } else if (msg.op === "image_resize") {
              const { resizeBase64 } = await import("./image-resize");
              const a = msg.args as { data: string; mime_type: string };
              result = await resizeBase64(a.data, a.mime_type);
            } else if (msg.op === "approve_change") {
              result = await changeApprovals.show(msg.rpcId, msg.args as ChangeApprovalRequestWire);
            } else if (msg.op === 'ui_capture') {
              const { captureUi } = await import('./capture');
              const controller = new AbortController();
              frontendRequests.set(msg.rpcId, controller);
              try { result = await captureUi(msg.args as import('./capture').UiCaptureInput, controller.signal); }
              finally { frontendRequests.delete(msg.rpcId); }
            } else if (msg.op === "theme_workbench") {
              const { handleThemeWorkbench } = await import("./theme-bridge");
              const controller = new AbortController();
              frontendRequests.set(msg.rpcId, controller);
              try { result = await handleThemeWorkbench(ctx, msg.args, controller.signal); }
              finally { frontendRequests.delete(msg.rpcId); }
            } else {
              sendBackend({ type: "frontend_rpc_response", rpcId: msg.rpcId, error: `unknown rpc op '${msg.op}'` });
              return;
            }
            sendBackend({ type: "frontend_rpc_response", rpcId: msg.rpcId, result });
          } catch (err) {
            sendBackend({ type: "frontend_rpc_response", rpcId: msg.rpcId, error: (err as Error).message });
          }
        })();
        break;
      }
      case "frontend_rpc_cancel":
        frontendRequests.get(msg.rpcId)?.abort(new Error(msg.reason));
        frontendRequests.delete(msg.rpcId);
        changeApprovals.cancel(msg.rpcId, msg.reason);
        break;
      case "scope_squashed": {
        // The scope's ledger was cleared. Drop its cached slot; if the combo
        // was focused on it, fall back to the active scope.
        const key = scopeKeyString(msg.scope);
        state.scopeLedgers.set(key, []);
        if (state.workshopFocusScope && scopeKeyString(state.workshopFocusScope) === key) {
          state.workshopFocusScope = null;
        }
        if (activeScope() && scopeKeyString(activeScope()!) === key) {
          // Only THIS scope's ledger was cleared. state.edits is the cross-scope
          // session mirror, so mark reverted only entries filed under this scope,
          // not every edit (which would falsely zero other scopes' live counts).
          state.edits = state.edits.map((e) => scopeKeyString(e.scope) === key ? { ...e, reverted: true } : e);
          rerenderThread();
        }
        updateSessionBar();
        if (state.diffModal) state.diffModal.setEdits(scopeEntries(workshopScope()));
        break;
      }
    }
  });

  render();
  refreshLists();

  const adoptActiveChat = (): void => {
    // Don't fight a restored / loaded session: if the user has one open, its
    // character is the source of truth even when the host navigates to a chat
    // for a different character.
    if (state.sessionId || state.startingSession) return;
    const active = ctx.getActiveChat();
    if (!active.characterId) return;
    if (state.characterId === active.characterId) return;
    state.characterId = active.characterId;
    charCombo.setValue(active.characterId, true);
    updateSessionBar();
    updateComposer();
    sendBackend({ type: "list_character_edits", characterId: active.characterId });
  };
  adoptActiveChat();
  const offChatSwitched = ctx.events.on("CHAT_SWITCHED", () => adoptActiveChat());

  thread.addEventListener("scroll", onHistoryScroll, { passive: true });

  const probeSession = () => {
    if (!document.hidden && state.sessionId && !sessionSync.requestId) sendBackend({ type: "probe_session", sessionId: state.sessionId });
  };
  const off = tab.onActivate(() => {
    virtualizer.refresh();
    refreshLists();
    adoptActiveChat();
    if (state.sessionId) probeSession();
    else if (state.characterId) sendBackend({ type: "list_character_edits", characterId: state.characterId });
  });

  const resumeSync = () => {
    if (!document.hidden) virtualizer.refresh();
    probeSession();
  };
  const refreshThread = () => virtualizer.refresh();
  window.addEventListener("focus", refreshThread);
  document.addEventListener("visibilitychange", resumeSync);
  window.addEventListener("online", resumeSync);
  const recoveryTimer = setInterval(probeSession, 15000);

  return () => {
    textareaObserver.disconnect();
    cancelAnimationFrame(textareaResizeFrame);
    mouseyObserver.disconnect();
    window.removeEventListener("resize", detectMouseyOverlap);
    mouseyImg.removeEventListener("load", detectMouseyOverlap);
    if (mouseyOverlapRaf !== null) cancelAnimationFrame(mouseyOverlapRaf);
    clearInterval(recoveryTimer);

    cancelAnimationFrame(historyScrollFrame);
    cancelAnimationFrame(historyRestoreFrame);
    thread.removeEventListener("scroll", onHistoryScroll);
    document.removeEventListener("visibilitychange", resumeSync);
    window.removeEventListener("focus", refreshThread);
    window.removeEventListener("online", resumeSync);
    state.streamingAssistant?.destroy();
    historyFeedback.destroy();
    commandFeedback.destroy();
    state.workspacePanel?.destroy();
    messageReader.destroy();
    virtualizer.destroy();
    off();
    workspaceUploads.dispose();
    offBackendMessages();
    for (const controller of frontendRequests.values()) controller.abort();
    frontendRequests.clear();
    offChatSwitched();
    tutorial.close();
    changeApprovals.destroy();
    charCombo.destroy();
    removeStyle();
    tab.destroy();
  };
}
