import { MAX_PHOTO_BYTES, photosSchema, type PhotoInput } from "../shared/schema.js";
import { plainText } from "./xml.js";

export type NewPhoto = { caption: string; type: string; data: Buffer };
export type KeptPhoto = { caption: string; id: string };
export type PhotoWrite = NewPhoto | KeptPhoto;

function invalid(message: string) { return Object.assign(new Error(message), { status: 400, expose: true }); }
// Trust the bytes, not a client-supplied type. SVG is deliberately unsupported: it can carry scripts.
function detectType(data: Buffer) {
  if (data.length > 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg";
  if (data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (data.toString("latin1", 0, 4) === "RIFF" && data.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  return undefined;
}
function toWrite(photo: PhotoInput): PhotoWrite {
  const caption = plainText(photo.caption);
  if ("id" in photo) return { id: photo.id, caption };
  const data = Buffer.from(photo.data, "base64");
  if (data.length > MAX_PHOTO_BYTES) throw invalid("Ein Foto ist zu groß. Bitte ein kleineres auswählen.");
  const type = detectType(data);
  if (!type) throw invalid("Ein Foto hat ein unbekanntes Format. Möglich sind JPG, PNG und WebP.");
  return { caption, type, data };
}
/** undefined means "leave the photos alone", so older open tabs cannot wipe them by saving text. */
export function parsePhotos(input: unknown): PhotoWrite[] | undefined {
  return input === undefined ? undefined : photosSchema.parse(input).map(toWrite);
}
