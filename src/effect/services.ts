import { ApplicationSettings, Connectivity } from '@nativescript/core';
import {
  Cache,
  Context,
  Duration,
  Effect,
  Layer,
  Option,
  Schedule,
  Schema,
  Semaphore,
} from 'effect';
import {
  type City,
  citiesById,
  citiesByRegion,
  describeWmoWeather,
  type LayerMode,
  OfflineError,
  OpenMeteoJsonCodec,
  PersistedFavoritesCodec,
  PersistedWeatherListCodec,
  regions,
  RegionTimeoutError,
  simulatedWeatherSeed,
  SyncConflictError,
  Weather,
  WeatherApiError,
  WeatherDecodeError,
} from './domain';
import { observeFiber, pushTelemetry, TelemetryLoggerLayer } from './telemetry';

const FAVORITES_KEY = 'ns.solid.weather.favorites.v1';
const WEATHER_SNAPSHOTS_KEY = 'ns.solid.weather.snapshots.v1';

// ---------------------------------------------------------------------------
// 1. Effect v4 Service Declarations (`Context.Service`)
// ---------------------------------------------------------------------------

export class DeviceStorage extends Context.Service<
  DeviceStorage,
  {
    readonly getString: (key: string) => Effect.Effect<Option.Option<string>>;
    readonly setString: (key: string, value: string) => Effect.Effect<void>;
    readonly remove: (key: string) => Effect.Effect<void>;
  }
>()('@weather/DeviceStorage') {}

export interface NetworkStatus {
  readonly online: boolean;
  readonly transport: 'wifi' | 'cellular' | 'ethernet' | 'vpn' | 'bluetooth' | 'none';
}

export class NetworkMonitor extends Context.Service<
  NetworkMonitor,
  {
    readonly status: Effect.Effect<NetworkStatus>;
  }
>()('@weather/NetworkMonitor') {}

export class HttpTransport extends Context.Service<
  HttpTransport,
  {
    readonly getText: (url: string, label: string) => Effect.Effect<string, WeatherApiError>;
  }
>()('@weather/HttpTransport') {}

export class FavoritesRepo extends Context.Service<
  FavoritesRepo,
  {
    readonly list: Effect.Effect<readonly string[]>;
    readonly save: (
      cityId: string,
      isFavorite: boolean,
    ) => Effect.Effect<readonly string[], SyncConflictError>;
  }
>()('@weather/FavoritesRepo') {}

export class WeatherService extends Context.Service<
  WeatherService,
  {
    readonly mode: LayerMode;
    readonly getCities: (
      regionId: string,
    ) => Effect.Effect<readonly City[], RegionTimeoutError | OfflineError>;
    readonly getWeather: (
      cityId: string,
    ) => Effect.Effect<Weather, WeatherApiError | WeatherDecodeError | OfflineError>;
    readonly getRegionPreviews: (
      regionId: string,
    ) => Effect.Effect<Readonly<Record<string, Weather>>>;
    readonly bustCache: (clearDeviceSnapshots?: boolean) => Effect.Effect<void>;
  }
>()('@weather/WeatherService') {}

export type AppServices =
  | DeviceStorage
  | NetworkMonitor
  | HttpTransport
  | FavoritesRepo
  | WeatherService;

// ---------------------------------------------------------------------------
// Demo Fault Injection Controls (Chaos / Optimistic Rollback Showcase)
// ---------------------------------------------------------------------------

let oceaniaChaosFailures = 0;
let flakyChaosCounter = 0;
let saveRollbackArmed = false;

export function armSaveRollback(armed = true): void {
  saveRollbackArmed = armed;
  if (armed) {
    pushTelemetry('layer', 'Armed SyncConflictError for next ★ tap (optimistic rollback test)');
  }
}

export function isSaveRollbackArmed(): boolean {
  return saveRollbackArmed;
}

export function resetChaosCounters(): void {
  oceaniaChaosFailures = 0;
  flakyChaosCounter = 0;
}

