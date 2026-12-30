// React Native's `Response` (whatwg-fetch) turns a `ReadableStream` body into the text
// "[object ReadableStream]", and its Blob can't hold bytes. RTC responses there use this instead:
// the part of `Response` that Effect's FetchHttpClient and our callers read, over the stream.
import type { RtcResponseFactory } from "./httpExecutor.ts";

const decoder = new TextDecoder();

class RtcStreamResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly statusText = "";
  readonly headers: Headers;
  readonly url = "";
  readonly redirected = false;
  readonly type = "basic";
  readonly body: ReadableStream<Uint8Array> | null;
  private consumed = false;

  constructor(
    body: ReadableStream<Uint8Array> | null,
    init: { readonly status: number; readonly headers: Headers },
  ) {
    this.body = body;
    this.status = init.status;
    this.ok = init.status >= 200 && init.status < 300;
    this.headers = init.headers;
  }

  get bodyUsed(): boolean {
    return this.consumed || (this.body?.locked ?? false);
  }

  async bytes(): Promise<Uint8Array<ArrayBuffer>> {
    if (this.bodyUsed) throw new TypeError("RTC HTTP: the body was already read");
    this.consumed = true;
    if (this.body === null) return new Uint8Array();
    const reader = this.body.getReader();
    const chunks: Array<Uint8Array> = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
    }
    const out = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  }

  async arrayBuffer(): Promise<ArrayBuffer> {
    return (await this.bytes()).buffer;
  }

  async text(): Promise<string> {
    return decoder.decode(await this.bytes());
  }

  async json(): Promise<unknown> {
    return JSON.parse(await this.text());
  }

  blob(): Promise<Blob> {
    return Promise.reject(new TypeError("RTC HTTP: Blob bodies are not supported here"));
  }

  formData(): Promise<FormData> {
    return Promise.reject(new TypeError("RTC HTTP: FormData bodies are not supported here"));
  }

  clone(): never {
    throw new TypeError("RTC HTTP: responses can't be cloned here");
  }
}

/** @public */
export const makeStreamResponse: RtcResponseFactory = (body, init) =>
  new RtcStreamResponse(body, init) as unknown as Response;
