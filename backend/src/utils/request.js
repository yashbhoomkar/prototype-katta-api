export const COOKIE = 'tk_session';

/**
 * Default ordered list of trusted proxy headers carrying the visitor IP.
 * Nginx sets X-Real-IP from Cloudflare's CF-Connecting-IP on the VPS.
 */
export const DEFAULT_IP_HEADERS = 'x-real-ip,cf-connecting-ip';

/**
 * Build a function that extracts the client IP from trusted headers or the socket.
 */
export const ipReader = (list = DEFAULT_IP_HEADERS) => {
  const names = String(list).split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
  return (request) => {
    for (const name of names) {
      const value = request.headers[name];
      if (value) return String(value);
    }
    return String(request.socket?.remoteAddress || '?');
  };
};

export const clientIp = ipReader(process.env.CLIENT_IP_HEADERS || DEFAULT_IP_HEADERS);

/**
 * Read a named cookie from the request Cookie header.
 */
export function tokenOf(request, cookieName = COOKIE) {
  for (const part of String(request.headers.cookie || '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === cookieName) return v.join('=');
  }
  return null;
}

/**
 * Format an HttpOnly SameSite=Lax session cookie header value.
 */
export function serializeCookie(token, maxAge, { secure = true, name = COOKIE } = {}) {
  return `${name}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}

/**
 * Read and parse a JSON request body with a strict byte limit.
 * Drains oversized streams before rejecting/resolving so the client receives a clean 413.
 */
export function readJsonBody(request, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let over = Number(request.headers['content-length']) > limit;
    const chunks = [];
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) over = true;
      if (!over) chunks.push(chunk);
    });
    request.on('end', () => {
      if (over) return reject(Object.assign(new Error('Request body too large'), { code: 'too_large' }));
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        reject(Object.assign(new Error('Invalid JSON body'), { code: 'bad_json' }));
      }
    });
    request.on('error', reject);
  });
}