// ---------------------------------------------------------------------------
// 2. NativeScript Platform Layers (`ApplicationSettings`, `Connectivity`, `fetch`)
// ---------------------------------------------------------------------------

const memoryFallbackStore = new Map<string, string>();

export const DeviceStorageLive = Layer.succeed(DeviceStorage, {
  getString: (key) =>
    Effect.sync(() => {
      try {
        if (ApplicationSettings.hasKey(key)) {
          return Option.some(ApplicationSettings.getString(key));
        }
      } catch {
        const mem = memoryFallbackStore.get(key);
        if (mem !== undefined) return Option.some(mem);
      }
      return Option.none();
    }),
  setString: (key, value) =>
    Effect.sync(() => {
      try {
        ApplicationSettings.setString(key, value);
        ApplicationSettings.flush();
      } catch {
        memoryFallbackStore.set(key, value);
      }
    }),
  remove: (key) =>
    Effect.sync(() => {
      try {
        ApplicationSettings.remove(key);
        ApplicationSettings.flush();
      } catch {
        memoryFallbackStore.delete(key);
      }
    }),
});

export const NetworkMonitorLive = Layer.succeed(NetworkMonitor, {
  status: Effect.sync((): NetworkStatus => {
    try {
      const type = Connectivity.getConnectionType();
      switch (type) {
        case Connectivity.connectionType.wifi:
          return { online: true, transport: 'wifi' };
        case Connectivity.connectionType.mobile:
          return { online: true, transport: 'cellular' };
        case Connectivity.connectionType.ethernet:
          return { online: true, transport: 'ethernet' };
        case Connectivity.connectionType.vpn:
          return { online: true, transport: 'vpn' };
        case Connectivity.connectionType.bluetooth:
          return { online: true, transport: 'bluetooth' };
        case Connectivity.connectionType.none:
          return { online: false, transport: 'none' };
        default:
          return { online: true, transport: 'wifi' };
      }
    } catch {
      return { online: true, transport: 'wifi' };
    }
  }),
});

// Uses NativeScript-compatible `fetch(url, { signal })` -> `res.text()`.
// Effect.tryPromise passes the fiber's AbortSignal directly to `fetch`, which
// calls `xhr.abort()` on iOS NSURLSession / Android HttpURLConnection when interrupted.
export const HttpTransportLive = Layer.succeed(HttpTransport, {
  getText: (url, label) =>
    observeFiber(
      label,
      'http',
      Effect.tryPromise({
        try: async (signal) => {
          const response = await globalThis.fetch(url, {
            method: 'GET',
            headers: { Accept: 'application/json' },
            signal,
          });
          if (!response.ok) {
            throw { status: response.status, message: `HTTP ${response.status} from weather API` };
          }
          return await response.text();
        },
        catch: (cause) => {
          const status =
            typeof cause === 'object' && cause !== null && 'status' in cause
              ? Number((cause as { status: unknown }).status)
              : undefined;
          const detail =
            cause instanceof Error
              ? cause.message
              : typeof cause === 'object' && cause !== null && 'message' in cause
                ? String((cause as { message: unknown }).message)
                : String(cause);
          return new WeatherApiError({
            cityId: label,
            status,
            message: `Weather request failed (${detail})`,
          });
        },
      }),
    ),
});

// ---------------------------------------------------------------------------
// 3. Schema-Validated Persistence Helpers
// ---------------------------------------------------------------------------

type DeviceStorageService = Context.Service.Shape<typeof DeviceStorage>;

// Mutex (`Semaphore`) serializes concurrent read-modify-write updates to
// ApplicationSettings when `Effect.all({ concurrency: 3 })` finishes multiple cities.
const snapshotMutex = Semaphore.makeUnsafe(1);

