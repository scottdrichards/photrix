import { useCallback, useEffect, useMemo, useState } from "react";
import { cx } from "../../cx";
import { Spinner } from "../../Spinner";
import css from "./MapFilter.module.css";
import Feature from "ol/Feature";
import { boundingExtent } from "ol/extent";
import LineString from "ol/geom/LineString";
import Point from "ol/geom/Point";
import "ol/ol.css";
import { fromLonLat } from "ol/proj";
import { buildGeoPointThumbnailUrl } from "../../api";
import type { GeoPoint } from "../../api";
import type { GeoBoundsLike as GeoBounds } from "@photrix/filter-contract";
import {
  buildAgeLegend,
  buildAgeScale,
  colorForDate,
  formatAgeRangeLabel,
  pointDate,
} from "./MapFilter.age";
import { selectRepresentatives } from "./MapFilter.representatives";
import { MapPhotoMarkers, type MapRepresentative } from "./MapPhotoMarkers";
import { useFilter } from "../filter/FilterContext";
import { useGeotaggedPoints } from "./MapFilter.points";
import { boundsEqual, useOpenLayersMap } from "./MapFilter.olMap";

type MapFilterProps = {
  compact?: boolean;
};

/** Pin identity that survives a pan, so an unchanged marker is not remounted. */
const pointKey = (point: GeoPoint) =>
  `${point.latitude.toFixed(5)},${point.longitude.toFixed(5)}`;

const maybeBoundsEqual = (
  a: GeoBounds | null | undefined,
  b: GeoBounds | null | undefined,
) => {
  if (!a && !b) {
    return true;
  }
  return boundsEqual(a ?? null, b ?? null);
};

