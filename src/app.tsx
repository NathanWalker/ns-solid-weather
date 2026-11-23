import {
  action,
  affects,
  createMemo,
  createOptimistic,
  createOptimisticStore,
  createSignal,
  Errored,
  flush,
  For,
  isPending,
  latest,
  Loading,
  onCleanup,
  onSettled,
  refresh,
  Show,
} from 'solid-js';
import {
  armSaveRollback,
  bustWeatherCache,
  type City,
  clearTelemetryEntries,
  fetchCities,
  fetchFavorites,
  fetchRegionPreviews,
  fetchWeather,
  getLayerMode,
  getTelemetrySnapshot,
  isAppDomainError,
  isSaveRollbackArmed,
  type LayerMode,
  regions,
  saveFavorite,
  subscribeTelemetry,
  switchLayerMode,
  type TelemetrySnapshot,
  type Weather,
} from './api';

const LAYER_MODES: readonly { readonly id: LayerMode; readonly label: string }[] = [
  { id: 'live', label: '🌐 Live API' },
  { id: 'chaos', label: '🎲 Chaos Sim' },
  { id: 'offline', label: '✈️ Offline' },
];

const formatPopulation = (n: number) =>
  n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : `${Math.round(n / 1e3)}K`;

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

const errorHeadline = (error: unknown): { icon: string; badge: string; hint?: string } => {
  if (isAppDomainError(error)) {
    switch (error._tag) {
      case 'RegionTimeoutError':
        return {
          icon: '⏱️',
          badge: error._tag,
          hint: 'Chaos Layer timed out on Oceania’s 1st request. Tap Try again to succeed.',
        };
      case 'OfflineError':
        return {
          icon: '✈️',
          badge: error._tag,
          hint: error.hint,
        };
      case 'WeatherDecodeError':
        return {
          icon: '🧬',
          badge: error._tag,
          hint: error.issue,
        };
      case 'WeatherApiError':
        return {
          icon: '🌐',
          badge: error._tag,
          hint: 'Effect retried transient failures with exponential backoff before surfacing this.',
        };
      case 'SyncConflictError':
        return {
          icon: '⚡',
          badge: error._tag,
        };
    }
  }
  return { icon: '⚠️', badge: 'RuntimeError' };
};

// Bridges Solid 2.0's reactive computation lifecycle (`onCleanup`) to Effect v4's
// fiber interruption (`AbortSignal`). Tapping rapidly cancels superseded HTTP/timers.
function runCancellable<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  onCleanup(() => controller.abort());
  return fn(controller.signal);
}

