// A file (or byte range of it) as a web ReadableStream for route responses. Server-only.
//
// Not Node's Readable.toWeb: when the browser cancels a download (a <video> seeking or
// switching source does this all the time), toWeb can still push a chunk into the
// closed stream and throw "Invalid state: Controller is already closed" as an uncaught
// exception, which kills the whole server. Here a cancel just stops reading the file.
import { createReadStream, type ReadStream } from "node:fs";

export function fileStream(filePath: string, range?: { start: number; end: number }): ReadableStream<Uint8Array> {
  let file: ReadStream | null = null;
  let done = false;
  const finish = () => { done = true; file?.destroy(); };
  return new ReadableStream<Uint8Array>({
    start(controller) {
      file = createReadStream(filePath, { ...range, highWaterMark: 256 * 1024 });
      file.on("data", chunk => {
        if (done) return;
        try {
          controller.enqueue(new Uint8Array(chunk as Buffer));
        } catch {
          finish(); // the response was closed under us
          return;
        }
        if ((controller.desiredSize ?? 1) <= 0) file?.pause(); // let the browser catch up
      });
      file.on("end", () => { if (done) return; done = true; try { controller.close(); } catch { /* already closed */ } });
      file.on("error", err => { if (done) return; done = true; try { controller.error(err); } catch { /* already closed */ } });
    },
    pull() { if (!done) file?.resume(); },
    cancel() { finish(); },
  }, { highWaterMark: 4 }); // at most ~1 MB buffered per response
}

const INLINE = /^(image\/(png|jpeg|gif|webp|avif|bmp)|video\/|audio\/|application\/pdf$)/;

/** A file response with HTTP Range support (so videos can seek), nosniff and a sandbox CSP. */
export function fileResponse(req: Request, file: { filePath: string; size: number; mimeType: string }, cache = "private, max-age=31536000, immutable"): Response {
  const headers: Record<string, string> = {
    "Content-Type": file.mimeType,
    "Accept-Ranges": "bytes",
    "Cache-Control": cache,
    "X-Content-Type-Options": "nosniff",
    // Audio/video can't run scripts; sandboxing them only breaks the browser's built-in player when opened in a tab.
    "Content-Security-Policy": `default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'${/^(audio|video)\//.test(file.mimeType) ? "" : "; sandbox"}`,
    "Content-Disposition": INLINE.test(file.mimeType) ? "inline" : "attachment",
  };
  const range = req.headers.get("range");
  const m = range ? /^bytes=(\d*)-(\d*)$/.exec(range) : null;
  if (m && (m[1] || m[2])) {
    let start = m[1] ? parseInt(m[1], 10) : file.size - parseInt(m[2], 10);
    let end = m[1] && m[2] ? parseInt(m[2], 10) : file.size - 1;
    start = Math.max(0, start);
    end = Math.min(end, file.size - 1);
    if (start > end) return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${file.size}` } });
    return new Response(fileStream(file.filePath, { start, end }), {
      status: 206,
      headers: { ...headers, "Content-Range": `bytes ${start}-${end}/${file.size}`, "Content-Length": String(end - start + 1) },
    });
  }
  return new Response(fileStream(file.filePath), { headers: { ...headers, "Content-Length": String(file.size) } });
}
