// Bridge between Effect v4 (`ManagedRuntime` + `Layer`) and Promise-based consumers.
// Nothing in `src/api.ts` or `src/effect/*` imports Solid — Solid 2.0 stays strictly
// in `src/app.tsx` and cancels superseded fibers via standard `AbortSignal`.

import { Effect, ManagedRuntime } from 'effect';
import {
  type AppDomainError,
  type City,
  isAppDomainError,
  type LayerMode,
  OfflineError,
  type Region,
  RegionTimeoutError,
  regions,
  SyncConflictError,
  Weather,
  WeatherApiError,
  WeatherDecodeError,
} from './effect/domain';
import {
  type AppServices,
  armSaveRollback,
  buildAppLayer,
  FavoritesRepo,
  isSaveRollbackArmed,
  NetworkMonitor,
  type NetworkStatus,
  WeatherService,
} from './effect/services';
import {
  clearTelemetryEntries,
  getTelemetrySnapshot,
  pushTelemetry,
  subscribeTelemetry,
  type TelemetryEntry,
  type TelemetrySnapshot,
} from './effect/telemetry';

export {
  armSaveRollback,
  clearTelemetryEntries,
  getTelemetrySnapshot,
  isAppDomainError,
  isSaveRollbackArmed,
  OfflineError,
  regions,
  RegionTimeoutError,
  subscribeTelemetry,
  SyncConflictError,
  Weather,
  WeatherApiError,
  WeatherDecodeError,
};

export type {
  AppDomainError,
  City,
  LayerMode,
  NetworkStatus,
  Region,
  TelemetryEntry,
  TelemetrySnapshot,
};

let currentMode: LayerMode = 'live';
let activeRuntime: ManagedRuntime.ManagedRuntime<AppServices, never> = ManagedRuntime.make(
  buildAppLayer(currentMode),
);

pushTelemetry('layer', 'Booted Live Layer (Open-Meteo HTTP + Schema + Cache + AppSettings)');

export function getLayerMode(): LayerMode {
  return currentMode;
}

export function switchLayerMode(nextMode: LayerMode): LayerMode {
  if (nextMode === currentMode) return currentMode;
  const previous = activeRuntime;
  currentMode = nextMode;
  activeRuntime = ManagedRuntime.make(buildAppLayer(nextMode));
  // Dispose previous runtime scope & caches asynchronously
  void previous.dispose();

  const description =
    nextMode === 'live'
      ? 'Swapped → Live Layer (Open-Meteo HTTP + Cache + AppSettings)'
      : nextMode === 'chaos'
        ? 'Swapped → Chaos Layer (Oceania timeout + retry backoff + latency)'
        : 'Swapped → Offline Layer (Airplane mode + AppSettings fallback)';
  pushTelemetry('layer', description);
  return currentMode;
}

function runWithSignal<A, E>(
  effect: Effect.Effect<A, E, AppServices>,
  signal?: AbortSignal,
): Promise<A> {
  const promise = activeRuntime.runPromise(effect, signal ? { signal } : undefined);
  if (!signal) return promise;

  // When Solid's `onCleanup` aborts a superseded reactive computation, Effect
  // immediately interrupts the fiber (aborting XHR/fetch & timers). Returning a
  // pending promise after abort avoids spurious unhandled rejections from stale runs.
  return promise.catch((error) =>
    signal.aborted ? new Promise<never>(() => {}) : Promise.reject(error),
  );
}

export function fetchCities(regionId: string, signal?: AbortSignal): Promise<readonly City[]> {
  return runWithSignal(
    Effect.flatMap(WeatherService, (svc) => svc.getCities(regionId)),
    signal,
  );
}

export function fetchWeather(cityId: string, signal?: AbortSignal): Promise<Weather> {
  return runWithSignal(
    Effect.flatMap(WeatherService, (svc) => svc.getWeather(cityId)),
    signal,
  );
}

export function fetchRegionPreviews(
  regionId: string,
  signal?: AbortSignal,
): Promise<Readonly<Record<string, Weather>>> {
  return runWithSignal(
    Effect.flatMap(WeatherService, (svc) => svc.getRegionPreviews(regionId)),
    signal,
  );
}

export function fetchFavorites(signal?: AbortSignal): Promise<string[]> {
  return runWithSignal(
    Effect.flatMap(FavoritesRepo, (repo) => Effect.map(repo.list, (items) => [...items])),
    signal,
  );
}

export function saveFavorite(cityId: string, isFavorite: boolean): Promise<readonly string[]> {
  return runWithSignal(
    Effect.flatMap(FavoritesRepo, (repo) => repo.save(cityId, isFavorite)),
  );
}

export function bustWeatherCache(clearDeviceSnapshots = false): Promise<void> {
  return runWithSignal(
    Effect.flatMap(WeatherService, (svc) => svc.bustCache(clearDeviceSnapshots)),
  );
}

export function readNetworkStatus(): Promise<NetworkStatus> {
  return runWithSignal(Effect.flatMap(NetworkMonitor, (monitor) => monitor.status));
}
