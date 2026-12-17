import { describe, expect, it } from "vitest";
import { SourceAdapterError } from "../../src/errors.ts";
import {
  assertAllowedHttpUrl,
  createPinnedLookup,
  isBlockedAddress,
  isLoopbackAddress,
  resolveValidatedDestination,
} from "../../src/ssrf.ts";
import type { DnsAddress } from "../../src/types.ts";

describe("isBlockedAddress", () => {
  it("blocks private, loopback, link-local, CGNAT, multicast and reserved IPv4 ranges", () => {
    const blocked = [
      "0.0.0.0",
      "0.1.2.3",
      "10.0.0.1",
      "10.255.255.255",
      "100.64.0.1",
      "100.127.255.254",
      "127.0.0.1",
      "127.255.255.254",
      "169.254.169.254",
      "172.16.0.1",
      "172.31.255.255",
      "192.0.0.1",
      "192.0.2.10",
      "192.88.99.1",
      "192.168.0.1",
      "198.18.0.1",
      "198.19.255.255",
      "198.51.100.7",
      "203.0.113.9",
      "224.0.0.1",
      "239.255.255.250",
      "240.0.0.1",
      "255.255.255.255",
    ];
    for (const address of blocked) {
      expect(isBlockedAddress(address), address).toBe(true);
    }
  });

  it("allows public IPv4 addresses", () => {
    for (const address of ["8.8.8.8", "1.1.1.1", "93.184.216.34", "172.32.0.1", "100.63.255.255"]) {
      expect(isBlockedAddress(address), address).toBe(false);
    }
  });

  it("blocks private, loopback, link-local, multicast, mapped and documentation IPv6 ranges", () => {
    const blocked = [
      "::",
      "::1",
      "fc00::1",
      "fd12:3456:789a::1",
      "fe80::1",
      "febf::1",
      "ff02::1",
      "::ffff:127.0.0.1",
      "::ffff:10.0.0.1",
      "::ffff:8.8.8.8",
      "2001:db8::1",
      "2002:7f00:1::1",
      "64:ff9b::a00:1",
      "100::1",
      "not-an-ip",
    ];
    for (const address of blocked) {
      expect(isBlockedAddress(address), address).toBe(true);
    }
  });

  it("allows public IPv6 addresses", () => {
    for (const address of ["2606:4700:4700::1111", "2001:4860:4860::8888"]) {
      expect(isBlockedAddress(address), address).toBe(false);
    }
  });

  it("detects loopback addresses", () => {
    expect(isLoopbackAddress("127.0.0.1")).toBe(true);
    expect(isLoopbackAddress("127.10.0.1")).toBe(true);
    expect(isLoopbackAddress("::1")).toBe(true);
    expect(isLoopbackAddress("10.0.0.1")).toBe(false);
    expect(isLoopbackAddress("::ffff:127.0.0.1")).toBe(false);
  });
});

