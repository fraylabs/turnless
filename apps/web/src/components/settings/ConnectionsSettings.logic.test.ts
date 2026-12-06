import type { AdvertisedEndpoint } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  connectionsPairingView,
  isQrShareableEndpoint,
  pairYourPhoneQrUrl,
  selectQrEndpointOption,
} from "./ConnectionsSettings.logic";

function makeEndpoint(overrides: Partial<AdvertisedEndpoint>): AdvertisedEndpoint {
  return {
    id: "desktop-lan:http://192.168.1.42:4780",
    label: "Local network",
    provider: { id: "desktop-core", label: "Desktop", kind: "core", isAddon: false },
    httpBaseUrl: "http://192.168.1.42:4780",
    wsBaseUrl: "ws://192.168.1.42:4780",
    reachability: "lan",
    compatibility: { hostedHttpsApp: "unknown", desktopApp: "compatible" },
    source: "desktop-core",
    status: "available",
    ...overrides,
  };
}

describe("isQrShareableEndpoint", () => {
  it("excludes loopback endpoints so a scanned phone never dials itself", () => {
    expect(
      isQrShareableEndpoint(
        makeEndpoint({
          id: "desktop-loopback:4780",
          reachability: "loopback",
          httpBaseUrl: "http://127.0.0.1:4780",
        }),
      ),
    ).toBe(false);
  });

  it("excludes unavailable endpoints and keeps reachable ones", () => {
    expect(isQrShareableEndpoint(makeEndpoint({ status: "unavailable" }))).toBe(false);
    expect(isQrShareableEndpoint(makeEndpoint({}))).toBe(true);
    expect(
      isQrShareableEndpoint(makeEndpoint({ reachability: "private-network", status: "unknown" })),
    ).toBe(true);
  });
});

describe("selectQrEndpointOption", () => {
  const options = [
    {
      id: "desktop-loopback:4780",
      preferenceKey: "desktop-core:loopback:http",
      qrShareable: false,
    },
    {
      id: "manual:http://203.0.113.7:4780",
      preferenceKey: "manual:public:http",
      qrShareable: true,
    },
    {
      id: "manual:http://203.0.113.8:4780",
      preferenceKey: "manual:public:http",
      qrShareable: true,
    },
    {
      id: "desktop-lan:http://192.168.1.42:4780",
      preferenceKey: "desktop-core:lan:http",
      qrShareable: true,
    },
  ];

  it("resolves an explicit selection by unique endpoint id, not the shared preference key", () => {
    expect(selectQrEndpointOption(options, "manual:http://203.0.113.8:4780", null)?.id).toBe(
      "manual:http://203.0.113.8:4780",
    );
  });

  it("falls back to the saved default preference key when nothing is selected", () => {
    expect(selectQrEndpointOption(options, null, "desktop-core:lan:http")?.id).toBe(
      "desktop-lan:http://192.168.1.42:4780",
    );
  });

  it("skips non-QR-shareable options in the fallback so the panel never opens on loopback", () => {
    expect(selectQrEndpointOption(options, "manual:gone", "nope")?.id).toBe(
      "manual:http://203.0.113.7:4780",
    );
  });

  it("returns the first option when nothing is QR-shareable, and null when empty", () => {
    const loopbackOnly = options.slice(0, 1);
    expect(selectQrEndpointOption(loopbackOnly, null, null)?.id).toBe("desktop-loopback:4780");
    expect(selectQrEndpointOption([], "anything", "anything")).toBeNull();
  });
});

describe("pairYourPhoneQrUrl", () => {
  it("shows the QR for a shareable address", () => {
    expect(pairYourPhoneQrUrl({ url: "http://192.168.1.5:3773/pair#token=t", qrShareable: true })).toBe(
      "http://192.168.1.5:3773/pair#token=t",
    );
  });

  it("shows no QR for a loopback-only address, so a phone never scans itself", () => {
    expect(pairYourPhoneQrUrl({ url: "http://127.0.0.1:3773/pair#token=t", qrShareable: false })).toBeNull();
    expect(pairYourPhoneQrUrl({ url: null, qrShareable: true })).toBeNull();
  });
});

describe("connectionsPairingView", () => {
  it("offers no pairing link, code or address in Turnless: the phone comes from the account", () => {
    for (const networkAccessible of [false, true]) {
      const view = connectionsPairingView({ turnlessBuild: true, networkAccessible });
      expect(view.pairYourPhone).toBe(false);
      expect(view.createLink).toBe(false);
      expect(view.pairingLinks).toBe(false);
      expect(view.remoteLink).toBe(false);
      expect(view.networkAccess).not.toBe("full");
    }
  });

  it("shows the network switch in Turnless only while it is on, so it can be turned off", () => {
    expect(
      connectionsPairingView({ turnlessBuild: true, networkAccessible: true }).networkAccess,
    ).toBe("turn-off");
    expect(
      connectionsPairingView({ turnlessBuild: true, networkAccessible: false }).networkAccess,
    ).toBe("hidden");
  });

  it("leaves the base app as it was", () => {
    expect(connectionsPairingView({ turnlessBuild: false, networkAccessible: false })).toEqual({
      pairYourPhone: true,
      createLink: true,
      pairingLinks: true,
      remoteLink: true,
      networkAccess: "full",
    });
  });
});