const readPersistedWeatherMap = (storage: DeviceStorageService) =>
  Effect.gen(function* () {
    const raw = yield* storage.getString(WEATHER_SNAPSHOTS_KEY);
    if (Option.isNone(raw)) {
      return new Map<string, Weather>();
    }
    const decoded = yield* Schema.decodeUnknownEffect(PersistedWeatherListCodec)(raw.value).pipe(
      Effect.catch(() =>
        Effect.gen(function* () {
          yield* Effect.logWarning('[storage] Self-healed corrupted weather snapshot in AppSettings');
          yield* storage.remove(WEATHER_SNAPSHOTS_KEY);
          return [] as const;
        }),
      ),
    );
    return new Map(decoded.map((entry) => [entry.cityId, entry.weather]));
  });

const persistCityWeatherSnapshot = (
  storage: DeviceStorageService,
  cityId: string,
  weather: Weather,
) =>
  snapshotMutex.withPermit(
    Effect.gen(function* () {
      const existing = yield* readPersistedWeatherMap(storage);
      existing.set(cityId, weather);
      const entries = Array.from(existing.entries()).map(([id, w]) => ({
        cityId: id,
        weather: w,
      }));
      const json = yield* Schema.encodeEffect(PersistedWeatherListCodec)(entries).pipe(
        Effect.orElseSucceed(() => '[]'),
      );
      yield* storage.setString(WEATHER_SNAPSHOTS_KEY, json);
    }),
  );

const lookupPersistedWeather = (storage: DeviceStorageService, cityId: string) =>
  Effect.gen(function* () {
    const map = yield* readPersistedWeatherMap(storage);
    const saved = map.get(cityId);
    if (!saved) return Option.none<Weather>();
    return Option.some(saved.withSource('fallback'));
  });

// ---------------------------------------------------------------------------
// 4. FavoritesRepo Layer (ApplicationSettings + Schema + Rollback Demo)
// ---------------------------------------------------------------------------

export const makeFavoritesLayer = (mode: LayerMode) =>
  Layer.effect(
    FavoritesRepo,
    Effect.gen(function* () {
      const storage = yield* DeviceStorage;

      const readFavorites = Effect.gen(function* () {
        const raw = yield* storage.getString(FAVORITES_KEY);
        if (Option.isNone(raw)) {
          const initial = ['paris'];
          const encoded = yield* Schema.encodeEffect(PersistedFavoritesCodec)(initial).pipe(
            Effect.orElseSucceed(() => '["paris"]'),
          );
          yield* storage.setString(FAVORITES_KEY, encoded);
          return initial as readonly string[];
        }
        return yield* Schema.decodeUnknownEffect(PersistedFavoritesCodec)(raw.value).pipe(
          Effect.catch(() => Effect.succeed(['paris'] as readonly string[])),
        );
      });

      return {
        list: Effect.gen(function* () {
          if (mode === 'chaos') {
            yield* Effect.sleep('240 millis');
          }
          return yield* readFavorites;
        }),

        save: Effect.fn('FavoritesRepo.save')(function* (cityId: string, isFavorite: boolean) {
          // Give Solid 2.0's `createOptimisticStore` + `Saving…` indicator real air-time
          yield* Effect.sleep(mode === 'live' ? '320 millis' : '680 millis');

          if (saveRollbackArmed) {
            saveRollbackArmed = false;
            pushTelemetry(
              'error',
              `SyncConflictError(${cityId}) → Solid optimistic ★ rolled back`,
            );
            return yield* new SyncConflictError({
              cityId,
              message: `Sync conflict saving ${citiesById[cityId]?.name ?? cityId} — optimistic ★ rolled back!`,
            });
          }

          const current = yield* readFavorites;
          const nextSet = new Set(current);
          if (isFavorite) nextSet.add(cityId);
          else nextSet.delete(cityId);
          const next = Array.from(nextSet);

          const encoded = yield* Schema.encodeEffect(PersistedFavoritesCodec)(next).pipe(
            Effect.orElseSucceed(() => JSON.stringify(next)),
          );
          yield* storage.setString(FAVORITES_KEY, encoded);
          pushTelemetry(
            'storage',
            `${isFavorite ? 'Starred' : 'Unstarred'} ${cityId} → ApplicationSettings (${next.length} saved)`,
          );
          return next;
        }),
      };
    }),
  );

