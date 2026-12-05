// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
/** Seat vault POST routes shared by custody and the native transport allowlist. */
export const seatVaultPostRoutes = Object.freeze({
  read: "/vault/read",
  "card-field": "/vault/read",
  write: "/vault/set",
  delete: "/vault/delete",
  move: "/vault/move",
  "vault-new-wait": "/vault/new/wait",
  "session-get": "/vault/session/get",
  "session-put": "/vault/session/put",
  "use-check": "/vault/use/check",
});

export function isSeatVaultOperation(value: unknown): value is keyof typeof seatVaultPostRoutes {
  return typeof value === "string" && Object.hasOwn(seatVaultPostRoutes, value);
}

export function isSeatVaultPostRoute(route: string): boolean {
  return Object.values<string>(seatVaultPostRoutes).includes(route);
}
