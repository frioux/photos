export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

let onUnauthorized: () => void = () => {};

export function setUnauthorizedHandler(fn: () => void): void {
  onUnauthorized = fn;
}

export async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  // AbortSignal.timeout is missing before iOS 16.4; the deadline still holds there.
  const abort = new AbortController();
  const timer = typeof AbortSignal.timeout === "function" ? null : setTimeout(() => abort.abort(), 30_000);
  try {
    res = await fetch(path, {
      method,
      credentials: "same-origin",
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: timer === null ? AbortSignal.timeout(30_000) : abort.signal,
    });
  } catch {
    throw new ApiError(0, "Network error");
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
  if (!res.ok) {
    let message = res.statusText || `Error ${res.status}`;
    try {
      const j = (await res.json()) as { error?: string };
      if (j.error) message = j.error;
    } catch {
      // keep the status text
    }
    if (res.status === 401 && !path.startsWith("/api/auth/") && path !== "/api/me") onUnauthorized();
    throw new ApiError(res.status, message);
  }
  return (await res.json()) as T;
}

export function errorMessage(e: unknown): string {
  if (e instanceof DOMException && (e.name === "NotAllowedError" || e.name === "AbortError")) {
    return "The passkey prompt was cancelled or timed out.";
  }
  return e instanceof Error ? e.message : String(e);
}
