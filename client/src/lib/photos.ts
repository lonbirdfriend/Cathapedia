import { MAX_PHOTO_BYTES } from "@shared/schema";

// Tried in order until the result is small enough. Diagrams and handwriting stay legible at 1024 px.
const steps = [[1600, 0.85], [1600, 0.7], [1280, 0.7], [1024, 0.6]] as const;

function load(url: string) {
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("Dieses Bild lässt sich hier nicht öffnen. Am besten klappt es mit JPG oder PNG."));
    image.src = url;
  });
}
/**
 * Scales a photo down to a JPEG data URL. Redrawing it also drops the metadata of the
 * original file, including the GPS position that phones store in their pictures.
 */
export async function shrinkPhoto(file: File): Promise<string> {
  const url = URL.createObjectURL(file);
  try {
    const image = await load(url);
    for (const [edge, quality] of steps) {
      const scale = Math.min(1, edge / Math.max(image.naturalWidth, image.naturalHeight));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
      const context = canvas.getContext("2d");
      if (!context) break;
      // JPEG has no transparency; without this, transparent drawings would turn black.
      context.fillStyle = "#fff";
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      const data = canvas.toDataURL("image/jpeg", quality);
      if (data.startsWith("data:image/jpeg") && base64Of(data).length * 0.75 <= MAX_PHOTO_BYTES) return data;
    }
    throw new Error("Dieses Foto lässt sich nicht klein genug rechnen. Bitte ein anderes auswählen.");
  } finally { URL.revokeObjectURL(url); }
}
export const base64Of = (dataUrl: string) => dataUrl.slice(dataUrl.indexOf(",") + 1);
