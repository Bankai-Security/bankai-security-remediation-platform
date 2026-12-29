// Reads scanner output, whose shape is never certain.
export type JsonObject = Record<string, unknown>;
export const object = (v: unknown): JsonObject => v && typeof v === "object" && !Array.isArray(v) ? v as JsonObject : {};
export const str = (v: unknown): string | null => typeof v === "string" && v.trim() ? v.trim() : null;
export const arr = (v: unknown): unknown[] => Array.isArray(v) ? v : [];
