/** Mean radius of the Earth, in km. */
const EARTH_RADIUS_KM = 6371;

/** Great-circle distance between two points, in km (the haversine formula). */
export const haversineKm = (
  aLat: number,
  aLon: number,
  bLat: number,
  bLon: number,
): number => {
  const toRad = Math.PI / 180;
  const dLat = (bLat - aLat) * toRad;
  const dLon = (bLon - aLon) * toRad;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(aLat * toRad) * Math.cos(bLat * toRad) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
};
