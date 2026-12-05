const NO_STORE = { "Cache-Control": "no-store" };

export function json(value, status = 200) {
  return Response.json(value, { status, headers: NO_STORE });
}

export function text(body, status) {
  return new Response(body, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });
}

export const invalidRequest = () => text("Invalid request\n", 400);
export const tooLarge = () => text("Payload too large", 413);
export const rateLimited = () => text("Rate limit exceeded", 429);

// Content-Length can be missing or wrong, so count bytes while reading.
async function readBytes(request, limit) {
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > limit) {
      reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export async function readJsonObject(request, limit, fields) {
  const bytes = await readBytes(request, limit);
  if (!bytes) return { error: tooLarge() };
  let value;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    return { error: invalidRequest() };
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return { error: invalidRequest() };
  if (Object.keys(value).length !== fields.length || !fields.every(field => Object.hasOwn(value, field))) {
    return { error: invalidRequest() };
  }
  return { value };
}
