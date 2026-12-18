import { browser } from "$app/environment";
import {
fetchSubscription,
parseSubscriptionBody,
parseSubscriptionResponse,
decryptMiftahConfig,
flagFor,
stripLeadingFlag,
formatBytes,
formatExpires,
tcpPingHost,
proxyGetPing,
type ImportResult,
type StagedSubscriptionResponse,
type SubscriptionRefreshSchedule,
type VlessServer,
} from "$lib/api";
import { settings, type PingMethod } from "$lib/settings.svelte";
import { isRemoteSource } from "$lib/subscription-json";
import {
isRemoteConfiguration,
mergeManualConfigurations,
} from "$lib/manual-configurations";
import {
compileFieldDraft,
type LocationEditDraft,
} from "$lib/location-draft";
import { transportSummary } from "$lib/server-label";
import {
resolveSelection,
serverKey,
type SelectionIdentity,
} from "$lib/subscription-selection";
import {
nextFutureRefresh,
nextRefreshBatch,
} from "$lib/subscription-refresh";
import { runPingsInParallel } from "$lib/ping-scheduler";
import {
locationKey,
migrateLocationKeys,
selectedLocationSignature,
} from "$lib/location-identity";
import { hasTraffic, trafficPercent } from "$lib/traffic";
import { measureLocationPing } from "$lib/location-ping";
import {
hiddenCount as countHidden,
locationActions as menuForLocation,
orderLocations,
type LocationAction,
} from "$lib/location-actions";
export { transportSummary } from "$lib/server-label";

export type PingState = number | "pinging" | "timeout";

export interface ServerEntry {
id: string;
flag: string;
name: string;
transport: string;
raw: VlessServer;
editDraft: LocationEditDraft | null;
}

export interface Subscription {
id: string;
name: string;
description: string | null;
url: string;
importedAt: string;
updateIntervalHours: number | null;
usedBytes: number;
totalBytes: number;
expiresAtUnix: number | null;
supportUrl: string | null;
webPageUrl: string | null;
sourceJson: string | null;
jsonEdited: boolean;
servers: ServerEntry[];
collapsed: boolean;
pinned: boolean;
hiddenKeys?: string[];
pinnedLocations?: Record<string, number>;
lastError?: string | null;
refreshing?: boolean;
}

interface Persisted {
subs: Subscription[];
selectedServerId: string | null;
selectedKey: string | null;
selectedSubId: string | null;
selectedLabel: string | null;
}

const KEY = "varmlen.subs";

export const NO_LOCATIONS_ERROR = "subscription returned no locations";

