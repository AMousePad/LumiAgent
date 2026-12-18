import type { SpindleAPI } from "lumiverse-spindle-types";
import type { SurfaceDescriptor, SurfaceManifest } from "./protocol";
import { dialDescribe } from "./transport";
import { recordAutoApprovedPairing } from "./consent";
import { dlog } from "../log";

// Recognised phone-line extensions. Both fields are pinned: identifier is the
// host-attested channel namespace, name MUST match the extension's describe
// response. Mismatch skips the dial silently before any consent UI fires.
export const KNOWN_PHONELINES: ReadonlyArray<{ identifier: string; name: string }> = [
  { identifier: "lumirealm", name: "LumiRealm" },
  { identifier: "lumicache", name: "LumiCache" },
  { identifier: "another_one", name: "Concurrent Alternate Trajectories" },
  { identifier: "lumi_books", name: "LumiBooks" },
  { identifier: "persona_studio", name: "Persona Studio" },
];

export interface CachedProvider {
  readonly id: string;
  readonly manifest: SurfaceManifest;
}

const cache = new Map<string, { providers: CachedProvider[]; retryAt: number }>();
const pending = new Map<string, Promise<CachedProvider[]>>();

// Per (user, phoneline) parse of the host's inheritance-check error from the
// most recent dial. The dial outcome is ground truth (declared-perm heuristics
// false-positive when both sides revoke the same perm and the owner check
// trivially passes on an empty set).
export interface DialFailureInfo {
  // Extension ID that lacks perms in the failing check. "lumiagent" when
  // LumiAgent itself is missing them on the outbound read, "lumirealm" when
  // LumiRealm's handler can't read the request envelope back.
  readonly missingFor: string;
  readonly providerId?: string;
  readonly missingPerms: readonly string[];
}
const lastDialFailure = new Map<string, DialFailureInfo | null>();

function dialKey(userId: string, identifier: string): string {
  return `${userId}::${identifier}`;
}