// ---------------------------------------------------------------------------
// 5. WeatherService Layers: Live Open-Meteo, Chaos Simulator, Offline Fallback
// ---------------------------------------------------------------------------

const makeRetrySchedule = (cityId: string) =>
  Schedule.exponential('180 millis').pipe(
    Schedule.jittered,
    Schedule.tap((metadata) =>
      Effect.sync(() => {
        const ms = Math.round(Duration.toMillis(metadata.duration));
        pushTelemetry('retry', `Retry #${metadata.attempt} · ${cityId} (backoff ${ms}ms)`);
      }),
    ),
  );

function buildOpenMeteoUrl(city: City): string {
  return (
    `https://api.open-meteo.com/v1/forecast` +
    `?latitude=${city.latitude}&longitude=${city.longitude}` +
    `&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m` +
    `&wind_speed_unit=kmh`
  );
}

const makeLiveWeatherLayer = Layer.effect(
  WeatherService,
  Effect.gen(function* () {
    const http = yield* HttpTransport;
    const network = yield* NetworkMonitor;
    const storage = yield* DeviceStorage;

    const fetchLiveCityWeather = Effect.fn('WeatherService.fetchLive')(function* (cityId: string) {
      const city = citiesById[cityId];
      if (!city) {
        return yield* new WeatherApiError({
          cityId,
          message: `Unknown city "${cityId}"`,
        });
      }

      const net = yield* network.status;
      if (!net.online) {
        const fallback = yield* lookupPersistedWeather(storage, cityId);
        if (Option.isSome(fallback)) {
          pushTelemetry('storage', `Device offline · restored ${cityId} from AppSettings`);
          return fallback.value;
        }
        return yield* new OfflineError({
          operation: `fetchWeather(${city.name})`,
          reason: 'device-offline',
          hint: 'Reconnect to Wi-Fi/cellular or visit a previously cached city.',
          message: `Device has no network connection to load ${city.name}.`,
        });
      }

      const fetchAndDecode = Effect.gen(function* () {
        const rawJson = yield* http
          .getText(buildOpenMeteoUrl(city), `Open-Meteo ${city.id}`)
          .pipe(
            Effect.timeoutOption('6 seconds'),
            Effect.flatMap(
              Option.match({
                onNone: () =>
                  Effect.fail(
                    new WeatherApiError({
                      cityId,
                      message: `Open-Meteo timed out after 6s for ${city.name}`,
                    }),
                  ),
                onSome: Effect.succeed,
              }),
            ),
          );

        const parsed = yield* Schema.decodeUnknownEffect(OpenMeteoJsonCodec)(rawJson).pipe(
          Effect.mapError(
            (err) =>
              new WeatherDecodeError({
                cityId,
                issue: err.message,
                message: `Schema rejected Open-Meteo payload for ${city.name}`,
              }),
          ),
        );

        const condition = describeWmoWeather(parsed.current.weather_code);
        return new Weather({
          temp: Math.round(parsed.current.temperature_2m),
          feelsLike: Math.round(parsed.current.apparent_temperature),
          humidity: Math.round(parsed.current.relative_humidity_2m),
          windKmh: Math.round(parsed.current.wind_speed_10m),
          sky: condition.sky,
          icon: condition.icon,
          source: 'live',
          updatedAt: Date.now(),
        });
      }).pipe(
        Effect.retry({
          schedule: makeRetrySchedule(cityId),
          times: 2,
          while: (err) => err._tag === 'WeatherApiError',
        }),
        // Graceful offline fallback if Open-Meteo is unreachable and we have a snapshot
        Effect.catchTag('WeatherApiError', (apiErr) =>
          Effect.gen(function* () {
            const fallback = yield* lookupPersistedWeather(storage, cityId);
            if (Option.isSome(fallback)) {
              pushTelemetry('storage', `HTTP failed · recovered ${cityId} from AppSettings`);
              return fallback.value;
            }
            return yield* apiErr;
          }),
        ),
      );

      const weather = yield* fetchAndDecode;
      if (weather.source === 'live') {
        yield* persistCityWeatherSnapshot(storage, cityId, weather);
      }
      return weather;
    });

    const weatherCache = yield* Cache.make({
      capacity: 32,
      timeToLive: '2 minutes',
      lookup: fetchLiveCityWeather,
    });

    const getWeatherCached = (cityId: string) =>
      Effect.gen(function* () {
        const hadEntry = yield* Cache.has(weatherCache, cityId);
        const [elapsed, value] = yield* Effect.timed(Cache.get(weatherCache, cityId));
        if (hadEntry) {
          const ms = Math.round(Duration.toMillis(elapsed));
          pushTelemetry(
            'cache',
            ms <= 3
              ? `Cache HIT · ${cityId} (TTL 2m)`
              : `Coalesced in-flight · ${cityId}`,
            ms,
          );
          return ms <= 3 ? value.withSource('cached') : value;
        }
        return value;
      });

    return {
      mode: 'live',

      getCities: (regionId) =>
        observeFiber(
          `cities(${regionId})`,
          null,
          Effect.gen(function* () {
            // Brief 110ms beat lets Solid 2.0's `latest(region)` highlight show cleanly
            yield* Effect.sleep('110 millis');
            return citiesByRegion[regionId] ?? [];
          }),
        ),

      getWeather: getWeatherCached,

      getRegionPreviews: (regionId) =>
        Effect.gen(function* () {
          const list = citiesByRegion[regionId] ?? [];
          pushTelemetry(
            'concurrency',
            `Effect.all({ concurrency: 3 }) · ${list.length} cities in ${regionId}`,
          );
          const pairs = yield* Effect.all(
            list.map((city) =>
              Effect.option(getWeatherCached(city.id)).pipe(
                Effect.map((opt) => [city.id, opt] as const),
              ),
            ),
            { concurrency: 3 },
          );
          const record: Record<string, Weather> = {};
          for (const [id, opt] of pairs) {
            if (Option.isSome(opt)) {
              record[id] = opt.value;
            }
          }
          return record;
        }),

      bustCache: (clearDeviceSnapshots = false) =>
        Effect.gen(function* () {
          yield* Cache.invalidateAll(weatherCache);
          if (clearDeviceSnapshots) {
            yield* storage.remove(WEATHER_SNAPSHOTS_KEY);
          }
          pushTelemetry(
            'cache',
            clearDeviceSnapshots
              ? 'Cleared in-memory Cache + AppSettings snapshots'
              : 'Invalidated in-memory Weather Cache',
          );
        }),
    };
  }),
);

