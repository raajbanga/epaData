import { env } from "~/env";
import { checkUploadFile } from "~/lib/data-import";
import { createIncomingUpload, storageEnabled } from "~/server/storage";

/**
 * `{ name, size }` → where to put the file: `{ path, signedUrl }` for a direct upload to Supabase
 * Storage, or `{ direct: true }` when Storage isn't configured (the file then goes in the
 * `/api/upload` request itself).
 */
export async function POST(req: Request) {
  if (env.READ_ONLY) {
    return Response.json(
      { error: "Uploads are disabled on the hosted read-only build." },
      { status: 403 },
    );
  }
  const { name, size } = (await req.json()) as {
    name?: unknown;
    size?: unknown;
  };
  if (typeof name !== "string" || typeof size !== "number") {
    return Response.json(
      { error: "Expected a file name and size." },
      { status: 400 },
    );
  }
  const invalid = checkUploadFile({ name, size });
  if (invalid) return Response.json({ error: invalid }, { status: 400 });
  if (!storageEnabled) return Response.json({ direct: true });
  try {
    return Response.json(await createIncomingUpload(name));
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : "Upload failed." },
      { status: 500 },
    );
  }
}