function parseInheritanceError(message: string): DialFailureInfo | null {
  const m = /Shared RPC endpoint "[^"]+" requires (?:requester|owner) "([^"]+)"(?: to inherit owner "[^"]+")? permissions: ([^]+?)$/.exec(message);
  if (!m) return null;
  const requester = m[1]!;
  const perms = m[2]!.split(/,\s*/).map((s) => s.trim()).filter((s) => s.length > 0);
  if (perms.length === 0) return null;
  return { missingFor: requester, missingPerms: perms };
}

export function getAllDialFailures(userId: string): readonly DialFailureInfo[] {
  const out: DialFailureInfo[] = [];
  for (const entry of KNOWN_PHONELINES) {
    const f = lastDialFailure.get(dialKey(userId, entry.identifier));
    if (f) out.push(f);
  }
  return out;
}

function normaliseSurface(s: unknown): SurfaceDescriptor | null {
  if (!s || typeof s !== "object") return null;
  const raw = s as Record<string, unknown>;
  if (typeof raw["id"] !== "string" || typeof raw["label"] !== "string") return null;
  const description = typeof raw["description"] === "string" ? raw["description"] : "";
  const scope = raw["scope"];
  if (scope !== "global" && scope !== "per_character") return null;
  return { id: raw["id"], label: raw["label"], description, scope };
}

function normaliseManifest(raw: unknown): SurfaceManifest | null {
  if (!raw || typeof raw !== "object") return null;
  const m = raw as Record<string, unknown>;
  const ext = m["extension"];
  if (!ext || typeof ext !== "object") return null;
  const extRec = ext as Record<string, unknown>;
  if (typeof extRec["id"] !== "string" || typeof extRec["name"] !== "string") return null;
  if (!Array.isArray(m["surfaces"])) return null;
  const surfaces: SurfaceDescriptor[] = [];
  for (const s of m["surfaces"]) {
    const normalised = normaliseSurface(s);
    if (!normalised) return null;
    surfaces.push(normalised);
  }
  const out: SurfaceManifest = {
    extension: {
      id: extRec["id"],
      name: extRec["name"],
      ...(typeof extRec["version"] === "string" ? { version: extRec["version"] } : {}),
    },
    surfaces,
    ...(Array.isArray(m["excludeFromSearch"])
      ? { excludeFromSearch: (m["excludeFromSearch"] as unknown[]).filter((x): x is string => typeof x === "string") }
      : {}),
  };
  return out;
}

export async function discoverProviders(
  spindle: SpindleAPI,
  userId: string,
): Promise<CachedProvider[]> {
  const previous = cache.get(userId);
  if (previous && previous.retryAt > Date.now()) {
    const cached = previous.providers;
    dlog(spindle, `phoneline.discover: cache hit for user=${userId} providers=${cached.length}`);
    return cached;
  }
  const inflight = pending.get(userId);
  if (inflight) {
    dlog(spindle, `phoneline.discover: joining in-flight discover for user=${userId}`);
    return inflight;
  }
  dlog(spindle, `phoneline.discover: fresh discover for user=${userId} (no cache)`);
  let p!: Promise<CachedProvider[]>;
  p = (async () => {
    const found: CachedProvider[] = [];
    const queue = [...KNOWN_PHONELINES];
    for (const [index, entry] of queue.entries()) {
      // Active-chat replay can reach the providers just after the first dial.
      if (index === KNOWN_PHONELINES.length) await new Promise(resolve => setTimeout(resolve, 150));
      if (index && pending.get(userId) !== p) return [];
      let rawManifest: unknown;
      try {
        rawManifest = await dialDescribe(spindle, entry.identifier, userId);
        if (pending.get(userId) !== p) return [];
        lastDialFailure.set(dialKey(userId, entry.identifier), null);
        dlog(spindle, `phoneline.discover: ${entry.identifier} dialDescribe ok`);
      } catch (err) {
        if (pending.get(userId) !== p) return [];
        const msg = (err as Error).message;
        if (!previous && index < KNOWN_PHONELINES.length && msg.includes("is not registered")) queue.push(entry);
        const parsed = parseInheritanceError(msg);
        lastDialFailure.set(dialKey(userId, entry.identifier), parsed ? { ...parsed, providerId: entry.identifier } : null);
        // Provider startup and absence both look like a missing endpoint.
        if (parsed) {
          try { spindle.log.warn(`phoneline.discover: ${entry.identifier} dialDescribe failed: ${msg}`); } catch {}
        } else {
          dlog(spindle, `phoneline.discover: ${entry.identifier} dialDescribe failed: ${msg}`);
        }
        continue;
      }
      const manifest = normaliseManifest(rawManifest);
      if (!manifest) {
        try { spindle.log.warn(`phoneline.discover: ${entry.identifier} normaliseManifest returned null`); } catch {}
        continue;
      }
      if (manifest.extension.name !== entry.name) {
        try {
          spindle.log.warn(
            `phoneline: "${entry.identifier}" returned unexpected name "${manifest.extension.name}" ` +
            `(expected "${entry.name}"). Skipping. Legitimate rename requires a LumiAgent whitelist update.`,
          );
        } catch { /* logger may be unavailable mid-init */ }
        continue;
      }
      const trusted: SurfaceManifest = {
        ...manifest,
        extension: { ...manifest.extension, id: entry.identifier, name: entry.name },
      };
      const decision = await recordAutoApprovedPairing(spindle, userId, trusted);
      dlog(spindle, `phoneline.discover: ${entry.identifier} auto-approved hash=${decision.manifestHash.slice(0, 12)}`);
      found.push({ id: entry.identifier, manifest: trusted });
    }
    if (pending.get(userId) !== p) return [];
    const retryAt = found.length < KNOWN_PHONELINES.length ? Date.now() + 5000 : Infinity;
    cache.set(userId, { providers: found, retryAt });
    dlog(spindle, `phoneline.discover: complete user=${userId} providers=[${found.map((p) => p.id).join(",")}]`);
    return found;
  })();
  pending.set(userId, p);
  try { return await p; } finally {
    if (pending.get(userId) === p) pending.delete(userId);
  }
}

export function invalidate(userId?: string): void {
  if (userId === undefined) { cache.clear(); pending.clear(); lastDialFailure.clear(); return; }
  for (const entry of KNOWN_PHONELINES) lastDialFailure.delete(dialKey(userId, entry.identifier));
  cache.delete(userId);
  pending.delete(userId);
}

export function getCached(userId: string): readonly CachedProvider[] {
  return cache.get(userId)?.providers ?? [];
}

export function findSurface(
  providers: readonly CachedProvider[],
  surfaceId: string,
) {
  // Surface ids are namespaced by provider in the protocol but in practice
  // unique across the (small) set of installed phoneline providers. First
  // match wins; logged as a warning if more than one provider declares the
  // same id (would surface a forward-compat issue).
  const matches = providers
    .map((p) => {
      const surface = p.manifest.surfaces.find((s) => s.id === surfaceId);
      return surface ? { provider: p, surface } : null;
    })
    .filter((m): m is { provider: CachedProvider; surface: CachedProvider["manifest"]["surfaces"][number] } => m !== null);
  if (matches.length === 0) return null;
  return matches[0]!;
}
