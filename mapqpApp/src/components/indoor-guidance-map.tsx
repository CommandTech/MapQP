// The Indoor Guidance map: the floor plan overlay, the route, the confirmed location and development positioning layers.
// Shared by Indoor Guidance and the development positioning-only session.
import { Asset } from "expo-asset";
import { File } from "expo-file-system";
import { useEffect, useMemo, useState } from "react";
import { Text } from "react-native";
import type { BuildingPackage, IndoorNode } from "../indoor/building-types";
import type { PositionEstimate } from "../indoor/indoor-positioning";
import type { initialIndoorProgress } from "../indoor/indoor-progress";
import { floorOverlayInput } from "../indoor/private-data";
import { floorRouteFeatures, positioningFeatures, type ReviewFeature } from "../indoor/review-layers";
import type { IndoorReviewLayers } from "../indoor/review-layers";
import LocationMap, { type IndoorMapOverlay } from "./location-map";

export default function IndoorGuidanceMap({ pkg, floor, images, journey, recenter, estimate, positioningDoors, correctedLocation, extraFeatures,
  accessibilityMode, onOpenSettings, onToggleMute, onMapData }: {
  onMapData?: (overlay: IndoorMapOverlay | null, layers?: IndoorReviewLayers) => void;
  pkg: BuildingPackage;
  floor: BuildingPackage["floors"][number];
  images: Record<string, number>;
  journey?: ReturnType<typeof initialIndoorProgress>["journey"];
  recenter?: { lat: number; lng: number; key: number };
  estimate?: PositionEstimate;
  positioningDoors?: IndoorNode[];
  correctedLocation?: IndoorNode;
  // Development display only (positioning candidates, field checkpoints). Never evidence for any estimate.
  extraFeatures?: ReviewFeature[];
  accessibilityMode: boolean;
  onOpenSettings: () => void;
  onToggleMute: () => void;
}) {
  const placed = useMemo(() => floorOverlayInput(pkg, floor), [pkg, floor]);
  const asset = floor.plan ? images[floor.plan.asset] : undefined;
  const [image, setImage] = useState<{ asset: number; uri?: string }>();
  useEffect(() => {
    if (asset === undefined) return;
    let current = true;
    void (async () => {
      try {
        const file = await Asset.fromModule(asset).downloadAsync();
        if (!file.localUri) throw new Error("No floor image");
        const bytes = await new File(file.localUri).base64();
        if (current) setImage({ asset, uri: `data:image/png;base64,${bytes}` });
      } catch {
        if (current) setImage({ asset });
      }
    })();
    return () => { current = false; };
  }, [asset]);
  const overlay = useMemo<IndoorMapOverlay | null>(() => placed.placed && image?.asset === asset && image?.uri ?
    { imageUri: image.uri, corners: placed.alignment.corners, widthPx: placed.plan.widthPx,
      heightPx: placed.plan.heightPx, opacity: 1, dimOutside: true, fitKey: 1 } : null, [asset, image, placed]);
  const center = placed.placed ? placed.alignment.pixelToLatLng([placed.plan.widthPx / 2, placed.plan.heightPx / 2])
    : journey?.confirmed ?? pkg.nodes[0];
  const routeFeatures = useMemo(() => journey ? floorRouteFeatures(journey.route, floor.id,
    { completedTraversals: journey.completedTraversals, confirmed: journey.lastManual }) :
    correctedLocation?.floor === floor.id ? [{ type: "point" as const, point: correctedLocation,
      label: "Manually confirmed location", routeMarker: "confirmed" as const }] : undefined, [journey, floor.id, correctedLocation]);
  const layers = useMemo(() => routeFeatures || positioningDoors?.length || extraFeatures?.length ?
    { route: routeFeatures, positioning: [...positioningFeatures(floor.id, estimate, positioningDoors), ...(extraFeatures ?? [])] } : undefined,
  [routeFeatures, floor.id, estimate, positioningDoors, extraFeatures]);
  useEffect(() => {
    onMapData?.(overlay, layers);
  }, [onMapData, overlay, layers]);
  useEffect(() => () => { onMapData?.(null); }, [onMapData]);
  if (onMapData) return null;
  if (!center || !placed.placed || asset === undefined || (image?.asset === asset && !image?.uri)) {
    return <Text accessibilityRole="alert">Floor plan unavailable. Follow the instructions below.</Text>;
  }
  return <LocationMap latitude={center.lat} longitude={center.lng} accuracy={0}
    manualIndoor indoorRecenter={recenter} indoorOverlay={overlay} indoorReviewLayers={layers}
    onOpenSettings={onOpenSettings} onToggleMute={onToggleMute} accessibilityMode={accessibilityMode} />;
}
