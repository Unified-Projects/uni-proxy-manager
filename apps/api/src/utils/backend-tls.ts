import { X509Certificate } from "crypto";
import { mkdir, readFile, readdir, rm, writeFile } from "fs/promises";
import { join } from "path";
import { z } from "zod";

/**
 * Subdirectory of the certificates volume holding backend CA bundles. HAProxy
 * loads frontend certificates from the top level of that volume only, so
 * files in subdirectories are not mistaken for server certificates.
 */
export const BACKEND_CA_DIR = "backend-ca";

const PEM_CERTIFICATE_PATTERN =
  /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;

const HOSTNAME_LABEL_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

/**
 * Whether a value is a DNS host name with an optional port, as accepted for
 * a backend Host rewrite
 */
export function isHostWithOptionalPort(value: string): boolean {
  const match = /^([^:]+)(?::(\d{1,5}))?$/.exec(value);
  const host = match?.[1];
  if (host === undefined) return false;

  const port = match?.[2];
  if (port !== undefined) {
    const portNumber = Number(port);
    if (portNumber < 1 || portNumber > 65535) return false;
  }

  return (
    host.length <= 253 &&
    host.split(".").every((label) => HOSTNAME_LABEL_PATTERN.test(label))
  );
}

/**
 * Host header override for a backend: a host name with an optional port, or
 * an empty string for none
 */
export const hostRewriteSchema = z
  .string()
  .refine((value) => value === "" || isHostWithOptionalPort(value), {
    message: "Host rewrite must be a host name with an optional port",
  });

export type CaBundleResult =
  | { ok: true; pem: string }
  | { ok: false; error: string };

/**
 * Validate a PEM CA bundle and normalise it to its certificate blocks
 */
export function parseCaBundle(input: string): CaBundleResult {
  const blocks = input.match(PEM_CERTIFICATE_PATTERN);
  if (!blocks) {
    return {
      ok: false,
      error: "CA bundle must contain at least one PEM certificate",
    };
  }

  for (const block of blocks) {
    try {
      new X509Certificate(block);
    } catch {
      return { ok: false, error: "CA bundle contains an invalid certificate" };
    }
  }

  return { ok: true, pem: `${blocks.join("\n")}\n` };
}

/**
 * Resolve the CA bundle to store from API input: undefined leaves the stored
 * value unchanged, null or "" clears it, anything else must parse.
 */
export function resolveCaBundleInput(
  input: string | null | undefined,
):
  | { ok: true; pem: string | null | undefined }
  | { ok: false; error: string } {
  if (input === undefined) return { ok: true, pem: undefined };
  if (input === null || input === "") return { ok: true, pem: null };
  return parseCaBundle(input);
}

export type BackendCaOwner = "backend" | "shared";

export interface BackendCaFile {
  backendId: string;
  path: string;
  pem: string;
}

/**
 * Path HAProxy reads a backend's CA bundle from
 */
export function backendCaPath(
  certsDir: string,
  owner: BackendCaOwner,
  backendId: string,
): string {
  return join(certsDir, BACKEND_CA_DIR, `${owner}-${backendId}.pem`);
}

/**
 * CA bundle files for every backend that has one. Nothing is written here,
 * so the result can back a config preview.
 */
export function collectBackendCaFiles(
  certsDir: string,
  owner: BackendCaOwner,
  backends: Array<{ id: string; tlsCaPem: string | null }>,
): BackendCaFile[] {
  return backends.flatMap((backend) =>
    backend.tlsCaPem
      ? [
          {
            backendId: backend.id,
            path: backendCaPath(certsDir, owner, backend.id),
            pem: backend.tlsCaPem,
          },
        ]
      : [],
  );
}

/**
 * Write CA bundle files whose content differs from what is on disk. With
 * `prune`, bundles in the directory that are no longer referenced are
 * removed. Returns true when anything on disk changed.
 */
export async function syncBackendCaFiles(
  certsDir: string,
  files: BackendCaFile[],
  options: { prune: boolean },
): Promise<boolean> {
  const dir = join(certsDir, BACKEND_CA_DIR);
  let changed = false;

  if (files.length > 0) {
    await mkdir(dir, { recursive: true });
  }

  for (const file of files) {
    let current: string | null = null;
    try {
      current = await readFile(file.path, "utf-8");
    } catch {
      // Not written yet
    }
    if (current !== file.pem) {
      await writeFile(file.path, file.pem, "utf-8");
      changed = true;
    }
  }

  if (options.prune) {
    let entries: string[] = [];
    try {
      entries = await readdir(dir);
    } catch {
      // Directory does not exist, so there is nothing to prune
    }
    const keep = new Set(files.map((file) => file.path));
    for (const entry of entries) {
      const path = join(dir, entry);
      if (entry.endsWith(".pem") && !keep.has(path)) {
        await rm(path, { force: true });
        changed = true;
      }
    }
  }

  return changed;
}
