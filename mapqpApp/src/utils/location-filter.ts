// GPS readings are often correlated, especially indoors. Keep only recent readings and
// give newer and more accurate fixes more influence without claiming extra precision
// merely because several readings agree.
export const LOCATION_SAMPLE_MAX_AGE_MS = 10_000;

export type LocationSample = {
  latitude: number;
  longitude: number;
  accuracy: number | null;
  timestamp: number;
};

export type LocationFilterState<T extends LocationSample> = {
  samples: T[];
  lastTimestamp?: number;
};

export function createLocationFilterState<T extends LocationSample>(): LocationFilterState<T> {
  return { samples: [] };
}

function estimate<T extends LocationSample>(samples: T[], now: number): T | null {
  if (!samples.length) return null;
  let weightSum = 0, latitude = 0, longitude = 0, accuracy = 0, unknownAccuracy = false;
  const weights: number[] = [];
  for (const sample of samples) {
    // Missing or invalid accuracy is not a highly accurate fix.
    const knownAccuracy = sample.accuracy != null && Number.isFinite(sample.accuracy) && sample.accuracy > 0;
    const uncertainty = knownAccuracy ? sample.accuracy! : 100;
    if (!knownAccuracy) unknownAccuracy = true;
    const quality = Math.max(5, Math.min(uncertainty, 100));
    const weight = Math.exp(-(now - sample.timestamp) / 3000) / (quality * quality);
    weights.push(weight);
    weightSum += weight;
    latitude += weight * sample.latitude;
    longitude += weight * sample.longitude;
    accuracy += weight * uncertainty;
  }
  latitude /= weightSum;
  longitude /= weightSum;
  // Include disagreement between the contributing fixes, since averaging locations
  // does not make their reported accuracy independent or remove movement lag.
  const radians = Math.PI / 180;
  let spread = 0;
  samples.forEach((sample, index) => {
    const dLat = (sample.latitude - latitude) * radians;
    const dLng = (sample.longitude - longitude) * radians;
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(latitude * radians) *
      Math.cos(sample.latitude * radians) * Math.sin(dLng / 2) ** 2;
    spread += weights[index] * 12_742_000 * Math.asin(Math.sqrt(Math.min(1, a)));
  });
  return { ...samples[samples.length - 1], latitude, longitude,
    accuracy: unknownAccuracy ? 0 : (accuracy + spread) / weightSum };
}

export function expireLocationSamples<T extends LocationSample>(state: LocationFilterState<T>, now: number) {
  const samples = state.samples.filter(sample => sample.timestamp <= now && now - sample.timestamp < LOCATION_SAMPLE_MAX_AGE_MS);
  const next = { ...state, samples };
  return { state: next, coordinates: estimate(samples, now) };
}

export function addLocationSample<T extends LocationSample>(state: LocationFilterState<T>, sample: T, now: number) {
  const current = expireLocationSamples(state, now).state;
  if (!Number.isFinite(sample.timestamp) || sample.timestamp > now || now - sample.timestamp >= LOCATION_SAMPLE_MAX_AGE_MS ||
      (current.lastTimestamp !== undefined && sample.timestamp <= current.lastTimestamp) ||
      !Number.isFinite(sample.latitude) || Math.abs(sample.latitude) > 90 ||
      !Number.isFinite(sample.longitude) || Math.abs(sample.longitude) > 180) {
    return { state: current, coordinates: null };
  }
  const next = { samples: [...current.samples, sample], lastTimestamp: sample.timestamp };
  return { state: next, coordinates: estimate(next.samples, now) };
}