export const MapFilter: React.FC<MapFilterProps> = ({ compact = false }) => {
  const { filter, setFilter } = useFilter();
  const { locationBounds } = filter;
  const normalizedLocationBounds = locationBounds ?? undefined;

  const [mapElement, setMapElement] = useState<HTMLDivElement | null>(null);
  const [pendingLocationBounds, setPendingLocationBounds] = useState<
    GeoBounds | undefined
  >(normalizedLocationBounds);
  const [hasFitted, setHasFitted] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [showMovementPath, setShowMovementPath] = useState(false);
  const [representatives, setRepresentatives] = useState<MapRepresentative[]>([]);

  const mapElementRef = useCallback((element: HTMLDivElement | null) => {
    setMapElement(element);
  }, []);

  const { points, loading, error, truncated, pinSummary } = useGeotaggedPoints(
    filter,
    normalizedLocationBounds,
  );

  const { mapInstance, vectorSource, pathSource, viewEpoch } = useOpenLayersMap(mapElement, {
    bounds: normalizedLocationBounds,
    onUserMovedTo: setPendingLocationBounds,
    onFittedToBounds: () => setHasFitted(true),
  });

  const showOverlay = loading && (vectorSource?.getFeatures().length ?? 0) === 0;

  const ageScale = useMemo(() => buildAgeScale(points), [points]);
  const ageLegend = useMemo(() => buildAgeLegend(ageScale), [ageScale]);

  useEffect(() => {
    if (maybeBoundsEqual(pendingLocationBounds, normalizedLocationBounds)) {
      return;
    }

    setFilter({ locationBounds: pendingLocationBounds });
  }, [normalizedLocationBounds, pendingLocationBounds, setFilter]);

  useEffect(() => {
    setPendingLocationBounds(normalizedLocationBounds);
  }, [normalizedLocationBounds]);

  useEffect(() => {
    if (!locationBounds) {
      mapInstance?.set("userInteracted", false);
      mapInstance?.set("lastBounds", null);
    }
  }, [locationBounds, mapInstance]);

  useEffect(() => {
    if (!mapInstance || !vectorSource) {
      return;
    }

    vectorSource.clear();
    // Draw oldest-first so newer pins are added to the source last and paint
    // on top when pins overlap or sit close together. Undated pins have no
    // place on the age ramp, so they're treated as oldest and sit on bottom.
    const orderedPoints = [...points].sort(
      (a, b) => (pointDate(a) ?? Number.NEGATIVE_INFINITY) - (pointDate(b) ?? Number.NEGATIVE_INFINITY),
    );
    const features = orderedPoints.map((point) => {
      const feature = new Feature({
        geometry: new Point(fromLonLat([point.longitude, point.latitude])),
      });
      // Read back by the layer's style function to pick the age-ramp colour.
      feature.set("color", colorForDate(ageScale, pointDate(point)));
      return feature;
    });

    vectorSource.addFeatures(features);

    if (!points.length) {
      setHasFitted(false);
      return;
    }

    if (!hasFitted) {
      const extent = boundingExtent(
        features.map((feature) => (feature.getGeometry() as Point).getCoordinates()),
      );
      mapInstance
        .getView()
        .fit(extent, { padding: [24, 24, 24, 24], maxZoom: 20, duration: 200 });
      setHasFitted(true);
    }
  }, [ageScale, hasFitted, mapInstance, points, vectorSource]);

  // Movement path: pins in date order, joined into one line. Only pins that
  // carry a date can be placed on a timeline, so undated ones sit it out.
  useEffect(() => {
    if (!pathSource) {
      return;
    }
    pathSource.clear();
    if (!showMovementPath) {
      return;
    }
    const dated = points
      .flatMap((point) => {
        const date = pointDate(point);
        return date === undefined ? [] : [{ point, date }];
      })
      .sort((a, b) => a.date - b.date);
    if (dated.length < 2) {
      return;
    }
    pathSource.addFeatures([
      new Feature({
        geometry: new LineString(
          dated.map(({ point }) => fromLonLat([point.longitude, point.latitude])),
        ),
      }),
    ]);
  }, [pathSource, points, showMovementPath]);

  // Representative photos, chosen in pixel space so the result can neither
  // crowd the map nor scale with the pin count. Fullscreen only: the compact
  // map has no room for them.
  useEffect(() => {
    if (!isFullscreen || !mapInstance) {
      setRepresentatives([]);
      return;
    }
    const size = mapInstance.getSize();
    if (!size) {
      setRepresentatives([]);
      return;
    }
    const [width, height] = size;

    const candidates = points.flatMap((point) => {
      const pixel = mapInstance.getPixelFromCoordinate(
        fromLonLat([point.longitude, point.latitude]),
      );
      if (!pixel) return [];
      return [
        {
          key: pointKey(point),
          x: pixel[0],
          y: pixel[1],
          weight: point.count ?? 1,
          point,
        },
      ];
    });

    const selected = selectRepresentatives(candidates, { width, height });
    // Render oldest-first: MapPhotoMarkers keeps this array order when it
    // creates OpenLayers overlays, and overlays added later paint on top, so
    // the newest thumbnail wins whenever two representative pins overlap.
    const orderedSelected = [...selected].sort(
      (a, b) =>
        (pointDate(a.point) ?? Number.NEGATIVE_INFINITY) -
        (pointDate(b.point) ?? Number.NEGATIVE_INFINITY),
    );

    setRepresentatives(
      orderedSelected.map(({ key, point }) => ({
        key,
        coordinate: fromLonLat([point.longitude, point.latitude]),
        thumbnailUrl: point.path ? buildGeoPointThumbnailUrl(point) : undefined,
        label: point.name || point.path,
        color: colorForDate(ageScale, pointDate(point)),
      })),
    );
  }, [ageScale, isFullscreen, mapInstance, points, viewEpoch]);

  const clearMapFilter = () => {
    setPendingLocationBounds(undefined);
    setHasFitted(false);
  };

  const handleRepresentativeSelect = useCallback(
    (item: MapRepresentative) => {
      const view = mapInstance?.getView();
      if (!view) return;
      view.setCenter(item.coordinate);
      view.setZoom(Math.max(view.getZoom() ?? 0, 14));
      mapInstance?.set("userInteracted", true);
    },
    [mapInstance],
  );

  // Leaving fullscreen drops the representatives immediately rather than
  // letting a stale set linger over the compact map for a frame.
  const toggleFullscreen = () => {
    setIsFullscreen((previous) => {
      if (previous) setRepresentatives([]);
      return !previous;
    });
  };

  useEffect(() => {
    if (!isFullscreen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setIsFullscreen(false);
        setRepresentatives([]);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isFullscreen]);

  return (
    <div
      className={cx(
        css.card,
        compact && !isFullscreen ? css.compactCard : undefined,
        isFullscreen ? css.fullscreenCard : undefined,
      )}
    >
      <div className={css.headerRow}>
        <small>Map filter</small>
        <div className={css.actions}>
          {locationBounds ? (
            <button className="btn btn-sm" onClick={clearMapFilter}>
              Clear map filter
            </button>
          ) : null}
          <button
            className="btn btn-sm"
            onClick={toggleFullscreen}
            aria-pressed={isFullscreen}
          >
            {isFullscreen ? "Exit fullscreen" : "Explore fullscreen"}
          </button>
        </div>
      </div>

      <div className={css.mapShell}>
        <div
          ref={mapElementRef}
          className={cx(
            css.map,
            compact && !isFullscreen ? css.compactMap : undefined,
            isFullscreen ? css.fullscreenMap : undefined,
          )}
        />
        <MapPhotoMarkers
          map={mapInstance}
          items={representatives}
          onSelect={handleRepresentativeSelect}
        />
        {ageLegend.length > 0 ? (
          <div className={css.legend}>
            <small className={css.legendTitle}>{formatAgeRangeLabel(ageScale)}</small>
            <div className={css.legendStrip} aria-hidden="true">
              {ageLegend.map((step) => (
                <span
                  key={step.color}
                  className={css.legendSwatch}
                  style={{ background: step.color }}
                  title={step.label}
                />
              ))}
            </div>
            <div className={css.legendScale}>
              <small>older</small>
              <small>newer</small>
            </div>
          </div>
        ) : null}
        {showOverlay ? (
          <div className={css.overlay}>
            <Spinner label="Loading map data" />
          </div>
        ) : null}
      </div>

      <div className={css.statusRow}>
        <small>{pinSummary}</small>
        <button
          className={cx("btn", "btn-sm", css.movementToggle)}
          onClick={() => setShowMovementPath((shown) => !shown)}
          aria-pressed={showMovementPath}
          title="Trace these pins in date order"
        >
          ✈︎
        </button>
        {error ? <small className={css.error}>{error}</small> : null}
        {truncated ? (
          <small className={css.description}>
            Limited to current slice for performance.
          </small>
        ) : null}
      </div>
    </div>
  );
};
