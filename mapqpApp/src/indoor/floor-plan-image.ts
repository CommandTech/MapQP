import { Asset } from "expo-asset";
import { File } from "expo-file-system";

// Android release images can resolve to drawable resource names rather than files. Copy those
// resources to the asset cache first so File can read the same bytes as in development and iOS.
export async function readFloorPlanImage(imageModule: number): Promise<string> {
  let localUri = (await Asset.fromModule(imageModule).downloadAsync()).localUri;
  if (localUri && /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(localUri)) {
    localUri = (await Asset.fromURI(`file:///android_res/drawable/${localUri}.png`).downloadAsync()).localUri;
  }
  if (!localUri) throw new Error("Floor plan asset has no local file");
  return `data:image/png;base64,${await new File(localUri).base64()}`;
}
