import { Data, Schema } from 'effect';

export type LayerMode = 'live' | 'chaos' | 'offline';

export type WeatherSource = 'live' | 'chaos' | 'cached' | 'fallback';

export interface Region {
  readonly id: string;
  readonly name: string;
}

export interface City {
  readonly id: string;
  readonly name: string;
  readonly country: string;
  readonly population: number;
  readonly latitude: number;
  readonly longitude: number;
}

export const regions: readonly Region[] = [
  { id: 'europe', name: 'Europe' },
  { id: 'asia', name: 'Asia' },
  { id: 'americas', name: 'Americas' },
  { id: 'oceania', name: 'Oceania' },
];

export const citiesByRegion: Readonly<Record<string, readonly City[]>> = {
  europe: [
    {
      id: 'lisbon',
      name: 'Lisbon',
      country: 'Portugal',
      population: 545_000,
      latitude: 38.7223,
      longitude: -9.1393,
    },
    {
      id: 'paris',
      name: 'Paris',
      country: 'France',
      population: 2_100_000,
      latitude: 48.8566,
      longitude: 2.3522,
    },
    {
      id: 'oslo',
      name: 'Oslo',
      country: 'Norway',
      population: 709_000,
      latitude: 59.9139,
      longitude: 10.7522,
    },
    {
      id: 'rome',
      name: 'Rome',
      country: 'Italy',
      population: 2_750_000,
      latitude: 41.9028,
      longitude: 12.4964,
    },
  ],
  asia: [
    {
      id: 'tokyo',
      name: 'Tokyo',
      country: 'Japan',
      population: 14_000_000,
      latitude: 35.6762,
      longitude: 139.6503,
    },
    {
      id: 'seoul',
      name: 'Seoul',
      country: 'South Korea',
      population: 9_400_000,
      latitude: 37.5665,
      longitude: 126.978,
    },
    {
      id: 'hanoi',
      name: 'Hanoi',
      country: 'Vietnam',
      population: 8_400_000,
      latitude: 21.0285,
      longitude: 105.8542,
    },
  ],
  americas: [
    {
      id: 'portland',
      name: 'Portland',
      country: 'USA',
      population: 630_000,
      latitude: 45.5152,
      longitude: -122.6784,
    },
    {
      id: 'mexico-city',
      name: 'Mexico City',
      country: 'Mexico',
      population: 9_200_000,
      latitude: 19.4326,
      longitude: -99.1332,
    },
    {
      id: 'lima',
      name: 'Lima',
      country: 'Peru',
      population: 10_100_000,
      latitude: -12.0464,
      longitude: -77.0428,
    },
  ],
  oceania: [
    {
      id: 'sydney',
      name: 'Sydney',
      country: 'Australia',
      population: 5_300_000,
      latitude: -33.8688,
      longitude: 151.2093,
    },
    {
      id: 'auckland',
      name: 'Auckland',
      country: 'New Zealand',
      population: 1_700_000,
      latitude: -36.8485,
      longitude: 174.7633,
    },
  ],
};

export const citiesById: Readonly<Record<string, City>> = Object.fromEntries(
  Object.values(citiesByRegion)
    .flat()
    .map((city) => [city.id, city]),
);

// ---------------------------------------------------------------------------
// Schema.Class Domain Model — runtime validation + JSON codec + class getters
// ---------------------------------------------------------------------------

export const WeatherSourceSchema = Schema.Literals(['live', 'chaos', 'cached', 'fallback']);

export class Weather extends Schema.Class<Weather>('Weather')({
  temp: Schema.Number,
  feelsLike: Schema.Number,
  humidity: Schema.Number,
  windKmh: Schema.Number,
  sky: Schema.String,
  icon: Schema.String,
  source: WeatherSourceSchema,
  updatedAt: Schema.Number,
}) {
  get metricsLine(): string {
    return `Feels ${this.feelsLike}° · 💨 ${this.windKmh} km/h · 💧 ${this.humidity}%`;
  }

  get sourceLabel(): string {
    switch (this.source) {
      case 'live':
        return 'LIVE HTTP';
      case 'chaos':
        return 'CHAOS SIM';
      case 'cached':
        return 'CACHE HIT';
      case 'fallback':
        return 'OFFLINE KV';
    }
  }

  withSource(source: WeatherSource): Weather {
    return new Weather({
      temp: this.temp,
      feelsLike: this.feelsLike,
      humidity: this.humidity,
      windKmh: this.windKmh,
      sky: this.sky,
      icon: this.icon,
      source,
      updatedAt: this.updatedAt,
    });
  }
}

// Open-Meteo current forecast wire schema + JSON string decoder
export const OpenMeteoResponseSchema = Schema.Struct({
  current: Schema.Struct({
    temperature_2m: Schema.Number,
    apparent_temperature: Schema.Number,
    relative_humidity_2m: Schema.Number,
    weather_code: Schema.Number,
    wind_speed_10m: Schema.Number,
  }),
});

export const OpenMeteoJsonCodec = Schema.fromJsonString(OpenMeteoResponseSchema);

// Device persistence codecs (NativeScript ApplicationSettings stores strings)
export const PersistedFavoritesCodec = Schema.fromJsonString(Schema.Array(Schema.String));