const makeChaosWeatherLayer = Layer.effect(
  WeatherService,
  Effect.gen(function* () {
    const storage = yield* DeviceStorage;

    const lookupChaosWeather = Effect.fn('WeatherService.fetchChaos')(function* (cityId: string) {
      const seed = simulatedWeatherSeed[cityId] ?? simulatedWeatherSeed.paris;
      let attempt = 0;
      const shouldInjectTransientBlip = ++flakyChaosCounter % 3 === 2;

      const simulatedAttempt = Effect.gen(function* () {
        attempt++;
        yield* Effect.sleep(attempt === 1 ? '420 millis' : '220 millis');

        if (shouldInjectTransientBlip && attempt === 1) {
          return yield* new WeatherApiError({
            cityId,
            status: 503,
            message: `Simulated 503 upstream glitch for ${cityId}`,
          });
        }

        const jitter = ((flakyChaosCounter + cityId.length) % 3) - 1;
        return new Weather({
          temp: seed.temp + jitter,
          feelsLike: seed.feelsLike + jitter,
          humidity: seed.humidity,
          windKmh: seed.windKmh,
          sky: seed.sky,
          icon: seed.icon,
          source: 'chaos',
          updatedAt: Date.now(),
        });
      });

      const resolved = yield* observeFiber(
        `Chaos weather(${cityId})`,
        'http',
        simulatedAttempt.pipe(
          Effect.retry({
            schedule: makeRetrySchedule(cityId),
            times: 2,
          }),
        ),
      );

      yield* persistCityWeatherSnapshot(storage, cityId, resolved);
      return resolved;
    });

    const weatherCache = yield* Cache.make({
      capacity: 32,
      timeToLive: '45 seconds',
      lookup: lookupChaosWeather,
    });

    const getWeatherCached = (cityId: string) =>
      Effect.gen(function* () {
        const hadEntry = yield* Cache.has(weatherCache, cityId);
        const [elapsed, res] = yield* Effect.timed(Cache.get(weatherCache, cityId));
        if (hadEntry) {
          const ms = Math.round(Duration.toMillis(elapsed));
          pushTelemetry(
            'cache',
            ms <= 3
              ? `Cache HIT · ${cityId} (TTL 45s)`
              : `Coalesced in-flight · ${cityId}`,
            ms,
          );
          return ms <= 3 ? res.withSource('cached') : res;
        }
        return res;
      });

    return {
      mode: 'chaos',

      getCities: (regionId) =>
        observeFiber(
          `Chaos cities(${regionId})`,
          null,
          Effect.gen(function* () {
            const regionName = regions.find((r) => r.id === regionId)?.name ?? regionId;

            // Oceania fails on its first request in Chaos mode via Effect.timeoutOption
            // so Solid 2.0's <Errored> boundary can display a typed RegionTimeoutError.
            const task =
              regionId === 'oceania' && oceaniaChaosFailures++ === 0
                ? Effect.sleep('2 seconds').pipe(Effect.as(citiesByRegion[regionId] ?? []))
                : Effect.sleep('560 millis').pipe(Effect.as(citiesByRegion[regionId] ?? []));

            const timed = yield* Effect.timeoutOption(task, '800 millis');
            if (Option.isNone(timed)) {
              pushTelemetry('error', `RegionTimeoutError(${regionId}) after 800ms`);
              return yield* new RegionTimeoutError({
                regionId,
                regionName,
                timeoutMs: 800,
                message: `${regionName} gateway timed out after 800ms.`,
              });
            }
            return timed.value;
          }),
        ),

      getWeather: getWeatherCached,

      getRegionPreviews: (regionId) =>
        Effect.gen(function* () {
          const list = citiesByRegion[regionId] ?? [];
          pushTelemetry(
            'concurrency',
            `Effect.all({ concurrency: 3 }) · ${list.length} chaos cities in ${regionId}`,
          );
          const pairs = yield* Effect.all(
            list.map((city) =>
              Effect.option(getWeatherCached(city.id)).pipe(
                Effect.map((opt) => [city.id, opt] as const),
              ),
            ),
            { concurrency: 3 },
          );
          const record: Record<string, Weather> = {};
          for (const [id, opt] of pairs) {
            if (Option.isSome(opt)) record[id] = opt.value;
          }
          return record;
        }),

      bustCache: (clearDeviceSnapshots = false) =>
        Effect.gen(function* () {
          resetChaosCounters();
          yield* Cache.invalidateAll(weatherCache);
          if (clearDeviceSnapshots) {
            yield* storage.remove(WEATHER_SNAPSHOTS_KEY);
          }
          pushTelemetry('cache', 'Reset Chaos cache & Oceania timeout counter');
        }),
    };
  }),
);

