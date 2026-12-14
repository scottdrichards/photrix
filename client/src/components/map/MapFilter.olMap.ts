import { useEffect, useRef, useState } from "react";
import Map from "ol/Map";
import View from "ol/View";
import TileLayer from "ol/layer/Tile";
import VectorLayer from "ol/layer/Vector";
import { fromLonLat, transformExtent } from "ol/proj";
import OSM from "ol/source/OSM";
import VectorSource from "ol/source/Vector";
import type { GeoBoundsLike as GeoBounds } from "@photrix/filter-contract";
import { markerStyleFor, movementPathStyle } from "./MapFilter.styles";

export const boundsEqual = (a: GeoBounds | null, b: GeoBounds | null) => {
  if (!a || !b) {
    return false;
  }
  const epsilon = 1e-4;
  return (
    Math.abs(a.north - b.north) < epsilon &&
    Math.abs(a.south - b.south) < epsilon &&
    Math.abs(a.east - b.east) < epsilon &&
    Math.abs(a.west - b.west) < epsilon
  );
};

type OpenLayersMapOptions = {
  /** The current bounds; the map fits to them when it is built. */
  bounds: GeoBounds | undefined;
  /** The user panned or zoomed the map to new bounds. */
  onUserMovedTo: (bounds: GeoBounds) => void;
  /** A newly built map was fitted to the bounds. */
  onFittedToBounds: () => void;
};

/**
 * Builds the OpenLayers map (base tiles, a movement-path layer under a pin
 * layer) on the given element, and reports moves the user made. Programmatic
 * moves, such as fitting to pins, are not reported. viewEpoch counts every
 * finished move, so pixel-space work can rerun after one.
 */
export const useOpenLayersMap = (
  mapElement: HTMLDivElement | null,
  { bounds, onUserMovedTo, onFittedToBounds }: OpenLayersMapOptions,
) => {
  const [mapInstance, setMapInstance] = useState<Map | null>(null);
  const [vectorSource, setVectorSource] = useState<VectorSource | null>(null);
  const [pathSource, setPathSource] = useState<VectorSource | null>(null);
  // Bumped on moveend so the representative selection re-runs against the new
  // pixel positions without re-running on unrelated renders.
  const [viewEpoch, setViewEpoch] = useState(0);
  // The map is built once per element and fits to the bounds current at that
  // moment; later bound changes move it through the caller's effects, not a
  // rebuild. Its listeners call the latest callbacks.
  const latestBoundsRef = useRef(bounds);
  latestBoundsRef.current = bounds;
  const callbacks = useRef({ onUserMovedTo, onFittedToBounds });
  callbacks.current = { onUserMovedTo, onFittedToBounds };

  useEffect(() => {
    if (!mapElement) {
      return;
    }

    const source = new VectorSource();
    const pathSource = new VectorSource();
    const baseLayer = new TileLayer({ source: new OSM() });
    // The path sits under the pins so pins stay clickable and legible over it.
    const pathLayer = new VectorLayer({ source: pathSource, style: movementPathStyle });
    const pinLayer = new VectorLayer({
      source,
      style: (feature) => markerStyleFor(feature.get("color") as string | undefined),
    });

    const map = new Map({
      target: mapElement,
      layers: [baseLayer, pathLayer, pinLayer],
      view: new View({
        center: fromLonLat([0, 30]),
        zoom: 2,
        minZoom: 0,
        maxZoom: 22,
      }),
    });

    requestAnimationFrame(() => {
      map.updateSize();
      const bounds = latestBoundsRef.current;
      if (bounds) {
        const extent = transformExtent(
          [bounds.west, bounds.south, bounds.east, bounds.north],
          "EPSG:4326",
          "EPSG:3857",
        );
        map.getView().fit(extent, { padding: [24, 24, 24, 24], maxZoom: 20 });
        callbacks.current.onFittedToBounds();
      }
    });

    const resizeObserver = new ResizeObserver(() => {
      map.updateSize();
    });
    resizeObserver.observe(mapElement);

    const notifyBounds = () => {
      const size = map.getSize();
      if (!size) {
        return;
      }
      const extent = map.getView().calculateExtent(size);
      const [west, south, east, north] = transformExtent(
        extent,
        "EPSG:3857",
        "EPSG:4326",
      );
      const nextBounds: GeoBounds = { west, east, north, south };

      if (!map.get("userInteracted")) {
        return;
      }

      const previousBounds = (map.get("lastBounds") as GeoBounds | null) ?? null;
      if (boundsEqual(previousBounds, nextBounds)) {
        map.set("userInteracted", false);
        return;
      }

      map.set("lastBounds", nextBounds);
      callbacks.current.onUserMovedTo(nextBounds);
      map.set("userInteracted", false);
    };

    const markUserInteraction = () => {
      map.set("userInteracted", true);
    };

    const viewport = map.getViewport();
    const handleWheel = () => markUserInteraction();
    viewport.addEventListener("wheel", handleWheel, { passive: true });

    map.on("pointerdrag", markUserInteraction);
    map.on("dblclick", markUserInteraction);
    map.on("singleclick", markUserInteraction);
    // Representative photos are positioned in pixel space, so any view change
    // invalidates the current selection.
    const bumpViewEpoch = () => setViewEpoch((epoch) => epoch + 1);

    map.on("moveend", notifyBounds);
    map.on("moveend", bumpViewEpoch);
    setMapInstance(map);
    setVectorSource(source);
    setPathSource(pathSource);

    return () => {
      resizeObserver.disconnect();
      viewport.removeEventListener("wheel", handleWheel);
      map.un("pointerdrag", markUserInteraction);
      map.un("dblclick", markUserInteraction);
      map.un("singleclick", markUserInteraction);
      map.un("moveend", notifyBounds);
      map.un("moveend", bumpViewEpoch);
      map.setTarget(undefined);
      setMapInstance(null);
      setVectorSource(null);
      setPathSource(null);
    };
  }, [mapElement]);

  return { mapInstance, vectorSource, pathSource, viewEpoch };
};