describe("assertAllowedHttpUrl", () => {
  it("accepts public http(s) URLs", () => {
    expect(assertAllowedHttpUrl("https://example.com/news?page=1").hostname).toBe("example.com");
    expect(assertAllowedHttpUrl("http://example.com:8080/feed").port).toBe("8080");
  });

  it("rejects non-http schemes, relative URLs and embedded credentials", () => {
    for (const bad of [
      "ftp://example.com/file",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "data:text/plain,hi",
      "not a url",
      "/relative/path",
      "https://user:pass@example.com/",
      "https://user@example.com/",
    ]) {
      expect(() => assertAllowedHttpUrl(bad), bad).toThrow(SourceAdapterError);
    }
  });

  it("blocks localhost names, metadata names and private IP literals by default", () => {
    for (const bad of [
      "http://localhost/",
      "http://LOCALHOST:3000/",
      "http://app.localhost/",
      "http://service.local/",
      "http://metadata.google.internal/computeMetadata/v1/",
      "http://127.0.0.1/",
      "http://127.0.0.2:8080/",
      "http://10.0.0.5/",
      "http://169.254.169.254/latest/meta-data/",
      "http://172.16.5.5/",
      "http://192.168.1.10/",
      "http://[::1]/",
      "http://[fc00::1]/",
      "http://[fe80::1]/",
      "http://[::ffff:127.0.0.1]/",
    ]) {
      try {
        assertAllowedHttpUrl(bad);
        throw new Error(`expected ${bad} to be rejected`);
      } catch (error) {
        expect(error, bad).toBeInstanceOf(SourceAdapterError);
        const adapterError = error as SourceAdapterError;
        expect(adapterError.code, bad).toBe("blocked_destination");
        expect(adapterError.transient).toBe(false);
        expect(adapterError.message).not.toContain("pass");
      }
    }
  });

  it("permits only loopback when the fixture override is enabled; other private ranges stay blocked", () => {
    expect(assertAllowedHttpUrl("http://127.0.0.1:9000/feed", true).hostname).toBe("127.0.0.1");
    expect(assertAllowedHttpUrl("http://localhost:9000/feed", true).hostname).toBe("localhost");
    expect(assertAllowedHttpUrl("http://[::1]:9000/", true).hostname).toBe("[::1]");
    for (const bad of [
      "http://10.0.0.1/",
      "http://169.254.169.254/",
      "http://192.168.1.1/",
      "http://metadata.google.internal/",
    ]) {
      expect(() => assertAllowedHttpUrl(bad, true), bad).toThrow(SourceAdapterError);
    }
  });
});

describe("resolveValidatedDestination", () => {
  const publicLookup = async (): Promise<readonly DnsAddress[]> => [
    { address: "93.184.216.34", family: 4 },
  ];

  it("resolves and accepts public addresses", async () => {
    const destination = await resolveValidatedDestination("https://example.com/feed", {
      allowPrivateNetwork: false,
      lookup: publicLookup,
    });
    expect(destination.addresses).toEqual([{ address: "93.184.216.34", family: 4 }]);
  });

  it("rejects host names that resolve to private, loopback or mixed addresses", async () => {
    const cases: (readonly DnsAddress[])[] = [
      [{ address: "127.0.0.1", family: 4 }],
      [{ address: "10.0.0.7", family: 4 }],
      [{ address: "169.254.169.254", family: 4 }],
      [{ address: "::1", family: 6 }],
      [
        { address: "93.184.216.34", family: 4 },
        { address: "192.168.1.1", family: 4 },
      ],
    ];
    for (const addresses of cases) {
      await expect(
        resolveValidatedDestination("https://rebind.example/feed", {
          allowPrivateNetwork: false,
          lookup: async () => addresses,
        }),
      ).rejects.toMatchObject({ code: "blocked_destination", transient: false });
    }
  });

  it("treats DNS failures and empty answers as transient dns_error", async () => {
    await expect(
      resolveValidatedDestination("https://nx.example/feed", {
        allowPrivateNetwork: false,
        lookup: async () => {
          throw new Error("ENOTFOUND");
        },
      }),
    ).rejects.toMatchObject({ code: "dns_error", transient: true });
    await expect(
      resolveValidatedDestination("https://empty.example/feed", {
        allowPrivateNetwork: false,
        lookup: async () => [],
      }),
    ).rejects.toMatchObject({ code: "dns_error", transient: true });
  });

  it("pins connections to the validated addresses returned by lookup", () => {
    const lookup = createPinnedLookup([
      { address: "93.184.216.34", family: 4 },
      { address: "93.184.216.35", family: 4 },
    ]);
    let single: unknown;
    lookup("example.com", undefined, (error, address, family) => {
      expect(error).toBeNull();
      single = { address, family };
    });
    expect(single).toEqual({ address: "93.184.216.34", family: 4 });

    let all: unknown;
    lookup("example.com", { all: true }, (error, addresses) => {
      expect(error).toBeNull();
      all = addresses;
    });
    expect(all).toEqual([
      { address: "93.184.216.34", family: 4 },
      { address: "93.184.216.35", family: 4 },
    ]);
  });
});
