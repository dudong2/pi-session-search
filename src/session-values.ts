import { MAX_IDENTIFIER_LENGTH } from "./constants.ts";

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("expected an object");
  return value as Record<string, unknown>;
}

export function identifier(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length > MAX_IDENTIFIER_LENGTH ||
    !/^[A-Za-z0-9_.:@-]+$/.test(value)
  )
    throw new Error("invalid identifier");
  return value;
}

// Pi's OpenAI Responses adapter joins call and item IDs with a pipe.
export function toolCallIdentifier(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length > MAX_IDENTIFIER_LENGTH ||
    !/^[A-Za-z0-9_.:@|/+~=-]+$/.test(value)
  )
    throw new Error("invalid tool call identifier");
  return value;
}

export function timestamp(value: unknown): string {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value)))
    throw new Error("invalid timestamp");
  return new Date(value).toISOString();
}
