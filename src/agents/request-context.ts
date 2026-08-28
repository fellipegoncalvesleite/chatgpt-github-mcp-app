export function normalizeRequestIdHeader(value: string | string[] | undefined): string | null {
  if (Array.isArray(value) && value.length !== 1) return null;
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== "string" || raw.length === 0) return null;
  const requestId = raw.split("/", 1)[0]!.trim();
  if (requestId.length === 0 || requestId.length > 100) return null;
  return /^[A-Za-z0-9_-]+$/.test(requestId) ? requestId : null;
}
