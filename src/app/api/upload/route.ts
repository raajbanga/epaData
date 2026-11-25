import { env } from "~/env";
import { canImport, checkUploadFile } from "~/lib/data-import";
import { importUpload, parseUpload, previewUpload } from "~/server/data-import";
import { readIncomingUpload } from "~/server/storage";

/** Large imports write tens of thousands of rows. */
export const maxDuration = 300;

/** The upload to read: JSON `{ path, name, commit }` for a file already in Storage, or multipart `file`. */
async function readRequest(req: Request) {
  if (req.headers.get("content-type")?.includes("application/json")) {
    const { path, name, commit } = (await req.json()) as {
      path?: unknown;
      name?: unknown;
      commit?: unknown;
    };
    if (typeof path !== "string" || typeof name !== "string") {
      throw new RangeError("Expected the uploaded file's path and name.");
    }
    const bytes = await readIncomingUpload(path);
    return {
      name,
      bytes,
      original: path as string | Buffer,
      commit: commit === true,
    };
  }
  const form = await req.formData();
  const file = form.get("file");
  if (!(file instanceof File)) throw new RangeError("No file provided.");
  const bytes = Buffer.from(await file.arrayBuffer());
  return {
    name: file.name,
    bytes,
    original: bytes,
    commit: form.get("commit") === "true",
  };
}

/** An uploaded file → validation report; with `commit`, stores the approved records instead. */
export async function POST(req: Request) {
  if (env.READ_ONLY) {
    return Response.json(
      { error: "Uploads are disabled on the hosted read-only build." },
      { status: 403 },
    );
  }
  try {
    const { name, bytes, original, commit } = await readRequest(req);
    const invalid = checkUploadFile({ name, size: bytes.length });
    if (invalid) return Response.json({ error: invalid }, { status: 400 });

    const parsed = await parseUpload(name, bytes);
    if (!commit) return Response.json(await previewUpload(parsed));
    if (!canImport(parsed)) {
      return Response.json(
        { error: "The file has no records that can be imported." },
        { status: 400 },
      );
    }
    return Response.json(await importUpload(parsed, name, original));
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : "Upload failed." },
      { status: err instanceof RangeError ? 400 : 500 },
    );
  }
}
