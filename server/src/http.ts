export class UpstreamError extends Error {
  constructor(
    public service: string,
    public status: number,
    message: string,
  ) {
    super(`${service}: ${message}`);
  }
}

/** Small fetch wrapper: JSON in, JSON out, readable errors, 15s timeout (timeoutMs for the odd slow call). */
export async function requestJson<T>(
  service: string,
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: unknown; timeoutMs?: number; onBody?: (bytes: number) => void } = {},
): Promise<T> {
  const res = await fetch(url, {
    method: init.method ?? 'GET',
    headers: {
      Accept: 'application/json',
      ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...init.headers,
    },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(init.timeoutMs ?? 15_000),
  });
  const text = await res.text();
  init.onBody?.(Buffer.byteLength(text));
  if (!res.ok) {
    let message = text.slice(0, 300) || res.statusText;
    try {
      const parsed = JSON.parse(text);
      message = parsed.message ?? parsed.error ?? (Array.isArray(parsed) ? parsed[0]?.errorMessage : undefined) ?? message;
    } catch {
      // not JSON, keep raw text
    }
    throw new UpstreamError(service, res.status, message);
  }
  return (text ? JSON.parse(text) : undefined) as T;
}
