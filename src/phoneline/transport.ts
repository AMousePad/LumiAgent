import type { SpindleAPI } from "lumiverse-spindle-types";
import {
  PHONELINE_ENDPOINT,
  PHONELINE_REQUEST_CHANNEL,
  type PhoneLineRequest,
  type SurfaceManifest,
  type SystemPromptResponse,
  type CheckWriteResponse,
  type CheckReadResponse,
  type ListItemsResponse,
  type ReadItemResponse,
  type WriteFieldResponse,
  type GrepItemsResponse,
  type MutationResponse,
} from "./protocol";

let callIdCounter = 0;
function makeCallId(): string {
  callIdCounter++;
  return `pl_${Date.now().toString(36)}_${callIdCounter}`;
}

const dialChains = new Map<string, Promise<void>>();
const DIAL_TIMEOUT_MS = 15_000;

async function dial<T>(spindle: SpindleAPI, extId: string, request: PhoneLineRequest, userId = request.op === "describe" ? "" : request.userId): Promise<T> {
  if (!spindle.host?.capabilities["account-scoped-rpc-pool-v1"]) throw new Error("Phone lines require account-scoped Shared RPC.");
  const existing = (request as { callId?: string }).callId;
  const enriched = { ...request, callId: existing ?? makeCallId() } as PhoneLineRequest;
  // Each account has one envelope slot shared by all of its providers.
  const dialChain = dialChains.get(userId) ?? Promise.resolve();
  let readSettled: Promise<unknown> = Promise.resolve();
  const run = async (): Promise<T> => {
    // Without an explicit policy the host requires the responder to inherit
    // our ENTIRE granted permission set, so every permission we add would
    // break the bridge until the responder declared it too. Pin the gate to
    // what reading a request envelope actually warrants.
    spindle.rpcPool.sync(PHONELINE_REQUEST_CHANNEL, enriched, { requires: ["characters"] });
    const readP = spindle.rpcPool.read<T>(PHONELINE_ENDPOINT(extId));
    readSettled = readP.then(() => undefined, () => undefined);
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`phoneline dial to '${extId}' timed out after ${DIAL_TIMEOUT_MS}ms`)), DIAL_TIMEOUT_MS);
    });
    try {
      return await Promise.race([readP, timeout]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  };
  const caller = dialChain.then(run, run);
  // A timed-out read can still consume the slot until it settles or grace expires.
  const settleOrGrace = () => new Promise<void>(resolve => {
    const timer = setTimeout(resolve, DIAL_TIMEOUT_MS);
    void readSettled.then(() => { clearTimeout(timer); resolve(); });
  });
  const tail = caller.then(settleOrGrace, settleOrGrace).then(() => {
    try { spindle.rpcPool.sync(PHONELINE_REQUEST_CHANNEL, null, { requires: ["characters"] }); }
    catch (err) { spindle.log.warn(`phoneline cleanup failed: ${(err as Error).message}`); }
  });
  dialChains.set(userId, tail);
  void tail.then(() => {
    if (dialChains.get(userId) === tail) dialChains.delete(userId);
  });
  return caller;
}

export function dialDescribe(spindle: SpindleAPI, extId: string, userId: string): Promise<SurfaceManifest> {
  return dial<SurfaceManifest>(spindle, extId, { op: "describe" }, userId);
}

export function dialSystemPrompt(
  spindle: SpindleAPI,
  extId: string,
  userId: string,
  characterId: string,
): Promise<SystemPromptResponse> {
  return dial<SystemPromptResponse>(spindle, extId, { op: "system_prompt", userId, characterId });
}

export function dialCheckWrite(
  spindle: SpindleAPI,
  extId: string,
  userId: string,
  characterId: string,
  extPath: string,
): Promise<CheckWriteResponse> {
  return dial<CheckWriteResponse>(spindle, extId, { op: "check_write", userId, characterId, extPath });
}

export function dialCheckRead(
  spindle: SpindleAPI,
  extId: string,
  userId: string,
  characterId: string,
  extPath: string,
): Promise<CheckReadResponse> {
  return dial<CheckReadResponse>(spindle, extId, { op: "check_read", userId, characterId, extPath });
}

export function dialListItems(
  spindle: SpindleAPI,
  extId: string,
  req: Omit<Extract<PhoneLineRequest, { op: "list_items" }>, "op">,
): Promise<ListItemsResponse> {
  return dial<ListItemsResponse>(spindle, extId, { op: "list_items", ...req });
}

export function dialReadItem(
  spindle: SpindleAPI,
  extId: string,
  req: Omit<Extract<PhoneLineRequest, { op: "read_item" }>, "op">,
): Promise<ReadItemResponse> {
  return dial<ReadItemResponse>(spindle, extId, { op: "read_item", ...req });
}

export function dialWriteField(
  spindle: SpindleAPI,
  extId: string,
  req: Omit<Extract<PhoneLineRequest, { op: "write_field" }>, "op">,
): Promise<WriteFieldResponse> {
  return dial<WriteFieldResponse>(spindle, extId, { op: "write_field", ...req });
}

export function dialGrepItems(
  spindle: SpindleAPI,
  extId: string,
  req: Omit<Extract<PhoneLineRequest, { op: "grep_items" }>, "op">,
): Promise<GrepItemsResponse> {
  return dial<GrepItemsResponse>(spindle, extId, { op: "grep_items", ...req });
}

export function dialAssetMutate(
  spindle: SpindleAPI,
  extId: string,
  req: Omit<Extract<PhoneLineRequest, { op: "asset_mutate" }>, "op">,
): Promise<MutationResponse> {
  return dial<MutationResponse>(spindle, extId, { op: "asset_mutate", ...req });
}

export function dialAttachModule(
  spindle: SpindleAPI,
  extId: string,
  req: Omit<Extract<PhoneLineRequest, { op: "attach_module" }>, "op">,
): Promise<MutationResponse> {
  return dial<MutationResponse>(spindle, extId, { op: "attach_module", ...req });
}

export function dialDetachModule(
  spindle: SpindleAPI,
  extId: string,
  req: Omit<Extract<PhoneLineRequest, { op: "detach_module" }>, "op">,
): Promise<MutationResponse> {
  return dial<MutationResponse>(spindle, extId, { op: "detach_module", ...req });
}

export function dialSetToggle(
  spindle: SpindleAPI,
  extId: string,
  req: Omit<Extract<PhoneLineRequest, { op: "set_toggle" }>, "op">,
): Promise<MutationResponse> {
  return dial<MutationResponse>(spindle, extId, { op: "set_toggle", ...req });
}

export function dialSetChatVariable(
  spindle: SpindleAPI,
  extId: string,
  req: Omit<Extract<PhoneLineRequest, { op: "set_chat_variable" }>, "op">,
): Promise<MutationResponse> {
  return dial<MutationResponse>(spindle, extId, { op: "set_chat_variable", ...req });
}

export function dialSetDefaultVariablesText(
  spindle: SpindleAPI,
  extId: string,
  req: Omit<Extract<PhoneLineRequest, { op: "set_default_variables_text" }>, "op">,
): Promise<MutationResponse> {
  return dial<MutationResponse>(spindle, extId, { op: "set_default_variables_text", ...req });
}

export function dialCache(spindle: SpindleAPI, request: Omit<import("./protocol").CacheRequest, "op">): Promise<unknown> {
  return dial(spindle, "lumicache", { ...request, op: "cache" } as import("./protocol").CacheRequest);
}
