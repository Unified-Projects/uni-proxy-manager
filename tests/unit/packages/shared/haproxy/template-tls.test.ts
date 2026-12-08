/**
 * HAProxy TLS and Hardening Unit Tests
 *
 * Covers backend certificate verification, global TLS defaults, HSTS,
 * the stats listener and the admin socket.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  generateCompleteHAProxyConfigString,
  generateHAProxyConfigString,
  generateHAProxyConfigWithSitesString,
  TLS_CURVES_WITH_MLKEM,
  TLS12_CIPHERS,
  TLS12_LEGACY_SERVER_CIPHERS,
  TLS13_CIPHERSUITES,
} from "../../../../../packages/shared/src/haproxy/template";
import type {
  BackendConfig,
  DomainConfig,
  SiteConfig,
} from "../../../../../packages/shared/src/haproxy/types";

const { statsConfig, runtimeConfig } = vi.hoisted(() => ({
  statsConfig: {
    user: "admin",
    password: "testpassword" as string | undefined,
    bind: "127.0.0.1:8404",
  },
  runtimeConfig: {
    socketGid: undefined as number | undefined,
    healthBind: "127.0.0.1:8405",
    tlsMlkem: true,
  },
}));

vi.mock("../../../../../packages/shared/src/config/env", () => ({
  getStatsConfig: () => ({ ...statsConfig }),
  getHaproxyRuntimeConfig: () => ({ ...runtimeConfig }),
}));

function createBackend(overrides: Partial<BackendConfig> = {}): BackendConfig {
  return {
    id: "be-1",
    name: "backend1",
    backendType: "static",
    address: "10.0.0.5",
    port: 443,
    protocol: "https",
    siteId: null,
    weight: 100,
    healthCheckEnabled: true,
    healthCheckPath: "/health",
    healthCheckInterval: 5,
    healthCheckTimeout: 2,
    healthCheckFall: 3,
    healthCheckRise: 2,
    enabled: true,
    isBackup: false,
    ...overrides,
  };
}

function createDomain(overrides: Partial<DomainConfig> = {}): DomainConfig {
  return {
    id: "dom-1",
    hostname: "app.example.com",
    sslEnabled: true,
    forceHttps: false,
    maintenanceEnabled: false,
    maintenanceBypassIps: [],
    certificatePath: "/data/certificates/dom-1.pem",
    backends: [createBackend()],
    ...overrides,
  };
}

function serverLines(config: string): string[] {
  return config
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("server "));
}

function frontendBlock(config: string, name: string): string {
  const start = config.indexOf(`frontend ${name}\n`);
  if (start === -1) return "";
  const next = config.slice(start + 1).search(/^(frontend|backend|listen) /m);
  return next === -1 ? config.slice(start) : config.slice(start, start + 1 + next);
}

describe("HAProxy TLS and hardening", () => {
  beforeEach(() => {
    statsConfig.password = "testpassword";
    statsConfig.bind = "127.0.0.1:8404";
    runtimeConfig.socketGid = undefined;
    runtimeConfig.healthBind = "127.0.0.1:8405";
    runtimeConfig.tlsMlkem = true;
  });

  describe("backend certificate verification", () => {
    const trafficSni = "sni req.hdr(host),field(1,:)";

    it("verifies HTTPS backends against the system trust store by default", () => {
      const [server] = serverLines(generateHAProxyConfigString([createDomain()]));

      expect(server).toContain(`ssl verify required ca-file @system-ca ${trafficSni}`);
      expect(server).not.toContain("verify none");
    });

    it("leaves hostname verification to the per-request SNI", () => {
      const [server] = serverLines(generateHAProxyConfigString([createDomain()]));

      expect(server).not.toContain("verifyhost");
      expect(server).not.toContain("sni str(");
    });

    it("sends the domain hostname as SNI on health checks", () => {
      const [server] = serverLines(generateHAProxyConfigString([createDomain()]));

      expect(server).toContain("check check-ssl check-sni app.example.com");
    });

    it("serves aliases through the same server line, so their SNI follows the request", () => {
      const domain = createDomain({ subdomainAliases: ["www.app.example.com"] });
      const servers = serverLines(generateHAProxyConfigString([domain]));

      expect(servers).toHaveLength(1);
      expect(servers[0]).toContain(trafficSni);
      expect(servers[0]).toContain("check-sni app.example.com");
    });

    it("sends no check SNI for a wildcard domain", () => {
      const domain = createDomain({ hostname: "*.example.com" });
      const [server] = serverLines(generateHAProxyConfigString([domain]));

      expect(server).toContain(`ssl verify required ca-file @system-ca ${trafficSni}`);
      expect(server).toContain("check check-ssl inter");
      expect(server).not.toContain("check-sni");
    });

    it("uses the Host rewrite as the health check SNI", () => {
      const domain = createDomain({
        backends: [createBackend({ hostRewrite: "origin.internal.example.net" })],
      });
      const config = generateHAProxyConfigString([domain]);
      const [server] = serverLines(config);

      expect(config).toContain("http-request set-header Host origin.internal.example.net");
      expect(server).toContain(trafficSni);
      expect(server).toContain("check-sni origin.internal.example.net");
    });

    it("strips the port from a Host rewrite for the health check SNI", () => {
      const domain = createDomain({
        backends: [createBackend({ hostRewrite: "origin.internal.example.net:8443" })],
      });
      const config = generateHAProxyConfigString([domain]);
      const [server] = serverLines(config);

      expect(config).toContain("http-request set-header Host origin.internal.example.net:8443");
      expect(server).toContain(trafficSni);
      expect(server).toContain("check-sni origin.internal.example.net ");
      expect(server).not.toContain("check-sni origin.internal.example.net:8443");
    });

    it("applies the first Host rewrite to every server's health check SNI", () => {
      const domain = createDomain({
        backends: [
          createBackend(),
          createBackend({
            id: "be-2",
            name: "backend2",
            address: "10.0.0.6",
            hostRewrite: "origin.internal.example.net",
          }),
        ],
      });
      const config = generateHAProxyConfigString([domain]);
      const servers = serverLines(config);

      expect(config).toContain("http-request set-header Host origin.internal.example.net");
      expect(servers).toHaveLength(2);
      for (const server of servers) {
        expect(server).toContain(trafficSni);
        expect(server).toContain("check-sni origin.internal.example.net");
      }
    });

    it("uses a custom CA bundle when one is configured", () => {
      const domain = createDomain({
        backends: [
          createBackend({ tlsCaFile: "/data/certificates/backend-ca/backend-be-1.pem" }),
        ],
      });
      const [server] = serverLines(generateHAProxyConfigString([domain]));

      expect(server).toContain(
        `ssl verify required ca-file /data/certificates/backend-ca/backend-be-1.pem ${trafficSni}`,
      );
      expect(server).not.toContain("@system-ca");
    });

    it("skips verification only when it is explicitly disabled", () => {
      const domain = createDomain({ backends: [createBackend({ tlsVerify: false })] });
      const [server] = serverLines(generateHAProxyConfigString([domain]));

      expect(server).toContain(`ssl verify none ${trafficSni}`);
      expect(server).not.toContain("ca-file");
    });

    it("offers legacy TLS 1.2 ciphers only to backends that ask for them", () => {
      const domain = createDomain({
        backends: [
          createBackend(),
          createBackend({
            id: "be-2",
            name: "legacy",
            address: "10.0.0.6",
            tlsLegacyCiphers: true,
          }),
        ],
      });
      const servers = serverLines(generateHAProxyConfigString([domain]));
      const modern = servers.find((line) => line.includes("10.0.0.5"));
      const legacy = servers.find((line) => line.includes("10.0.0.6"));

      expect(modern).not.toContain(" ciphers ");
      expect(legacy).toContain(` ciphers ${TLS12_LEGACY_SERVER_CIPHERS} `);
    });

    it("keeps the modern TLS 1.2 suites first in the legacy list", () => {
      expect(TLS12_LEGACY_SERVER_CIPHERS.startsWith(`${TLS12_CIPHERS}:`)).toBe(true);
      expect(TLS12_LEGACY_SERVER_CIPHERS.split(":")).toContain("AES128-SHA");
      expect(TLS12_LEGACY_SERVER_CIPHERS.split(":")).toContain("ECDHE-RSA-AES128-SHA");
    });

    it("emits no TLS options for HTTP backends", () => {
      const domain = createDomain({
        backends: [createBackend({ protocol: "http", port: 8080 })],
      });
      const [server] = serverLines(generateHAProxyConfigString([domain]));

      expect(server).not.toContain("ssl");
      expect(server).not.toContain("sni");
    });

    it("applies the target backend's TLS settings to route rule backends", () => {
      const domain = createDomain({
        backends: [
          createBackend(),
          createBackend({
            id: "be-2",
            name: "api",
            address: "10.0.0.6",
            hostRewrite: "api.internal.example.net:8443",
            tlsCaFile: "/data/certificates/backend-ca/backend-be-2.pem",
          }),
        ],
        routeRules: [
          {
            id: "rule-1",
            name: "api",
            pathPattern: "/api/*",
            actionType: "backend",
            backendId: "be-2",
            priority: 1,
            enabled: true,
          },
        ],
      });
      const config = generateCompleteHAProxyConfigString([domain]);
      const routeServers = serverLines(config).filter((line) => line.includes("10.0.0.6"));

      expect(routeServers.length).toBeGreaterThan(0);
      for (const server of routeServers) {
        expect(server).toContain(
          `ca-file /data/certificates/backend-ca/backend-be-2.pem ${trafficSni}`,
        );
        expect(server).toContain("check-sni api.internal.example.net ");
      }
    });
  });

  describe("global TLS defaults", () => {
    it("emits curves, ciphers, ciphersuites and options for binds and servers", () => {
      const config = generateHAProxyConfigString([createDomain()]);

      expect(config).toContain(`    ssl-default-bind-curves ${TLS_CURVES_WITH_MLKEM}\n`);
      expect(config).toContain(`    ssl-default-bind-ciphers ${TLS12_CIPHERS}\n`);
      expect(config).toContain(`    ssl-default-bind-ciphersuites ${TLS13_CIPHERSUITES}\n`);
      expect(config).toContain("    ssl-default-bind-options ssl-min-ver TLSv1.2 no-tls-tickets\n");
      expect(config).toContain(`    ssl-default-server-ciphers ${TLS12_CIPHERS}\n`);
      expect(config).toContain(`    ssl-default-server-ciphersuites ${TLS13_CIPHERSUITES}\n`);
      expect(config).toContain("    ssl-default-server-options ssl-min-ver TLSv1.2\n");
    });

    it("offers X25519MLKEM768 first when enabled", () => {
      const config = generateHAProxyConfigString([createDomain()]);

      expect(config).toContain(
        "    ssl-default-bind-curves X25519MLKEM768:X25519:prime256v1:secp384r1\n",
      );
    });

    it("leaves out X25519MLKEM768 when the flag is off", () => {
      runtimeConfig.tlsMlkem = false;
      const config = generateHAProxyConfigString([createDomain()]);

      expect(config).toContain(
        "    ssl-default-bind-curves X25519:prime256v1:secp384r1\n",
      );
      expect(config).not.toContain("MLKEM");
    });

    it("only allows forward-secret AEAD TLS 1.2 ciphers by default", () => {
      for (const cipher of TLS12_CIPHERS.split(":")) {
        expect(cipher).toMatch(/^ECDHE-(ECDSA|RSA)-/);
        expect(cipher).toMatch(/(GCM-SHA(256|384)|CHACHA20-POLY1305)$/);
      }
    });
  });

  describe("HSTS", () => {
    const hstsHeaderRule =
      'http-response set-header Strict-Transport-Security "%[var(txn.hsts)]" if { var(txn.hsts) -m found } !{ res.hdr(strict-transport-security) -m found }';
    const hstsOn = { enabled: true, includeSubdomains: false };

    function httpsFront(domains: DomainConfig[]): string {
      return frontendBlock(generateHAProxyConfigString(domains), "https_front");
    }

    it("sends a host-only one-year header for a domain with HSTS and Force HTTPS", () => {
      const domain = createDomain({
        forceHttps: true,
        hsts: hstsOn,
        subdomainAliases: ["www.app.example.com"],
      });
      const https = httpsFront([domain]);

      expect(https).toContain(
        'http-request set-var(txn.hsts) str("max-age=31536000") if { hdr(host),field(1,:) -i app.example.com www.app.example.com }',
      );
      expect(https).toContain(hstsHeaderRule);
    });

    it("adds includeSubDomains only when the domain asks for it", () => {
      const domain = createDomain({
        forceHttps: true,
        hsts: { enabled: true, includeSubdomains: true },
      });

      expect(httpsFront([domain])).toContain(
        'http-request set-var(txn.hsts) str("max-age=31536000; includeSubDomains") if { hdr(host),field(1,:) -i app.example.com }',
      );
    });

    it("sends no header for a domain without Force HTTPS", () => {
      const domain = createDomain({
        forceHttps: false,
        hsts: { enabled: true, includeSubdomains: true },
      });
      const https = httpsFront([domain]);

      expect(https).not.toContain("txn.hsts");
      expect(https).not.toContain("Strict-Transport-Security");
    });

    it("sends no header when HSTS is off or unset", () => {
      const disabled = createDomain({
        forceHttps: true,
        hsts: { enabled: false, includeSubdomains: false },
      });
      const unset = createDomain({ id: "dom-2", hostname: "other.example.com", forceHttps: true });
      const https = httpsFront([disabled, unset]);

      expect(https).not.toContain("txn.hsts");
      expect(https).not.toContain("Strict-Transport-Security");
    });

    it("only covers the hosts of domains that send it", () => {
      const on = createDomain({ forceHttps: true, hsts: hstsOn });
      const off = createDomain({ id: "dom-2", hostname: "other.example.com", forceHttps: false });
      const https = httpsFront([on, off]);

      expect(https.match(/set-var\(txn\.hsts\)/g)).toHaveLength(1);
      expect(https).not.toContain("other.example.com }");
    });

    it("matches wildcard hosts by suffix and lets a specific domain override them", () => {
      const wildcard = createDomain({
        hostname: "*.example.com",
        forceHttps: true,
        hsts: { enabled: true, includeSubdomains: true },
      });
      const specific = createDomain({
        id: "dom-2",
        hostname: "legacy.example.com",
        forceHttps: false,
      });
      const lines = httpsFront([specific, wildcard]).split("\n").map((line) => line.trim());
      const wildcardRule = lines.indexOf(
        'http-request set-var(txn.hsts) str("max-age=31536000; includeSubDomains") if { hdr(host),field(1,:) -i -m end .example.com }',
      );
      const overrideRule = lines.indexOf(
        "http-request unset-var(txn.hsts) if { hdr(host),field(1,:) -i legacy.example.com }",
      );

      expect(wildcardRule).toBeGreaterThan(-1);
      expect(overrideRule).toBeGreaterThan(wildcardRule);
    });

    it("does not send HSTS on the plain HTTP frontend", () => {
      const domain = createDomain({ forceHttps: true, hsts: hstsOn });
      const http = frontendBlock(generateHAProxyConfigString([domain]), "http_front");

      expect(http).not.toContain("txn.hsts");
      expect(http).not.toContain("Strict-Transport-Security");
    });

    it("keeps per-domain HSTS settings when sites are also served", () => {
      const site: SiteConfig = {
        id: "site-1",
        hostname: "site.example.com",
        sslEnabled: true,
        maintenanceEnabled: false,
        maintenanceBypassIps: [],
      };
      const domain = createDomain({ forceHttps: true, hsts: hstsOn });
      const config = generateHAProxyConfigWithSitesString([domain], [site], {
        endpoint: "http://executor:9000",
        secret: "test-secret",
      });
      const https = frontendBlock(config, "https_front");

      expect(https).toContain(hstsHeaderRule);
      expect(https).toContain(
        'http-request set-var(txn.hsts) str("max-age=31536000") if { hdr(host),field(1,:) -i app.example.com }',
      );
      expect(https).not.toContain("site.example.com }");
    });
  });

  describe("stats listener", () => {
    it("binds the stats page to loopback with authentication", () => {
      const stats = frontendBlock(generateHAProxyConfigString([createDomain()]), "stats");

      expect(stats).toContain("bind 127.0.0.1:8404");
      expect(stats).toContain("stats auth admin:testpassword");
    });

    it("honours a configured stats bind address", () => {
      statsConfig.bind = "10.1.0.2:9000";
      const stats = frontendBlock(generateHAProxyConfigString([createDomain()]), "stats");

      expect(stats).toContain("bind 10.1.0.2:9000");
    });

    it("omits the stats listener when no password is set", () => {
      statsConfig.password = undefined;
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const config = generateHAProxyConfigString([createDomain()]);
      warn.mockRestore();

      expect(config).not.toContain("frontend stats");
      expect(config).not.toContain("stats enable");
      expect(config).not.toContain("stats uri");
    });

    it("always serves a loopback health endpoint", () => {
      statsConfig.password = undefined;
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const health = frontendBlock(generateHAProxyConfigString([createDomain()]), "healthcheck");
      warn.mockRestore();

      expect(health).toContain("bind 127.0.0.1:8405");
      expect(health).toContain("monitor-uri /healthz");
    });
  });

  describe("admin socket", () => {
    it("restricts the admin socket to owner and group", () => {
      const config = generateHAProxyConfigString([createDomain()]);

      expect(config).toContain(
        "    stats socket /var/run/haproxy/haproxy.sock mode 660 level admin\n",
      );
      expect(config).not.toContain("mode 666");
    });

    it("assigns the socket group when one is configured", () => {
      runtimeConfig.socketGid = 1001;
      const config = generateHAProxyConfigString([createDomain()]);

      expect(config).toContain(
        "    stats socket /var/run/haproxy/haproxy.sock mode 660 level admin gid 1001\n",
      );
    });
  });
});
