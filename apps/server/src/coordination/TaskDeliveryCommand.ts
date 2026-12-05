/**
 * Turn starts made by the delivery loop carry this command-ID prefix; the IDs are
 * built in turnless/modules/coordination/delivery.mjs, which cannot import this.
 */
export const TURNLESS_DELIVERY_PREFIX = "turnless-delivery:";
export const isTurnlessDelivery = (commandId: string) =>
  commandId.startsWith(TURNLESS_DELIVERY_PREFIX);
