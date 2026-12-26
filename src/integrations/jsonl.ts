import { createReadStream } from "node:fs";

// Bound memory by record size. readLines would silently replace invalid UTF-8.
export async function* lines(path: string) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let partial = "";
  for await (const chunk of createReadStream(path)) {
    const parts = decoder.decode(chunk, { stream: true }).split("\n");
    parts[0] = partial + parts[0];
    partial = parts.pop()!;
    yield* parts;
  }
  yield partial + decoder.decode();
}