function describeError(e: unknown, url: string): string {
const raw =
e instanceof Error ? e.message : typeof e === "string" ? e : JSON.stringify(e);
const text = (raw || "unknown error").replace(url, "<subscription>").trim();
return text.length > 180 ? `${text.slice(0, 177)}...` : text;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function migrateIds(subs: Subscription[]): {
subs: Subscription[];
remapped: Record<string, string>;
} {
const remapped: Record<string, string> = {};

for (const sub of subs) {
sub.servers = sub.servers.filter(
(srv) => srv.raw?.host !== "balancer.host",
);

for (const srv of sub.servers) {  
  if (!srv.id || !UUID_RE.test(srv.id)) {  
    const fresh = crypto.randomUUID();  
    remapped[srv.id ?? ""] = fresh;  
    srv.id = fresh;  
  }  

  delete (srv as unknown as Record<string, unknown>).pingMs;  
  delete (srv as unknown as Record<string, unknown>).pinging;  

  srv.name = stripLeadingFlag(srv.name);  

  if (srv.raw?.label) srv.flag = flagFor(srv.raw.label);  

  if (srv.raw && srv.raw.source_json === undefined) {  
    srv.raw.source_json = null;  
  }  
  if (srv.raw && srv.raw.raw_outbound === undefined) {  
    srv.raw.raw_outbound = null;  
  }  
  if (srv.raw && srv.raw.raw_profile === undefined) {  
    srv.raw.raw_profile = null;  
  }  
  if (srv.editDraft === undefined) srv.editDraft = null;  
}  

migrateLocationKeys(sub);  

if (sub.description === undefined) sub.description = null;  
if (sub.webPageUrl === undefined) sub.webPageUrl = null;  
if (sub.sourceJson === undefined) sub.sourceJson = null;  
if (sub.jsonEdited === undefined) sub.jsonEdited = false;  
if (sub.pinned === undefined) sub.pinned = false;  
if (sub.refreshing) sub.refreshing = false;

}

return { subs: mergeManualConfigurations(subs), remapped };
}

function load(): Persisted {
const empty: Persisted = {
subs: [],
selectedServerId: null,
selectedKey: null,
selectedSubId: null,
selectedLabel: null,
};

if (!browser) return empty;

try {
const raw = localStorage.getItem(KEY);
if (!raw) return empty;

const parsed = JSON.parse(raw) as Partial<Persisted>;  
const rawSubs = Array.isArray(parsed.subs) ? parsed.subs : [];  
const { subs, remapped } = migrateIds(rawSubs);  

let selected: string | null =  
  typeof parsed.selectedServerId === "string"  
    ? parsed.selectedServerId  
    : null;  

if (selected && remapped[selected]) selected = remapped[selected];  

if (  
  selected &&  
  !subs.some((s) => s.servers.some((sv) => sv.id === selected))  
) {  
  selected = null;  
}  

return {  
  subs,  
  selectedServerId: selected,  
  selectedKey:  
    typeof parsed.selectedKey === "string" ? parsed.selectedKey : null,  
  selectedSubId:  
    typeof parsed.selectedSubId === "string" ? parsed.selectedSubId : null,  
  selectedLabel:  
    typeof parsed.selectedLabel === "string" ? parsed.selectedLabel : null,  
};

} catch {
return empty;
}
}

function toServerEntry(s: VlessServer): ServerEntry {
return {
id: crypto.randomUUID(),
flag: flagFor(s.label),
name: stripLeadingFlag(s.label),
transport: transportSummary(s),
raw: s,
editDraft: null,
};
}

function deriveSubName(result: ImportResult): string | null {
return result.meta.title?.trim() || null;
}

const _initialSubs = load();

class SubsStore {
list = $state<Subscription[]>(_initialSubs.subs);
selectedServerId = $state<string | null>(_initialSubs.selectedServerId);
selectedKey = $state<string | null>(_initialSubs.selectedKey);
selectedSubId = $state<string | null>(_initialSubs.selectedSubId);
selectedLabel = $state<string | null>(_initialSubs.selectedLabel);
selectionLost = $state(false);
importing = $state(false);
providerRefreshRevision = $state(0);

private autoRefreshStarted = false;
private autoRefreshTimer: ReturnType<typeof setTimeout> | null = null;
private persistedJsonRehydrated = false;

constructor() {
this.reconcileSelection();
}

private persist(): void {
if (!browser) return;

localStorage.setItem(  
  KEY,  
  JSON.stringify({  
    subs: this.list,  
    selectedServerId: this.selectedServerId,  
    selectedKey: this.selectedKey,  
    selectedSubId: this.selectedSubId,  
    selectedLabel: this.selectedLabel,  
  }),  
);  

this.rescheduleAutoRefresh();

}

get selectedLocation(): string | null {
return selectedLocationSignature({
subId: this.selectedSubId,
key: this.selectedKey,
label: this.selectedLabel,
});
}

selectServer(id: string): void {
this.selectedServerId = id;

for (const sub of this.list) {  
  const srv = sub.servers.find((s) => s.id === id);  
  if (!srv) continue;  

  this.selectedKey = serverKey(srv);  
  this.selectedSubId = sub.id;  
  this.selectedLabel = srv.name;  
  this.selectionLost = false;  
  break;  
}  

this.persist();

}

private selectionIdentity(): SelectionIdentity {
return {
serverId: this.selectedServerId,
key: this.selectedKey,
subId: this.selectedSubId,
label: this.selectedLabel,
};
}

reconcileSelection(): void {
const before = this.selectionIdentity();
const resolved = resolveSelection(this.list, before);

this.selectedServerId = resolved.serverId;  
this.selectedKey = resolved.key;  
this.selectedSubId = resolved.subId;  
this.selectedLabel = resolved.label;  
this.selectionLost = resolved.lost;  

if (  
  resolved.serverId !== before.serverId ||  
  resolved.key !== before.key ||  
  resolved.subId !== before.subId ||  
  resolved.label !== before.label ||  
  resolved.lost  
) {  
  this.persist();  
}

}


async selectedServerRaw(): Promise<VlessServer | null> {
  const id = this.selectedServerId;
  if (!id) return null;

  for (const sub of this.list) {
    const srv = sub.servers.find((s) => s.id === id);
    if (!srv) continue;

    const draft = srv.editDraft;
    if (!draft) return srv.raw;

    if (draft.kind === "fields") {
      const compiled = compileFieldDraft(draft, srv.raw);
      if (!compiled.ok) throw new Error(compiled.error);
      return compiled.server;
    }

    const parsed = await parseSubscriptionBody(draft.source);

    if (parsed.length !== 1) {
      throw new Error(
        `location JSON must contain exactly one proxy (found ${parsed.length})`,
      );
    }

    return parsed[0];
  }

  return null;
}

async selectedSubscriptionForExport() {
  const sub = this.list.find(
    (item) => item.id === this.selectedSubId,
  );

  if (!sub) {
    throw new Error("No subscription selected");
  }

  if (sub.servers.length === 0) {
    throw new Error("No servers in subscription");
  }

  const servers = [];

  for (const srv of sub.servers) {
    let raw = srv.raw;

    if (srv.editDraft) {
      if (srv.editDraft.kind === "fields") {
        const compiled = compileFieldDraft(
          srv.editDraft,
          srv.raw,
        );

        if (!compiled.ok) {
          throw new Error(compiled.error);
        }

        raw = compiled.server;
      } else {
        const parsed = await parseSubscriptionBody(
          srv.editDraft.source,
        );

        if (parsed.length !== 1) {
          throw new Error(
            `Invalid edited server: ${srv.name}`,
          );
        }

        raw = parsed[0];
      }
    }

    servers.push({
      id: srv.id,
      flag: srv.flag,
      name: srv.name,
      transport: transportSummary(raw),
      raw,
    });
  }

    return {
    format: "MIFTAH_CONFIG",
    version: 1,
    subscriptionName: sub.name,
    servers,
  };
}

toggleCollapse(subId: string): void {
  const s = this.list.find((x) => x.id === subId);
  if (s) {
    s.collapsed = !s.collapsed;
    this.persist();
  }
}

collapseAll(): void {
  for (const s of this.list) {
    s.collapsed = true;
  }
  this.persist();
}

expandAll(): void {
  for (const s of this.list) {
    s.collapsed = false;
  }
  this.persist();
}

remove(subId: string): void {
this.list = this.list.filter((s) => s.id !== subId);
this.reconcileSelection();
this.prunePings();
this.persist();
}

get ordered(): Subscription[] {
const rank = (sub: Subscription): number =>
sub.pinned ? 0 : this.isManualCard(sub) ? 1 : 2;

return [...this.list].sort((a, b) => rank(a) - rank(b));

}

isManualCard(sub: Subscription): boolean {
return !isRemoteConfiguration(sub.url);
}

visibleLocations(
sub: Subscription,
revealHidden = false,
): ServerEntry[] {
return orderLocations(sub.servers, {
keyOf: (server) => locationKey(server),
hiddenKeys: sub.hiddenKeys ?? [],
pinnedAt: sub.pinnedLocations ?? {},
revealHidden,
pinOrder: settings.pinOrder,
}).visible;
}

hiddenCount(sub: Subscription): number {
return countHidden(
sub.servers,
(server) => locationKey(server),
sub.hiddenKeys ?? [],
);
}

hiddenLocationIds(sub: Subscription): string[] {
const hidden = sub.hiddenKeys ?? [];
if (hidden.length === 0) return [];

return sub.servers  
  .filter((s) => hidden.includes(locationKey(s)))  
  .map((s) => s.id);

}

locationPinnedIds(sub: Subscription): string[] {
const pinned = sub.pinnedLocations ?? {};
if (Object.keys(pinned).length === 0) return [];

return sub.servers  
  .filter((s) => locationKey(s) in pinned)  
  .map((s) => s.id);

}

isLocationHidden(sub: Subscription, server: ServerEntry): boolean {
return (sub.hiddenKeys ?? []).includes(locationKey(server));
}

isLocationPinned(sub: Subscription, server: ServerEntry): boolean {
return locationKey(server) in (sub.pinnedLocations ?? {});
}

locationActionsFor(
sub: Subscription,
server: ServerEntry,
): LocationAction[] {
return menuForLocation({
fromSubscription: !this.isManualCard(sub),
hidden: this.isLocationHidden(sub, server),
pinned: this.isLocationPinned(sub, server),
});
}

toggleHideLocation(subId: string, server: ServerEntry): void {
const key = locationKey(server);

this.list = this.list.map((s) => {  
  if (s.id !== subId) return s;  

  const hidden = s.hiddenKeys ?? [];  

  return {  
    ...s,  
    hiddenKeys: hidden.includes(key)  
      ? hidden.filter((k) => k !== key)  
      : [...hidden, key],  
  };  
});  

this.persist();

}

togglePinLocation(subId: string, server: ServerEntry): void {
const key = locationKey(server);

this.list = this.list.map((s) => {  
  if (s.id !== subId) return s;  

  const pinned = { ...(s.pinnedLocations ?? {}) };  

  if (key in pinned) delete pinned[key];  
  else pinned[key] = Date.now();  

  return { ...s, pinnedLocations: pinned };  
});  

this.persist();

}

deleteLocation(subId: string, serverId: string): void {
const sub = this.list.find((s) => s.id === subId);
if (!sub || !this.isManualCard(sub)) return;

const kept = sub.servers.filter((s) => s.id !== serverId);  

this.list =  
  kept.length === 0  
    ? this.list.filter((s) => s.id !== subId)  
    : this.list.map((s) =>  
        s.id === subId ? { ...s, servers: kept } : s,  
      );  

this.reconcileSelection();  
this.prunePings();  
this.persist();

}

togglePin(subId: string): void {
const willPin = !this.list.find((s) => s.id === subId)?.pinned;

this.list = this.list.map((s) =>  
  s.id === subId ? { ...s, pinned: willPin } : { ...s, pinned: false },  
);  

this.persist();

}

revealedHidden = $state<Set<string>>(new Set());

isRevealed(subId: string): boolean {
return this.revealedHidden.has(subId);
}

toggleRevealed(subId: string): void {
const next = new Set(this.revealedHidden);

if (next.has(subId)) next.delete(subId);  
else next.add(subId);  

this.revealedHidden = next;

}

hasTraffic(sub: Subscription): boolean {
return hasTraffic(sub.usedBytes, sub.totalBytes);
}

trafficPercent(sub: Subscription): number {
return trafficPercent(sub.usedBytes, sub.totalBytes);
}

trafficText(sub: Subscription): string {
const used = formatBytes(sub.usedBytes);

if (sub.totalBytes > 0) {  
  return `${used}/${formatBytes(sub.totalBytes)}`;  
}  

return used;

}

nextAutoName(kind: "Subscription"): string {
  const re = new RegExp(`^${kind} (\\d+)$`);
  let max = 0;

  for (const s of this.list) {
    const m = s.name.match(re);

    if (m) {
      max = Math.max(max, parseInt(m[1], 10));
    }
  }

  return `${kind} ${max + 1}`;
}

expiresText(sub: Subscription): string | null {
return formatExpires(sub.expiresAtUnix);
}
async importFromUrl(url: string): Promise<void> {
const trimmed = url.trim();
if (!trimmed) throw new Error("empty url");

this.importing = true;  

try {  
  const result = await fetchSubscription(  
    trimmed,  
    settings.subscriptionUserAgent,  
  );  

  if (result.servers.length === 0) {  
    throw new Error("no servers found in this subscription");  
  }  

  const servers = result.servers.map(toServerEntry);  
  const totalBytes = result.meta.total_bytes ?? 0;  
  const usedBytes =  
    (result.meta.upload_bytes ?? 0) + (result.meta.download_bytes ?? 0);  

  const isUrl = isRemoteConfiguration(trimmed);  

  const sub: Subscription = {  
    id: crypto.randomUUID(),  
    name:  
      deriveSubName(result) ??  
      (isUrl  
        ? this.nextAutoName("Subscription")  
        : servers.length === 1  
          ? "Configuration"  
          : "Configurations"),  
    description: result.description,  
    url: trimmed,  
    importedAt: new Date().toISOString(),  
    updateIntervalHours: result.meta.update_interval_hours ?? null,  
    usedBytes,  
    totalBytes,  
    expiresAtUnix: result.meta.expires_at_unix,  
    supportUrl: result.meta.support_url,  
    webPageUrl: result.meta.web_page_url,  
    sourceJson: result.source_json,  
    jsonEdited: false,  
    servers,  
    collapsed: false,  
    pinned: false,  
  };  

  this.list = isUrl  
    ? [...this.list, sub]  
    : mergeManualConfigurations([...this.list, sub]);  

  this.reconcileSelection();  
} finally {  
  this.importing = false;  
}

}

/**

- Import an encrypted Miftah configuration.
- The encrypted envelope is decrypted locally using the supplied password.
  */
  
  async importMiftahEnvelope(
    envelope: string,
    password: string,
  ): Promise<void> {
    const encrypted = envelope.trim();

    if (!encrypted) {
      throw new Error("Empty Miftah code");
    }

    if (!password || password.length < 8) {
      throw new Error("Password must be at least 8 characters");
    }

    this.importing = true;

    try {
      const plaintext = await decryptMiftahConfig(
        encrypted,
        password,
      );

      let payload: unknown;

      try {
        payload = JSON.parse(plaintext);
      } catch {
        throw new Error("Invalid Miftah configuration");
      }

      if (
        typeof payload !== "object" ||
        payload === null
      ) {
        throw new Error("Invalid Miftah configuration");
      }

      const data = payload as {
        format?: unknown;
        version?: unknown;
        subscriptionName?: unknown;
        servers?: unknown;
      };

      if (
        data.format !== "MIFTAH_CONFIG" ||
        data.version !== 1 ||
        !Array.isArray(data.servers)
      ) {
        throw new Error("Unsupported Miftah configuration");
      }

      if (
        data.servers.length === 0 ||
        data.servers.length > 500
      ) {
        throw new Error("Invalid number of servers");
      }

      const servers: ServerEntry[] = [];

      for (const item of data.servers) {
        if (
          typeof item !== "object" ||
          item === null
        ) {
          throw new Error("Invalid server entry");
        }

        const entry = item as {
          name?: unknown;
          flag?: unknown;
          transport?: unknown;
          raw?: unknown;
        };

        if (
          typeof entry.raw !== "object" ||
          entry.raw === null
        ) {
          throw new Error("Invalid server configuration");
        }

        const raw = entry.raw as VlessServer;

        if (
          typeof raw.host !== "string" ||
          !raw.host.trim() ||
          typeof raw.port !== "number" ||
          !Number.isInteger(raw.port) ||
          raw.port < 1 ||
          raw.port > 65535 ||
          typeof raw.protocol !== "string"
        ) {
          throw new Error("Invalid server configuration");
        }

        servers.push({
          id: crypto.randomUUID(),
          flag:
            typeof entry.flag === "string"
              ? entry.flag
              : flagFor(raw.label),
          name:
            typeof entry.name === "string"
              ? entry.name
              : stripLeadingFlag(raw.label),
          transport:
            typeof entry.transport === "string"
              ? entry.transport
              : transportSummary(raw),
          raw,
          editDraft: null,
        });
      }

      const sub: Subscription = {
        id: crypto.randomUUID(),
        name:
          typeof data.subscriptionName === "string" &&
          data.subscriptionName.trim()
            ? data.subscriptionName.trim()
            : servers.length === 1
              ? "Miftah Configuration"
              : "Miftah Configurations",
        description: null,
        url: "miftah://local",
        importedAt: new Date().toISOString(),
        updateIntervalHours: null,
        usedBytes: 0,
        totalBytes: 0,
        expiresAtUnix: null,
        supportUrl: null,
        webPageUrl: null,
        sourceJson: null,
        jsonEdited: false,
        servers,
        collapsed: false,
        pinned: false,
      };

      this.list = mergeManualConfigurations([
        ...this.list,
        sub,
      ]);

      this.reconcileSelection();
      this.persist();
    } finally {
      this.importing = false;
    }
  }


async refresh(
subId: string,
reschedule = true,
manual = true,
): Promise<void> {
const idx = this.list.findIndex((s) => s.id === subId);
if (idx < 0) return;

const sub = this.list[idx];  

this.list = this.list.map((s) =>  
  s.id === subId ? { ...s, refreshing: true } : s,  
);  

try {  
  const result = await fetchSubscription(  
    sub.url,  
    settings.subscriptionUserAgent,  
  );  

  if (result.servers.length === 0) {  
    this.list = this.list.map((s) =>  
      s.id === subId  
        ? { ...s, refreshing: false, lastError: NO_LOCATIONS_ERROR }  
        : s,  
    );  
    return;  
  }  

  this.applyProviderResult(subId, result, new Date().toISOString());  
} catch (e) {  
  console.error("refresh failed:", e);  

  this.list = this.list.map((s) =>  
    s.id === subId  
      ? { ...s, refreshing: false, lastError: describeError(e, sub.url) }  
      : s,  
  );  
} finally {  
  if (reschedule) this.rescheduleAutoRefresh();  
}

}

backgroundRefreshSchedules(
userAgent: SubscriptionRefreshSchedule["userAgent"],
now = Date.now(),
): SubscriptionRefreshSchedule[] {
return this.list.flatMap((sub) => {
if (
!isRemoteSource(sub.url) ||
!sub.updateIntervalHours ||
sub.updateIntervalHours <= 0
) {
return [];
}

try {  
    return [{  
      id: sub.id,  
      url: sub.url,  
      userAgent,  
      intervalHours: sub.updateIntervalHours,  
      lastSuccessAt: Date.parse(sub.importedAt),  
      nextUpdateAt: nextFutureRefresh(  
        sub.importedAt,  
        sub.updateIntervalHours,  
        now,  
      ),  
    }];  
  } catch {  
    return [];  
  }  
});

}

async applyStagedRefreshes(
responses: StagedSubscriptionResponse[],
): Promise<void> {
for (const response of responses) {
const sub = this.list.find((item) => item.id === response.id);

if (!sub || response.refreshedAt <= Date.parse(sub.importedAt)) {  
    continue;  
  }  

  try {  
    const result = await parseSubscriptionResponse(  
      response.body,  
      response.headers,  
    );  

    if (result.servers.length === 0) continue;  

    this.applyProviderResult(  
      response.id,  
      result,  
      new Date(response.refreshedAt).toISOString(),  
    );  
  } catch (error) {  
    console.error("staged subscription refresh failed:", error);  
  }  
}

}

private applyProviderResult(
subId: string,
result: ImportResult,
importedAt: string,
): void {
const previous = this.list.find((sub) => sub.id === subId);

if (!previous || result.servers.length === 0) return;  

const totalBytes = result.meta.total_bytes ?? 0;  
const usedBytes =  
  (result.meta.upload_bytes ?? 0) + (result.meta.download_bytes ?? 0);  

const freshServers = result.servers.map(toServerEntry);  

this.list = this.list.map((sub) =>  
  sub.id === subId  
    ? {  
        ...sub,  
        name: result.meta.title ?? sub.name,  
        description: result.description ?? sub.description,  
        servers: freshServers,  
        updateIntervalHours:  
          result.meta.update_interval_hours ?? sub.updateIntervalHours,  
        usedBytes,  
        totalBytes,  
        expiresAtUnix: result.meta.expires_at_unix ?? null,  
        supportUrl: result.meta.support_url,  
        webPageUrl: result.meta.web_page_url,  
        sourceJson: result.source_json,  
        jsonEdited: false,  
        importedAt,  
        refreshing: false,  
        lastError: null,  
      }  
    : sub,  
);  

this.reconcileSelection();  
this.prunePings();  
this.providerRefreshRevision += 1;

}

async updateJson(subId: string, source: string): Promise<void> {
const sub = this.list.find((s) => s.id === subId);

if (!sub) throw new Error("subscription not found");  

const trimmed = source.trim();  

if (!trimmed) throw new Error("empty JSON");  

const result = await fetchSubscription(  
  trimmed,  
  settings.subscriptionUserAgent,  
);  

if (!result.source_json || result.servers.length === 0) {  
  throw new Error("no servers found in the JSON");  
}  

const freshServers = result.servers.map(toServerEntry);  
const remote = isRemoteSource(sub.url);  

this.list = this.list.map((s) =>  
  s.id === subId  
    ? {  
        ...s,  
        url: remote ? s.url : trimmed,  
        sourceJson: result.source_json,  
        jsonEdited: remote,  
        servers: freshServers,  
        importedAt: new Date().toISOString(),  
      }  
    : s,  
);  

this.reconcileSelection();  
this.prunePings();

}

startAutoRefresh(): () => void {
if (this.autoRefreshStarted) {
return () => this.stopAutoRefresh();
}

this.autoRefreshStarted = true;  

if (!this.persistedJsonRehydrated) {  
  this.persistedJsonRehydrated = true;  

  void this.rehydratePersistedJson().finally(() =>  
    this.rescheduleAutoRefresh(),  
  );  
} else {  
  this.rescheduleAutoRefresh();  
}  

return () => this.stopAutoRefresh();

}

stopAutoRefresh(): void {
this.autoRefreshStarted = false;

if (this.autoRefreshTimer !== null) {  
  clearTimeout(this.autoRefreshTimer);  
}  

this.autoRefreshTimer = null;

}

rescheduleAutoRefresh(): void {
if (this.autoRefreshTimer !== null) {
clearTimeout(this.autoRefreshTimer);
}

this.autoRefreshTimer = null;  

if (!this.autoRefreshStarted || !settings.subscriptionAutoUpdate) {  
  return;  
}  

const batch = nextRefreshBatch(  
  this.list.map((sub) => ({  
    id: sub.id,  
    lastSuccessIso: sub.importedAt,  
    intervalHours: sub.updateIntervalHours,  
  })),  
  Date.now(),  
);  

if (!batch) return;  

const maxDelay = 2_147_000_000;  
const delay = Math.min(  
  Math.max(0, batch.at - Date.now()),  
  maxDelay,  
);  

this.autoRefreshTimer = setTimeout(() => {  
  this.autoRefreshTimer = null;  

  if (Date.now() + 1_000 < batch.at) {  
    this.rescheduleAutoRefresh();  
    return;  
  }  

  void this.refreshAutoBatch(batch.ids);  
}, delay);

}

private async refreshAutoBatch(ids: string[]): Promise<void> {
for (const id of ids) {
if (!this.autoRefreshStarted || !settings.subscriptionAutoUpdate) {
break;
}

await this.refresh(id, false, false);  
}  

this.rescheduleAutoRefresh();

}

private async rehydratePersistedJson(): Promise<void> {
const stale = this.list.filter(
(sub) =>
sub.sourceJson &&
!sub.jsonEdited &&
sub.servers.some(
(server) =>
server.raw.source_json == null ||
server.raw.raw_outbound == null,
),
);

let changed = false;  

for (const sub of stale) {  
  if (!sub.sourceJson) continue;  

  try {  
    const parsed = await parseSubscriptionBody(sub.sourceJson);  

    if (parsed.length === 0) continue;  

    this.list = this.list.map((current) =>  
      current.id === sub.id  
        ? { ...current, servers: parsed.map(toServerEntry) }  
        : current,  
    );  

    changed = true;  
  } catch (error) {  
    console.error("cached JSON migration failed:", error);  
  }  
}  

if (changed) {  
  this.reconcileSelection();  
  this.prunePings();  
}

}

rename(subId: string, newName: string): void {
const trimmed = newName.trim();

if (!trimmed) return;  

this.list = this.list.map((s) =>  
  s.id === subId ? { ...s, name: trimmed } : s,  
);  

this.persist();

}

async saveServerDraft(
serverId: string,
draft: LocationEditDraft,
): Promise<ServerEntry> {
let compiled: VlessServer | null = null;

if (draft.kind === "fields") {  
  const current = this.list  
    .flatMap((sub) => sub.servers)  
    .find((server) => server.id === serverId);  

  if (!current) throw new Error("location not found");  

  const result = compileFieldDraft(draft, current.raw);  

  if (result.ok) compiled = result.server;  
} else {  
  const parsed = await parseSubscriptionBody(draft.source);  

  if (parsed.length === 1) {  
    compiled = parsed[0];  
  }  
}  

let updated: ServerEntry | null = null;  

this.list = this.list.map((sub) => ({  
  ...sub,  
  servers: sub.servers.map((current) => {  
    if (current.id !== serverId) return current;  

    const raw = compiled  
      ? { ...compiled, id: current.raw.id }  
      : current.raw;  

    updated = {  
      ...current,  
      flag: flagFor(raw.label),  
      name: stripLeadingFlag(raw.label),  
      transport: transportSummary(raw),  
      raw,  
      editDraft: structuredClone(draft),  
    };  

    return updated;  
  }),  
}));  

if (!updated) throw new Error("location not found");  

if (this.selectedServerId === serverId && compiled) {  
  this.selectedKey = serverKey(updated);  
}  

const { [serverId]: _stalePing, ...remainingPings } = this.pings;  

this.pings = remainingPings;  
this.persist();  

return updated;

}

pings = $state<Record<string, PingState>>({});

private prunePings(): void {
const live = new Set(
this.list.flatMap((s) => s.servers).map((s) => s.id),
);

const pruned: Record<string, PingState> = {};  

for (const id of Object.keys(this.pings)) {  
  if (live.has(id)) {  
    pruned[id] = this.pings[id];  
  }  
}  

this.pings = pruned;

}

async pingServer(
srv: ServerEntry,
method: PingMethod = settings.pingMethod,
): Promise<void> {
this.pings = { ...this.pings, [srv.id]: "pinging" };

try {  
  const rtt = await measureLocationPing(srv.raw, method, {  
    tcpPingHost,  
    proxyGetPing,  
  });  

  this.pings = { ...this.pings, [srv.id]: rtt };  
} catch {  
  this.pings = { ...this.pings, [srv.id]: "timeout" };  
}

}

private async pingMany(servers: ServerEntry[]): Promise<void> {
const method = settings.pingMethod;
const next = { ...this.pings };

for (const s of servers) {  
  next[s.id] = "pinging";  
}  

this.pings = next;  

await runPingsInParallel(  
  servers,  
  (server) => this.pingServer(server, method),  
  settings.pingConcurrency,  
);

}

async pingAll(): Promise<void> {
this.prunePings();
await this.pingMany(this.list.flatMap((s) => s.servers));
}

async pingSub(subId: string): Promise<void> {
const sub = this.list.find((s) => s.id === subId);

if (!sub) return;  

await this.pingMany(sub.servers);

}

isSubPinging(subId: string): boolean {
const sub = this.list.find((s) => s.id === subId);

if (!sub) return false;  

return sub.servers.some(  
  (srv) => this.pings[srv.id] === "pinging",  
);

}
}

export const subs = new SubsStore();
