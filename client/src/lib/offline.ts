import { openDB } from "idb";
import type { LedgerEntry } from "@shared/ledger";

export type QueuedMutation = {
  id: string;
  entity: "ledger_entry";
  payload: LedgerEntry;
  queued_at: number;
};

const DB_NAME = "vellum-tides-cache";
const DEVICE_KEY = "vellum-tides-device-id";

const dbPromise = openDB(DB_NAME, 1, {
  upgrade(db) {
    if (!db.objectStoreNames.contains("entries")) {
      db.createObjectStore("entries", { keyPath: "id" });
    }
    if (!db.objectStoreNames.contains("mutations")) {
      db.createObjectStore("mutations", { keyPath: "id" });
    }
  },
});

export function getDeviceId() {
  const current = localStorage.getItem(DEVICE_KEY);
  if (current) return current;
  const next = crypto.randomUUID();
  localStorage.setItem(DEVICE_KEY, next);
  return next;
}

export async function cacheEntries(entries: LedgerEntry[], replaceHouseholdId?: string) {
  const db = await dbPromise;
  const tx = db.transaction("entries", "readwrite");
  if (replaceHouseholdId) {
    // 雲端完整讀回時先清掉舊快取，避免他機已收起的帳頁在離線時復現。
    const old = (await tx.store.getAll()) as LedgerEntry[];
    await Promise.all(old.filter(entry => entry.household_id === replaceHouseholdId).map(entry => tx.store.delete(entry.id)));
  }
  await Promise.all(entries.map(entry => tx.store.put(entry)));
  await tx.done;
}

export async function loadCachedEntries(householdId: string) {
  const db = await dbPromise;
  const all = (await db.getAll("entries")) as LedgerEntry[];
  return all.filter(entry => entry.household_id === householdId && !entry.deleted_at);
}

export async function queueLedgerMutation(payload: LedgerEntry) {
  const db = await dbPromise;
  const mutation: QueuedMutation = {
    id: `${payload.id}:${payload.updated_at_ms}:${payload.device_id}`,
    entity: "ledger_entry",
    payload,
    queued_at: Date.now(),
  };
  await Promise.all([db.put("entries", payload), db.put("mutations", mutation)]);
}

export async function pendingLedgerMutations() {
  const db = await dbPromise;
  return (await db.getAll("mutations")) as QueuedMutation[];
}

export async function acknowledgeLedgerMutation(id: string) {
  const db = await dbPromise;
  await db.delete("mutations", id);
}

export async function pendingMutationCount() {
  const db = await dbPromise;
  return db.count("mutations");
}

/** 將尚未上傳的變更疊回清單，避免重新讀取後暫時消失。 */
export async function withPending(entries: LedgerEntry[], householdId: string) {
  const byId = new Map(entries.map(entry => [entry.id, entry]));
  const queued = (await pendingLedgerMutations()).sort((a, b) => a.queued_at - b.queued_at);
  for (const { payload } of queued) {
    if (payload.household_id !== householdId) continue;
    if (payload.deleted_at) byId.delete(payload.id);
    else byId.set(payload.id, payload);
  }
  return Array.from(byId.values()).sort((a, b) => b.occurred_on.localeCompare(a.occurred_on) || b.updated_at_ms - a.updated_at_ms);
}

export function rememberHousehold(userId: string, householdId: string) {
  localStorage.setItem(`vellum-tides:household:${userId}`, householdId);
}

export function recallHousehold(userId: string) {
  return localStorage.getItem(`vellum-tides:household:${userId}`) ?? "";
}
