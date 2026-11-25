import { createEnv } from "@t3-oss/env-nextjs";
import { z } from "zod";

/** Validated env. Set `SKIP_ENV_VALIDATION` to skip (e.g. Docker builds); empty strings count as unset. */
export const env = createEnv({
  server: {
    DATABASE_URL: z.string().min(1),
    DATABASE_AUTH_TOKEN: z.string().optional(),
    // Hosted build only: Supabase Storage for uploaded files (the service_role key is server-only).
    SUPABASE_URL: z.string().url().optional(),
    SUPABASE_SERVICE_ROLE_KEY: z.string().optional(),
    CAMPD_API: z.string().min(1).optional(),
    OPENROUTER_API_KEY: z.string().optional(),
    OPENROUTER_MODEL: z.string().optional(),
    // "true" on the hosted (Vercel) build: its filesystem is read-only and has no Python.
    READ_ONLY: z
      .enum(["true", "false"])
      .default("false")
      .transform((v) => v === "true"),
    NODE_ENV: z
      .enum(["development", "test", "production"])
      .default("development"),
  },
  client: {
    NEXT_PUBLIC_CARTO_API: z.string().optional(),
  },
  // Destructured by hand: edge runtimes and the client can't enumerate `process.env`.
  runtimeEnv: {
    DATABASE_URL: process.env.DATABASE_URL,
    DATABASE_AUTH_TOKEN: process.env.DATABASE_AUTH_TOKEN,
    SUPABASE_URL: process.env.SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY,
    CAMPD_API: process.env.CAMPD_API,
    OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY,
    OPENROUTER_MODEL: process.env.OPENROUTER_MODEL,
    READ_ONLY: process.env.READ_ONLY,
    NODE_ENV: process.env.NODE_ENV,
    NEXT_PUBLIC_CARTO_API: process.env.NEXT_PUBLIC_CARTO_API,
  },
  skipValidation: !!process.env.SKIP_ENV_VALIDATION,
  emptyStringAsUndefined: true,
});
