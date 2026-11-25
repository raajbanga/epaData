import { createClient } from "@supabase/supabase-js";

import { env } from "~/env";

/**
 * Hosted build only (`SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` set; locally files are archived
 * under `uploads/`). Uploaded files live in the private Supabase Storage bucket `uploads`: the browser puts a file
 * under `incoming/` with a signed URL (Vercel caps request bodies at 4.5 MB), the server reads it
 * from there to validate and import, and an approved import moves it to `archive/`.
 */
const BUCKET = "uploads";

const client =
  env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY
    ? createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
        auth: { persistSession: false, autoRefreshToken: false },
      })
    : null;

/** Whether uploads go through Storage; without it the API takes the file in the request. */
export const storageEnabled = client !== null;

function bucket() {
  if (!client) throw new Error("Supabase Storage is not configured.");
  return client.storage.from(BUCKET);
}

const safeName = (fileName: string) => fileName.replace(/[^\w.-]/g, "_");

/** A signed URL the browser can PUT `fileName` to, and the path it will be stored at. */
export async function createIncomingUpload(fileName: string) {
  const path = `incoming/${crypto.randomUUID()}/${safeName(fileName)}`;
  const { data, error } = await bucket().createSignedUploadUrl(path);
  if (error) throw new Error(`Could not prepare the upload: ${error.message}`);
  return { path, signedUrl: data.signedUrl };
}

/** The bytes of an incoming upload (only paths under `incoming/` are readable this way). */
export async function readIncomingUpload(path: string) {
  if (!/^incoming\/[\w-]+\/[\w.-]+$/.test(path)) {
    throw new Error("Invalid upload path.");
  }
  const { data, error } = await bucket().download(path);
  if (error)
    throw new Error("The uploaded file could not be found; upload it again.");
  return Buffer.from(await data.arrayBuffer());
}

/** Moves an imported upload to `archive/`; returns its location, e.g. `uploads/archive/<id>_<name>`. */
export async function archiveUpload(
  path: string,
  datasetId: string,
  fileName: string,
) {
  const archived = `archive/${datasetId}_${safeName(fileName)}`;
  const { error } = await bucket().move(path, archived);
  if (error) throw new Error(`Could not archive the file: ${error.message}`);
  return `${BUCKET}/${archived}`;
}

/** Stores a file under `archive/` directly (uploads sent in the request body). */
export async function archiveBytes(
  bytes: Buffer,
  datasetId: string,
  fileName: string,
) {
  const archived = `archive/${datasetId}_${safeName(fileName)}`;
  const { error } = await bucket().upload(archived, bytes, { upsert: true });
  if (error) throw new Error(`Could not archive the file: ${error.message}`);
  return `${BUCKET}/${archived}`;
}
