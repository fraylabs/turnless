import type { AdvertisedEndpoint } from "@t3tools/contracts";

/**
 * A QR code encoding a loopback URL makes the scanning device dial itself, so
 * loopback endpoints stay copyable from the endpoint menu but are never
 * offered as QR targets.
 */
export function isQrShareableEndpoint(endpoint: AdvertisedEndpoint): boolean {
  return endpoint.status !== "unavailable" && endpoint.reachability !== "loopback";
}

export type QrEndpointOption = {
  /** Unique per endpoint instance (AdvertisedEndpoint.id); safe as a React key. */
  readonly id: string;
  /**
   * Stable per endpoint *type* (endpointDefaultPreferenceKey). Multiple
   * endpoints can share one, so it is only used to match the saved default.
   */
  readonly preferenceKey: string;
  /** False for endpoints that stay copyable but must never render as a QR. */
  readonly qrShareable: boolean;
};

/**
 * Resolves which endpoint the share panel shows: the user's explicit pick,
 * else the saved default endpoint, else the first QR-shareable option (so the
 * panel never opens on a loopback QR), else the first option. A stale
 * selectedId (endpoint disappeared) falls back rather than blanking the panel.
 */
export function selectQrEndpointOption<T extends QrEndpointOption>(
  options: ReadonlyArray<T>,
  selectedId: string | null,
  defaultPreferenceKey: string | null,
): T | null {
  return (
    (selectedId !== null ? options.find((option) => option.id === selectedId) : undefined) ??
    (defaultPreferenceKey !== null
      ? options.find((option) => option.preferenceKey === defaultPreferenceKey)
      : undefined) ??
    options.find((option) => option.qrShareable) ??
    options[0] ??
    null
  );
}

/** The link "Pair your phone" shows as a QR: null when this address has no shareable URL (loopback). */
export function pairYourPhoneQrUrl(input: {
  readonly url: string | null;
  readonly qrShareable: boolean;
}): string | null {
  return input.url !== null && input.qrShareable ? input.url : null;
}

/**
 * Turnless: a phone finds its Mac through the account, so the Mac app offers no pairing link, QR
 * code or address. Opening this Mac to the local network only ever served those links, so its
 * switch shows only while it is still on, to turn it off.
 */
export function connectionsPairingView(input: {
  readonly turnlessBuild: boolean;
  readonly networkAccessible: boolean;
}): {
  readonly pairYourPhone: boolean;
  readonly createLink: boolean;
  readonly pairingLinks: boolean;
  readonly remoteLink: boolean;
  readonly networkAccess: "full" | "turn-off" | "hidden";
} {
  if (!input.turnlessBuild) {
    return {
      pairYourPhone: true,
      createLink: true,
      pairingLinks: true,
      remoteLink: true,
      networkAccess: "full",
    };
  }
  return {
    pairYourPhone: false,
    createLink: false,
    pairingLinks: false,
    remoteLink: false,
    networkAccess: input.networkAccessible ? "turn-off" : "hidden",
  };
}
