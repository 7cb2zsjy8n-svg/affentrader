"use client";
import { create } from "zustand";
import { validAlpacaCredentials, type AlpacaCredentials } from "@/lib/market/alpaca";
export type AlpacaStatus = "disconnected" | "connecting" | "authenticated" | "reconnecting" | "error";
/** `session`: keys typed into this tab, streamed directly from Alpaca. `server`: deployment keys, polled through this app's server. */
export type AlpacaSource = "session" | "server";
// Credentials deliberately live outside Zustand state, persistence, workspace exports and window sync.
let credentials: AlpacaCredentials | null = null;
// An explicit disconnect keeps this tab offline until reload, even when the deployment offers server keys.
let serverDeclined = false;
interface AlpacaState { epoch: number; enabled: boolean; open: boolean; status: AlpacaStatus; message: string; symbols: string[]; omitted: string[];
  source: AlpacaSource | null;
  /** Whether the deployment has Alpaca keys configured; `null` until the server answered. */
  server: boolean | null;
  connect(value: AlpacaCredentials): void; connectServer(): void; disconnect(): void; reconnect(): void;
}
export const useAlpacaStore = create<AlpacaState>((set, get) => ({
  epoch: 0, enabled: false, open: false, status: "disconnected", message: "", symbols: [], omitted: [], source: null, server: null,
  connect(value) {
    if (!validAlpacaCredentials(value)) throw new Error("Enter a valid Alpaca API key and secret.");
    credentials = { key: value.key, secret: value.secret };
    set({ enabled: true, source: "session", epoch: get().epoch + 1, status: "connecting", message: "", symbols: [], omitted: [] });
  },
  connectServer() {
    if (!get().server) throw new Error("This server has no Alpaca credentials configured.");
    credentials = null; serverDeclined = false;
    set({ enabled: true, source: "server", epoch: get().epoch + 1, status: "connecting", message: "", symbols: [], omitted: [] });
  },
  disconnect() {
    if (get().enabled) serverDeclined = true;
    credentials = null; set({ enabled: false, source: null, epoch: get().epoch + 1, status: "disconnected", message: "", symbols: [], omitted: [] });
  },
  reconnect() { if (credentials || get().source === "server") set({ epoch: get().epoch + 1, status: "connecting", message: "" }); },
}));
/** Session credentials for the direct browser stream. */
export function alpacaCredentials(): AlpacaCredentials {
  if (!credentials) throw new Error("Connect Alpaca in Market data connections. Credentials are required after every reload.");
  return { ...credentials };
}
/** Body fields for `/api/alpaca` and `/api/options-flow`: session keys, or nothing so the server uses its own. */
export function alpacaRequestAuth(): { credentials?: AlpacaCredentials } {
  const state = useAlpacaStore.getState();
  if (state.enabled && state.source === "server") return {};
  return { credentials: alpacaCredentials() };
}
let probe: Promise<void> | null = null;
/**
 * Asks once per page whether the deployment provides Alpaca keys and, if so, connects this tab with them unless the
 * user already connected or explicitly disconnected.
 */
export function probeAlpacaServer(fetcher: typeof fetch = fetch): Promise<void> {
  probe ??= (async () => {
    let server = false;
    try {
      const response = await fetcher("/api/alpaca", { cache: "no-store", signal: AbortSignal.timeout(10_000) });
      server = response.ok && (await response.json() as { server?: unknown }).server === true;
    } catch { /* Treated as unavailable; session keys still work. */ }
    useAlpacaStore.setState({ server });
    const state = useAlpacaStore.getState();
    if (server && !state.enabled && !serverDeclined) state.connectServer();
  })();
  return probe;
}
/** Test hook: forget the page-level probe and an explicit disconnect. */
export function resetAlpacaServerProbe() { probe = null; serverDeclined = false; }