export const PersistedWeatherEntrySchema = Schema.Struct({
  cityId: Schema.String,
  weather: Weather,
});

export const PersistedWeatherListCodec = Schema.fromJsonString(
  Schema.Array(PersistedWeatherEntrySchema),
);

// Maps WMO standard weather interpretation codes (0–99) to readable labels & icons
export function describeWmoWeather(code: number): { readonly sky: string; readonly icon: string } {
  if (code === 0) return { sky: 'Clear sky', icon: '☀️' };
  if (code === 1) return { sky: 'Mainly clear', icon: '🌤️' };
  if (code === 2) return { sky: 'Partly cloudy', icon: '⛅️' };
  if (code === 3) return { sky: 'Overcast', icon: '☁️' };
  if (code === 45 || code === 48) return { sky: 'Foggy', icon: '🌫️' };
  if (code >= 51 && code <= 57) return { sky: 'Drizzle', icon: '🌦️' };
  if (code >= 61 && code <= 67) return { sky: 'Rain', icon: '🌧️' };
  if (code >= 71 && code <= 77) return { sky: 'Snowfall', icon: '❄️' };
  if (code >= 80 && code <= 82) return { sky: 'Rain showers', icon: '🌦️' };
  if (code >= 85 && code <= 86) return { sky: 'Snow showers', icon: '🌨️' };
  if (code >= 95) return { sky: 'Thunderstorm', icon: '⛈️' };
  return { sky: 'Breezy', icon: '🌬️' };
}

// Baseline simulated weather for Chaos mode
export const simulatedWeatherSeed: Readonly<
  Record<
    string,
    {
      readonly temp: number;
      readonly feelsLike: number;
      readonly humidity: number;
      readonly windKmh: number;
      readonly sky: string;
      readonly icon: string;
    }
  >
> = {
  lisbon: { temp: 22, feelsLike: 21, humidity: 58, windKmh: 16, sky: 'Sunny', icon: '☀️' },
  paris: { temp: 18, feelsLike: 17, humidity: 64, windKmh: 14, sky: 'Partly cloudy', icon: '⛅️' },
  oslo: { temp: 9, feelsLike: 6, humidity: 81, windKmh: 21, sky: 'Light rain', icon: '🌧️' },
  rome: { temp: 25, feelsLike: 26, humidity: 52, windKmh: 11, sky: 'Clear', icon: '☀️' },
  tokyo: { temp: 21, feelsLike: 20, humidity: 66, windKmh: 18, sky: 'Cloudy', icon: '☁️' },
  seoul: { temp: 17, feelsLike: 15, humidity: 55, windKmh: 24, sky: 'Breezy', icon: '🌬️' },
  hanoi: { temp: 31, feelsLike: 35, humidity: 79, windKmh: 10, sky: 'Humid', icon: '🌤️' },
  portland: { temp: 14, feelsLike: 13, humidity: 84, windKmh: 15, sky: 'Drizzle', icon: '🌦️' },
  'mexico-city': { temp: 23, feelsLike: 22, humidity: 41, windKmh: 12, sky: 'Sunny', icon: '☀️' },
  lima: { temp: 19, feelsLike: 19, humidity: 77, windKmh: 17, sky: 'Overcast', icon: '☁️' },
  sydney: { temp: 24, feelsLike: 24, humidity: 60, windKmh: 19, sky: 'Clear', icon: '☀️' },
  auckland: { temp: 16, feelsLike: 14, humidity: 76, windKmh: 28, sky: 'Showers', icon: '🌦️' },
};

// ---------------------------------------------------------------------------
// Data.TaggedError — Discriminated union errors surfaced to Solid's <Errored>
// ---------------------------------------------------------------------------

export class RegionTimeoutError extends Data.TaggedError('RegionTimeoutError')<{
  readonly regionId: string;
  readonly regionName: string;
  readonly timeoutMs: number;
  readonly message: string;
}> {}

export class OfflineError extends Data.TaggedError('OfflineError')<{
  readonly operation: string;
  readonly reason: 'airplane-layer' | 'device-offline';
  readonly hint: string;
  readonly message: string;
}> {}

export class WeatherApiError extends Data.TaggedError('WeatherApiError')<{
  readonly cityId: string;
  readonly status?: number;
  readonly message: string;
}> {}

export class WeatherDecodeError extends Data.TaggedError('WeatherDecodeError')<{
  readonly cityId: string;
  readonly issue: string;
  readonly message: string;
}> {}

export class SyncConflictError extends Data.TaggedError('SyncConflictError')<{
  readonly cityId: string;
  readonly message: string;
}> {}

export type AppDomainError =
  | RegionTimeoutError
  | OfflineError
  | WeatherApiError
  | WeatherDecodeError
  | SyncConflictError;

const DOMAIN_ERROR_TAGS = new Set([
  'RegionTimeoutError',
  'OfflineError',
  'WeatherApiError',
  'WeatherDecodeError',
  'SyncConflictError',
]);

export function isAppDomainError(error: unknown): error is AppDomainError {
  return (
    typeof error === 'object' &&
    error !== null &&
    '_tag' in error &&
    typeof (error as { readonly _tag: unknown })._tag === 'string' &&
    DOMAIN_ERROR_TAGS.has((error as { readonly _tag: string })._tag)
  );
}
