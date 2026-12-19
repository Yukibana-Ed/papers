// requestUrl and request: Obsidian's network calls, without CORS limits there; here through a transport the host sets.

export interface RequestUrlParam {
    url: string;
    method?: string;
    contentType?: string;
    body?: string | ArrayBuffer;
    headers?: Record<string, string>;
    throw?: boolean;
}

export interface RequestUrlResponse {
    status: number;
    headers: Record<string, string>;
    arrayBuffer: ArrayBuffer;
    json: unknown;
    text: string;
}

export interface RequestUrlResponsePromise extends Promise<RequestUrlResponse> {
    arrayBuffer: Promise<ArrayBuffer>;
    json: Promise<unknown>;
    text: Promise<string>;
}

/** How requestUrl reaches the network. Obsidian has no CORS limits; a host may route requests through a proxy. */
export type RequestTransport = (url: string, init: RequestInit) => Promise<Response>;

let transport: RequestTransport = (url, init) => fetch(url, init);

/** Sets how requestUrl and request reach the network. */
export function setRequestTransport(next: RequestTransport): void {
    transport = next;
}

async function performRequest(param: RequestUrlParam | string): Promise<RequestUrlResponse> {
    const p = typeof param === 'string' ? { url: param } : param;
    const headers = new Headers(p.headers);
    if (p.contentType) headers.set('content-type', p.contentType);
    const res = await transport(p.url, { method: p.method ?? 'GET', headers, body: p.body ?? null });
    const arrayBuffer = await res.arrayBuffer();
    const text = new TextDecoder().decode(arrayBuffer);
    const out: Record<string, string> = {};
    res.headers.forEach((v, k) => (out[k] = v));
    if (res.status >= 400 && p.throw !== false) throw Object.assign(new Error(`Request failed, status ${res.status}`), { status: res.status, headers: out });
    let json: unknown = undefined;
    const response: RequestUrlResponse = {
        status: res.status,
        headers: out,
        arrayBuffer,
        text,
        get json() {
            json ??= JSON.parse(text) as unknown;
            return json;
        },
    };
    return response;
}

/** Fetches a URL as Obsidian's requestUrl does: the promise also has arrayBuffer, json and text promises. */
export function requestUrl(param: RequestUrlParam | string): RequestUrlResponsePromise {
    const promise = performRequest(param);
    // Made on first read, so a body that is not JSON, or a failed request, rejects only the promises someone awaits.
    return Object.defineProperties(promise, {
        arrayBuffer: { get: () => promise.then(r => r.arrayBuffer) },
        json: { get: () => promise.then(r => r.json) },
        text: { get: () => promise.then(r => r.text) },
    }) as RequestUrlResponsePromise;
}

/** Fetches a URL and returns its body as text. */
export async function request(param: RequestUrlParam | string): Promise<string> {
    return (await performRequest(param)).text;
}
