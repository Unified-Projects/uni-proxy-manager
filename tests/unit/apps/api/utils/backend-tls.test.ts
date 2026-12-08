/**
 * Backend TLS Utility Unit Tests
 *
 * Covers Host rewrite validation, custom CA bundle validation and keeping
 * the bundles on the certificates volume in step with the database.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, readFile, readdir, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import {
  BACKEND_CA_DIR,
  collectBackendCaFiles,
  hostRewriteSchema,
  isHostWithOptionalPort,
  parseCaBundle,
  resolveCaBundleInput,
  syncBackendCaFiles,
} from "../../../../../apps/api/src/utils/backend-tls";

const TEST_CA = `-----BEGIN CERTIFICATE-----
MIIBgzCCASmgAwIBAgIULxXOyBz3H63LOj00x12blAMZ150wCgYIKoZIzj0EAwIw
FjEUMBIGA1UEAwwLVVBNIFRlc3QgQ0EwIBcNMjYxMjA4MTM0MTM1WhgPMjEyNjEx
MTQxMzQxMzVaMBYxFDASBgNVBAMMC1VQTSBUZXN0IENBMFkwEwYHKoZIzj0CAQYI
KoZIzj0DAQcDQgAEsTG/dUJa3DiMAOr4mxWuQBU7HYeQ1Ng6H/i4saUkGaB0AzKF
M/OlaHa3B2sozncyfko/b4WwSGsDKv0n8707tqNTMFEwHQYDVR0OBBYEFPSCInV5
8kvv1X0fWyAzgFPj1n4pMB8GA1UdIwQYMBaAFPSCInV58kvv1X0fWyAzgFPj1n4p
MA8GA1UdEwEB/wQFMAMBAf8wCgYIKoZIzj0EAwIDSAAwRQIhAM198RlwcloBTR9P
E9gRyqcgFhmQLz6LmqSKhAXiz3G2AiBcuwMLNuGhbnLTeCnJZKGM8LPUiJFBaTc5
WaQ52spY1Q==
-----END CERTIFICATE-----`;

describe("parseCaBundle", () => {
  it("accepts a PEM certificate and normalises surrounding text away", () => {
    const result = parseCaBundle(`Subject: UPM Test CA\n${TEST_CA}\ntrailing text`);

    expect(result).toEqual({ ok: true, pem: `${TEST_CA}\n` });
  });

  it("keeps every certificate in a chain", () => {
    const result = parseCaBundle(`${TEST_CA}\n${TEST_CA}`);

    expect(result).toEqual({ ok: true, pem: `${TEST_CA}\n${TEST_CA}\n` });
  });

  it("rejects input without a certificate", () => {
    const result = parseCaBundle("-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----");

    expect(result.ok).toBe(false);
  });

  it("rejects a malformed certificate block", () => {
    const result = parseCaBundle("-----BEGIN CERTIFICATE-----\nnot-base64\n-----END CERTIFICATE-----");

    expect(result).toEqual({ ok: false, error: "CA bundle contains an invalid certificate" });
  });
});

describe("resolveCaBundleInput", () => {
  it("leaves the stored bundle unchanged when the field is absent", () => {
    expect(resolveCaBundleInput(undefined)).toEqual({ ok: true, pem: undefined });
  });

  it("clears the stored bundle for null or an empty string", () => {
    expect(resolveCaBundleInput(null)).toEqual({ ok: true, pem: null });
    expect(resolveCaBundleInput("")).toEqual({ ok: true, pem: null });
  });
});

describe("isHostWithOptionalPort", () => {
  it("accepts host names with or without a port", () => {
    expect(isHostWithOptionalPort("origin.example.com")).toBe(true);
    expect(isHostWithOptionalPort("origin.example.com:8443")).toBe(true);
    expect(isHostWithOptionalPort("localhost")).toBe(true);
    expect(isHostWithOptionalPort("10.0.0.5:443")).toBe(true);
  });

  it("rejects values that are not a host name and port", () => {
    expect(isHostWithOptionalPort("")).toBe(false);
    expect(isHostWithOptionalPort("origin.example.com:0")).toBe(false);
    expect(isHostWithOptionalPort("origin.example.com:65536")).toBe(false);
    expect(isHostWithOptionalPort("origin.example.com:")).toBe(false);
    expect(isHostWithOptionalPort("https://origin.example.com")).toBe(false);
    expect(isHostWithOptionalPort("origin.example.com/path")).toBe(false);
    expect(isHostWithOptionalPort("origin example.com")).toBe(false);
    expect(isHostWithOptionalPort("-origin.example.com")).toBe(false);
    expect(isHostWithOptionalPort("origin..example.com")).toBe(false);
    expect(isHostWithOptionalPort("*.example.com")).toBe(false);
    expect(isHostWithOptionalPort("origin.example.com\nx-injected: 1")).toBe(false);
  });
});

describe("hostRewriteSchema", () => {
  it("allows an empty value for no rewrite", () => {
    expect(hostRewriteSchema.safeParse("").success).toBe(true);
  });

  it("rejects an invalid host", () => {
    const result = hostRewriteSchema.safeParse("origin.example.com if TRUE");
    expect(result.success).toBe(false);
  });
});

describe("collectBackendCaFiles", () => {
  it("returns a file for each backend with a bundle", () => {
    const files = collectBackendCaFiles("/data/certificates", "shared", [
      { id: "sb-1", tlsCaPem: TEST_CA },
      { id: "sb-2", tlsCaPem: null },
    ]);

    expect(files).toEqual([
      {
        backendId: "sb-1",
        path: join("/data/certificates", BACKEND_CA_DIR, "shared-sb-1.pem"),
        pem: TEST_CA,
      },
    ]);
  });
});

describe("syncBackendCaFiles", () => {
  let certsDir: string;

  beforeEach(async () => {
    certsDir = await mkdtemp(join(tmpdir(), "upm-backend-ca-"));
  });

  afterEach(async () => {
    await rm(certsDir, { recursive: true, force: true });
  });

  it("writes bundles into the backend CA subdirectory", async () => {
    const pem = `${TEST_CA}\n`;
    const files = collectBackendCaFiles(certsDir, "backend", [
      { id: "be-1", tlsCaPem: pem },
    ]);

    expect(await syncBackendCaFiles(certsDir, files, { prune: true })).toBe(true);
    expect(
      await readFile(join(certsDir, BACKEND_CA_DIR, "backend-be-1.pem"), "utf-8"),
    ).toBe(pem);
  });

  it("reports no change when the bundles on disk already match", async () => {
    const files = collectBackendCaFiles(certsDir, "backend", [
      { id: "be-1", tlsCaPem: TEST_CA },
    ]);
    await syncBackendCaFiles(certsDir, files, { prune: true });

    expect(await syncBackendCaFiles(certsDir, files, { prune: true })).toBe(false);
  });

  it("removes bundles no longer referenced when pruning", async () => {
    const files = collectBackendCaFiles(certsDir, "backend", [
      { id: "be-1", tlsCaPem: TEST_CA },
      { id: "be-2", tlsCaPem: TEST_CA },
    ]);
    await syncBackendCaFiles(certsDir, files, { prune: true });

    const remaining = files.filter((file) => file.backendId === "be-1");
    expect(await syncBackendCaFiles(certsDir, remaining, { prune: true })).toBe(true);
    expect(await readdir(join(certsDir, BACKEND_CA_DIR))).toEqual(["backend-be-1.pem"]);
  });

  it("leaves other bundles alone without pruning", async () => {
    const stale = join(certsDir, BACKEND_CA_DIR, "shared-sb-1.pem");
    await syncBackendCaFiles(
      certsDir,
      collectBackendCaFiles(certsDir, "shared", [{ id: "sb-1", tlsCaPem: TEST_CA }]),
      { prune: false },
    );

    await syncBackendCaFiles(certsDir, [], { prune: false });
    expect(await readFile(stale, "utf-8")).toBe(TEST_CA);
  });

  it("ignores files that are not PEM bundles when pruning", async () => {
    await syncBackendCaFiles(
      certsDir,
      collectBackendCaFiles(certsDir, "backend", [{ id: "be-1", tlsCaPem: TEST_CA }]),
      { prune: true },
    );
    const note = join(certsDir, BACKEND_CA_DIR, "README");
    await writeFile(note, "kept", "utf-8");

    await syncBackendCaFiles(certsDir, [], { prune: true });
    expect(await readdir(join(certsDir, BACKEND_CA_DIR))).toEqual(["README"]);
  });
});
