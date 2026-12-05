/** Board schemas and results use public field names directly. */
export function publicBoardSchema<T>(schema: T): T {
  return schema;
}
export function publicBoardResult(value: unknown): unknown {
  return value;
}
