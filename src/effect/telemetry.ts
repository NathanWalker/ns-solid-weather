import { Duration, Effect, Logger } from 'effect';

export type TelemetryKind =
  | 'http'
  | 'cache'
  | 'retry'
  | 'interrupt'
  | 'storage'
  | 'concurrency'
  | 'layer'
  | 'error';

export interface TelemetryEntry {
  readonly id: number;
  readonly time: string;
  readonly kind: TelemetryKind;
  readonly badge: string;
  readonly message: string;
  readonly durationMs?: number;
}

export interface TelemetryStats {
  readonly cacheHits: number;
  readonly retries: number;
  readonly interruptions: number;
  readonly httpCalls: number;
  readonly persistedOps: number;
}

export interface TelemetrySnapshot {
  readonly entries: readonly TelemetryEntry[];
  readonly stats: TelemetrySnapshotStats;
}

export type TelemetrySnapshotStats = TelemetryStats;

const MAX_ENTRIES = 28;

const BADGES: Readonly<Record<TelemetryKind, string>> = {
  http: '🌐 HTTP',
  cache: '⚡ CACHE',
  retry: '🔄 RETRY',
  interrupt: '🛑 ABORT',
  storage: '💾 KV',
  concurrency: '🧵 PAR×3',
  layer: '🧩 LAYER',
  error: '⚠️ ERR',
};

let nextId = 1;
let entries: TelemetryEntry[] = [];
let stats: TelemetryStats = {
  cacheHits: 0,
  retries: 0,
  interruptions: 0,
  httpCalls: 0,
  persistedOps: 0,
};

const listeners = new Set<(snapshot: TelemetrySnapshot) => void>();
let notifyScheduled = false;

function formatClock(date: Date): string {
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

export function getTelemetrySnapshot(): TelemetrySnapshot {
  return { entries, stats };
}

function scheduleNotify(): void {
  if (notifyScheduled || listeners.size === 0) return;
  notifyScheduled = true;
  // Coalesce notifications in a microtask so Effect fibers starting synchronously
  // inside a Solid 2.0 `createMemo` never trigger synchronous owned-scope writes.
  queueMicrotask(() => {
    notifyScheduled = false;
    const snap = getTelemetrySnapshot();
    for (const listener of listeners) {
      listener(snap);
    }
  });
}

export function pushTelemetry(
  kind: TelemetryKind,
  message: string,
  durationMs?: number,
): void {
  const entry: TelemetryEntry = {
    id: nextId++,
    time: formatClock(new Date()),
    kind,
    badge: BADGES[kind],
    message,
    durationMs,
  };
  entries = [entry, ...entries.slice(0, MAX_ENTRIES - 1)];

  if (kind === 'cache') stats = { ...stats, cacheHits: stats.cacheHits + 1 };
  else if (kind === 'retry') stats = { ...stats, retries: stats.retries + 1 };
  else if (kind === 'interrupt') stats = { ...stats, interruptions: stats.interruptions + 1 };
  else if (kind === 'http') stats = { ...stats, httpCalls: stats.httpCalls + 1 };
  else if (kind === 'storage') stats = { ...stats, persistedOps: stats.persistedOps + 1 };

  scheduleNotify();
}

export function clearTelemetryEntries(): void {
  entries = [];
  stats = {
    cacheHits: 0,
    retries: 0,
    interruptions: 0,
    httpCalls: 0,
    persistedOps: 0,
  };
  scheduleNotify();
}

export function subscribeTelemetry(listener: (snapshot: TelemetrySnapshot) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

// ---------------------------------------------------------------------------
// Effect v4 Custom Logger Layer — pipes Effect.log* calls into the UI feed
// ---------------------------------------------------------------------------

const uiTelemetryLogger = Logger.make<unknown, void>((options) => {
  const raw = Array.isArray(options.message)
    ? options.message.map((part) => String(part)).join(' ')
    : String(options.message);

  // Allow structured prefixes such as "[retry] ..." or default to info/error mapping
  const match = /^\[(http|cache|retry|interrupt|storage|concurrency|layer|error)\]\s*(.+)$/i.exec(
    raw,
  );
  if (match) {
    const kind = match[1].toLowerCase() as TelemetryKind;
    pushTelemetry(kind, match[2]);
    return;
  }

  const level = String(options.logLevel).toLowerCase();
  const kind: TelemetryKind = level === 'error' || level === 'fatal' ? 'error' : 'http';
  pushTelemetry(kind, `fiber#${options.fiber.id} · ${raw}`);
});

export const TelemetryLoggerLayer = Logger.layer([uiTelemetryLogger]);

// Wraps an Effect to measure wall-clock duration and capture real fiber interruption
export function observeFiber<A, E, R>(
  label: string,
  kindOnSuccess: TelemetryKind | null,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  return Effect.timed(effect).pipe(
    Effect.tap(([duration]) => {
      if (!kindOnSuccess) return Effect.void;
      const ms = Math.round(Duration.toMillis(duration));
      return Effect.sync(() => pushTelemetry(kindOnSuccess, label, ms));
    }),
    Effect.map(([, value]) => value),
    Effect.onInterrupt(() =>
      Effect.sync(() => {
        pushTelemetry('interrupt', `Interrupted ${label}`);
      }),
    ),
  );
}