export const App = () => {
  const [layerMode, setLayerMode] = createSignal<LayerMode>(getLayerMode());
  const [region, setRegion] = createSignal('europe');
  const [drawerOpen, setDrawerOpen] = createSignal(true);
  const [rollbackArmed, setRollbackArmed] = createSignal(isSaveRollbackArmed());
  const [rollbackBanner, setRollbackBanner] = createSignal<string | null>(null);

  // External push subscription from Effect's TelemetryLoggerLayer -> Solid signal
  const [telemetry, setTelemetry] = createSignal<TelemetrySnapshot>(getTelemetrySnapshot(), {
    ownedWrite: true,
  });
  onSettled(() => subscribeTelemetry(setTelemetry));

  // Async is just a memo that returns a promise — backed by Effect's ManagedRuntime.
  // Reading `layerMode()` automatically re-runs queries against the newly swapped Layer!
  const cities = createMemo<readonly City[]>(() => {
    layerMode();
    const activeRegion = region();
    return runCancellable((signal) => fetchCities(activeRegion, signal));
  });

  // A signal initialised from a function: defaults to the region's first city,
  // re-derives when the region changes, and can still be set by a tap.
  const [cityId, setCityId] = createSignal<string>(() => cities()[0]?.id ?? 'lisbon');
  const city = createMemo(() => cities().find((c) => c.id === cityId()) ?? cities()[0]);

  const weather = createMemo<Weather>(() => {
    layerMode();
    const id = cityId();
    return runCancellable((signal) => fetchWeather(id, signal));
  });

  // Bounded concurrency (`Effect.all` with `{ concurrency: 3 }`) loads row badges in parallel
  const previews = createMemo<Readonly<Record<string, Weather>>>(() => {
    layerMode();
    const activeRegion = region();
    return runCancellable((signal) => fetchRegionPreviews(activeRegion, signal));
  });

  // Optimistic state: shows the expected value at once, persisted via Effect + ApplicationSettings
  const [favorites, setFavorites] = createOptimisticStore<string[]>(
    () => {
      layerMode();
      return runCancellable((signal) => fetchFavorites(signal));
    },
    [],
  );
  const [saving, setSaving] = createOptimistic(false);

  const toggleFavorite = action(function* (id: string) {
    const add = !favorites.includes(id);
    setRollbackBanner(null);
    setSaving(true);
    setFavorites((list) => {
      if (add) list.push(id);
      else list.splice(list.indexOf(id), 1);
    });
    try {
      yield saveFavorite(id, add);
    } catch (err) {
      setRollbackBanner(errorMessage(err));
    } finally {
      setRollbackArmed(isSaveRollbackArmed());
    }
    refresh(favorites);
  });

  const handleSelectMode = (next: LayerMode) => {
    if (latest(layerMode) === next) return;
    setRollbackBanner(null);
    switchLayerMode(next);
    setLayerMode(next);
  };

  const handleBustCache = action(function* (clearSnapshots: boolean) {
    yield bustWeatherCache(clearSnapshots);
    affects(weather);
    affects(previews);
    refresh(weather);
    refresh(previews);
  });

  const handleToggleRollbackArm = () => {
    const next = !rollbackArmed();
    armSaveRollback(next);
    setRollbackArmed(next);
    if (!next) setRollbackBanner(null);
  };

  // latest() reads a value that is still in flight, so taps highlight immediately.
  const regionName = () => regions.find((r) => r.id === latest(region))?.name ?? 'Region';

  const statsSummary = () => {
    const s = telemetry().stats;
    return `⚡ ${s.cacheHits} hits · 🔄 ${s.retries} retries · 🛑 ${s.interruptions} aborts · 💾 ${s.persistedOps} kv`;
  };

  return (
    <gridlayout rows="auto, auto, auto, auto, *, auto" class="page">
      {/* Header */}
      <gridlayout row="0" columns="*, auto" class="header">
        <stacklayout col="0">
          <label text="Explore" class="title" />
          <label text="Solid 2.0 · Effect v4 · NativeScript" class="subtitle" />
        </stacklayout>
        <Show when={saving()}>
          <label col="1" text="Saving…" class="saving" />
        </Show>
      </gridlayout>

      {/* Effect v4 Layer Switcher (`Live` | `Chaos` | `Offline`) */}
      <gridlayout row="1" columns="*, *, *" class="mode-bar">
        <For each={LAYER_MODES}>
          {(m, index) => (
            <label
              col={index()}
              text={m.label}
              class={latest(layerMode) === m.id ? 'mode-pill mode-pill-active' : 'mode-pill'}
              on:tap={() => handleSelectMode(m.id)}
            />
          )}
        </For>
      </gridlayout>

      {/* Optimistic Rollback Notification Banner */}
      <gridlayout row="2">
        <Show when={rollbackBanner()}>
          {(msg) => (
            <gridlayout columns="*, auto" class="rollback-banner">
              <label col="0" text={`↩️ ${msg()}`} textWrap="true" class="rollback-text" />
              <label
                col="1"
                text="✕"
                class="rollback-dismiss"
                on:tap={() => setRollbackBanner(null)}
              />
            </gridlayout>
          )}
        </Show>
      </gridlayout>

      {/* Region Tabs */}
      <scrollview row="3" orientation="horizontal" scrollBarIndicatorVisible="false">
        <stacklayout orientation="horizontal" class="tabs">
          <For each={regions}>
            {(r) => (
              <label
                text={r.name}
                class={latest(region) === r.id ? 'tab tab-active' : 'tab'}
                on:tap={() => setRegion(r.id)}
              />
            )}
          </For>
        </stacklayout>
      </scrollview>

      {/* Main Async Content Boundary (<Errored> + <Loading>) */}
      <gridlayout row="4">
        <Errored
          fallback={(err, reset) => {
            const [retrying, setRetrying] = createSignal(false);
            const retry = () => {
              // flush() paints "Retrying…" now; reset() then holds this view until the retry lands.
              setRetrying(true);
              flush();
              reset();
            };
            const switchToLive = () => {
              handleSelectMode('live');
              flush();
              reset();
            };
            const meta = () => errorHeadline(err());
            return (
              <stacklayout class="state">
                <label text={meta().icon} class="state-icon" />
                <label text={meta().badge} class="error-tag" />
                <label text={errorMessage(err())} textWrap="true" class="state-text" />
                <Show when={meta().hint}>
                  {(hint) => <label text={hint()} textWrap="true" class="state-hint" />}
                </Show>
                <stacklayout orientation="horizontal" horizontalAlignment="center">
                  <button
                    text={retrying() ? 'Retrying…' : 'Try again'}
                    class="retry"
                    on:tap={() => retry()}
                  />
                  <Show when={latest(layerMode) === 'offline'}>
                    <button
                      text="Go Live"
                      class="retry retry-secondary"
                      on:tap={() => switchToLive()}
                    />
                  </Show>
                </stacklayout>
              </stacklayout>
            );
          }}
        >
          <Loading
            fallback={
              <stacklayout class="state">
                <activityindicator busy="true" class="spinner" />
                <label text={`Loading ${regionName()}…`} class="state-text" />
              </stacklayout>
            }
          >
            <gridlayout rows="*, auto">
              <scrollview row="0" opacity={isPending(() => cities()) ? 0.45 : 1}>
                <stacklayout class="list">
                  <For each={cities()}>
                    {(c) => (
                      <gridlayout
                        columns="*, auto, auto"
                        class={latest(cityId) === c.id ? 'row row-active' : 'row'}
                      >
                        <stacklayout col="0" on:tap={() => setCityId(c.id)}>
                          <label text={c.name} class="row-title" />
                          <label
                            text={`${c.country} · ${formatPopulation(c.population)}`}
                            class="row-detail"
                          />
                        </stacklayout>

                        {/* Concurrent region weather preview badge (`Effect.all` concurrency: 3) */}
                        <stacklayout
                          col="1"
                          verticalAlignment="center"
                          on:tap={() => setCityId(c.id)}
                        >
                          <Loading fallback={<label text="···" class="preview-pill" />}>
                            <Show when={previews()[c.id]}>
                              {(w) => (
                                <label
                                  text={`${w().icon} ${w().temp}°`}
                                  class="preview-pill"
                                />
                              )}
                            </Show>
                          </Loading>
                        </stacklayout>

                        <label
                          col="2"
                          text={favorites.includes(c.id) ? '★' : '☆'}
                          class="star"
                          on:tap={() => toggleFavorite(c.id)}
                        />
                      </gridlayout>
                    )}
                  </For>
                </stacklayout>
              </scrollview>

              {/* Active City Weather Card (`Schema.Class` instance + source badge) */}
              <gridlayout row="1">
                <Loading fallback={<label text="Fetching weather…" class="card card-empty" />}>
                  <gridlayout
                    rows="auto, auto"
                    columns="auto, *, auto"
                    class="card"
                    opacity={isPending(() => weather()) ? 0.5 : 1}
                  >
                    <label row="0" rowSpan="2" col="0" text={weather().icon} class="card-icon" />
                    <stacklayout row="0" col="1">
                      <stacklayout orientation="horizontal">
                        <label text={city()?.name ?? ''} class="card-title" />
                        <label text={weather().sourceLabel} class="source-badge" />
                      </stacklayout>
                      <label text={weather().sky} class="card-detail" />
                    </stacklayout>
                    <label
                      row="0"
                      rowSpan="2"
                      col="2"
                      text={`${weather().temp}°`}
                      class="card-temp"
                    />
                    <label
                      row="1"
                      col="1"
                      text={weather().metricsLine}
                      class="card-metrics"
                    />
                  </gridlayout>
                </Loading>
              </gridlayout>
            </gridlayout>
          </Loading>
        </Errored>
      </gridlayout>

      {/* Collapsible Live Effect v4 Fiber & Telemetry Strip */}
      <stacklayout row="5" class="telemetry-panel">
        <gridlayout
          columns="auto, *, auto"
          class="telemetry-header"
          on:tap={() => setDrawerOpen((open) => !open)}
        >
          <label col="0" text="Effect v4" class="telemetry-title" />
          <label col="1" text={statsSummary()} class="telemetry-stats" />
          <label col="2" text={drawerOpen() ? '▾' : '▴'} class="telemetry-chevron" />
        </gridlayout>

        <Show when={drawerOpen()}>
          <stacklayout class="telemetry-body">
            <scrollview orientation="horizontal" scrollBarIndicatorVisible="false">
              <stacklayout orientation="horizontal" class="telemetry-actions">
                <label
                  text="🧹 Bust Cache"
                  class="action-chip"
                  on:tap={() => handleBustCache(false)}
                />
                <label
                  text="💥 Test ★ Rollback"
                  class={rollbackArmed() ? 'action-chip action-chip-armed' : 'action-chip'}
                  on:tap={() => handleToggleRollbackArm()}
                />
                <label
                  text="🗑 Wipe KV"
                  class="action-chip"
                  on:tap={() => handleBustCache(true)}
                />
                <label
                  text="Clear Log"
                  class="action-chip"
                  on:tap={() => clearTelemetryEntries()}
                />
              </stacklayout>
            </scrollview>

            <scrollview class="telemetry-log">
              <stacklayout>
                <For
                  each={telemetry().entries}
                  fallback={
                    <label
                      text="Tap regions, cities, or ★ to observe Effect v4 fibers…"
                      class="telemetry-empty"
                    />
                  }
                >
                  {(entry) => (
                    <gridlayout columns="auto, auto, *" class="telemetry-row">
                      <label col="0" text={entry.time} class="telemetry-time" />
                      <label
                        col="1"
                        text={entry.badge}
                        class={`telemetry-badge kind-${entry.kind}`}
                      />
                      <label
                        col="2"
                        text={
                          entry.durationMs !== undefined
                            ? `${entry.message} (${entry.durationMs}ms)`
                            : entry.message
                        }
                        class="telemetry-msg"
                      />
                    </gridlayout>
                  )}
                </For>
              </stacklayout>
            </scrollview>
          </stacklayout>
        </Show>
      </stacklayout>
    </gridlayout>
  );
};
