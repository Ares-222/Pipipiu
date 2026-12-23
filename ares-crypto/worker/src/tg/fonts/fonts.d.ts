// Wrangler Data rule (wrangler.toml rules): *.ttf импортируется как ArrayBuffer.
// В Node-тестах esbuild с loader 'binary' отдаёт Uint8Array — embedFont принимает оба.

declare module '*.ttf' {
  const buf: ArrayBuffer | Uint8Array;
  export default buf;
}
