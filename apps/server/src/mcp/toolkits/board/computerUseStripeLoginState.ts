export type StripeLoginField = "identifier" | "password" | "totp";

const stripeLoginFields: readonly StripeLoginField[] = ["identifier", "password", "totp"];

export function nextStripeLoginField(submitted: ReadonlySet<string>): StripeLoginField | undefined {
  return stripeLoginFields.find((field) => !submitted.has(field));
}

export function stripeLoginReady(submitted: ReadonlySet<string>): boolean {
  return stripeLoginFields.every((field) => submitted.has(field));
}