const makeOfflineWeatherLayer = Layer.effect(
  WeatherService,
  Effect.gen(function* () {
    const storage = yield* DeviceStorage;

    const getOfflineWeather = (cityId: string) =>
      Effect.gen(function* () {
        yield* Effect.sleep('140 millis');
        const cityName = citiesById[cityId]?.name ?? cityId;

        // Primary effect fails with OfflineError, then Effect.catchTag recovers
        // from NativeScript ApplicationSettings if a snapshot was previously saved.
        return yield* Effect.fail(
          new OfflineError({
            operation: `getWeather(${cityName})`,
            reason: 'airplane-layer',
            hint: 'Switch to Live or Chaos layer once to populate ApplicationSettings, then come back to Offline.',
            message: `No offline snapshot stored for ${cityName}.`,
          }),
        ).pipe(
          Effect.catchTag('OfflineError', (offlineErr) =>
            Effect.gen(function* () {
              const saved = yield* lookupPersistedWeather(storage, cityId);
              if (Option.isSome(saved)) {
                pushTelemetry('storage', `Offline fallback · restored ${cityId} from AppSettings`);
                return saved.value;
              }
              pushTelemetry('error', `OfflineError · no snapshot for ${cityId}`);
              return yield* offlineErr;
            }),
          ),
        );
      });

    return {
      mode: 'offline',

      getCities: (regionId) =>
        Effect.gen(function* () {
          yield* Effect.sleep('160 millis');
          const list = citiesByRegion[regionId] ?? [];
          const persisted = yield* readPersistedWeatherMap(storage);
          const hasAnySnapshot = list.some((city) => persisted.has(city.id));

          if (!hasAnySnapshot) {
            const regionName = regions.find((r) => r.id === regionId)?.name ?? regionId;
            pushTelemetry('error', `OfflineError · no cached cities in ${regionId}`);
            return yield* new OfflineError({
              operation: `getCities(${regionName})`,
              reason: 'airplane-layer',
              hint: `Visit ${regionName} in Live or Chaos mode first so Effect persists snapshots to ApplicationSettings.`,
              message: `${regionName} is unavailable in Offline Layer (0 cached cities on device).`,
            });
          }

          pushTelemetry('storage', `Offline region ${regionId} served from local metadata`);
          return list;
        }),

      getWeather: getOfflineWeather,

      getRegionPreviews: (regionId) =>
        Effect.gen(function* () {
          const list = citiesByRegion[regionId] ?? [];
          const persisted = yield* readPersistedWeatherMap(storage);
          const record: Record<string, Weather> = {};
          for (const city of list) {
            const found = persisted.get(city.id);
            if (found) record[city.id] = found.withSource('fallback');
          }
          return record;
        }),

      bustCache: (clearDeviceSnapshots = false) =>
        Effect.gen(function* () {
          if (clearDeviceSnapshots) {
            yield* storage.remove(WEATHER_SNAPSHOTS_KEY);
            pushTelemetry('storage', 'Cleared persisted offline snapshots in AppSettings');
          } else {
            pushTelemetry('cache', 'Offline layer reads directly from AppSettings snapshots');
          }
        }),
    };
  }),
);

// ---------------------------------------------------------------------------
// 6. Complete AppLayer Factory (`Layer.provideMerge` + `ManagedRuntime`)
// ---------------------------------------------------------------------------

const PlatformFoundationLayer = Layer.mergeAll(
  DeviceStorageLive,
  NetworkMonitorLive,
  HttpTransportLive,
  TelemetryLoggerLayer,
);

export function buildAppLayer(mode: LayerMode): Layer.Layer<AppServices> {
  const weatherLayer =
    mode === 'live'
      ? makeLiveWeatherLayer
      : mode === 'chaos'
        ? makeChaosWeatherLayer
        : makeOfflineWeatherLayer;

  const domainLayer = Layer.merge(weatherLayer, makeFavoritesLayer(mode));
  return Layer.provideMerge(domainLayer, PlatformFoundationLayer);
}
