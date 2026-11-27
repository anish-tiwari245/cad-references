import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/adminAuth";
import { ADD_ID_RE } from "@/lib/entryBuilder";
import { getPendingById, saveThumbnail, thumbnailPath } from "@/lib/store";

const DRAFT_THUMBNAIL_TTL_SECONDS = 24 * 60 * 60;
const MAX_UPLOAD_BYTES = 4_000_000;
const ALLOWED_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

function bad(error: string, status = 400) {
  return NextResponse.json({ ok: false, error }, { status });
}

// Admin uploads their own picture of the robot (e.g. a screenshot) instead of
// relying on the automatic Onshape render. Same id/ownership rules as the
// Onshape preview fetch: a draft id for a new/edited file, or an existing
// pending submission's id.
export async function POST(request: Request) {
  const denied = await requireAdmin(request);
  if (denied) return denied;

  let formData: FormData;
  try {
    formData = await request.formData();
  } catch {
    return bad("Invalid form data.");
  }

  const id = formData.get("id");
  if (typeof id !== "string" || !id) return bad("Missing id.");

  const isDraft = ADD_ID_RE.test(id);
  if (!isDraft && !(await getPendingById(id))) {
    return bad("That submission no longer exists.", 404);
  }

  const file = formData.get("file");
  if (!(file instanceof File)) return bad("Missing file.");
  if (!ALLOWED_TYPES.has(file.type)) return bad("Image must be PNG, JPEG, WEBP, or GIF.");
  if (file.size === 0 || file.size > MAX_UPLOAD_BYTES) return bad(`Image must be under ${Math.round(MAX_UPLOAD_BYTES / 1_000_000)} MB.`);

  const bytes = Buffer.from(await file.arrayBuffer());
  const saved = await saveThumbnail(
    id,
    { contentType: file.type, data: bytes.toString("base64") },
    // Nothing owns a draft's image yet, so let it expire if the form is abandoned.
    isDraft ? DRAFT_THUMBNAIL_TTL_SECONDS : undefined
  );

  return NextResponse.json({ ok: true, thumbnail: thumbnailPath(id, saved.v) });
}
