import jsqrModule from 'jsqr';

// jsqr ships CommonJS with a default export; under NodeNext the default import is typed as the
// module namespace. This resolves it once, typed, for every test that decodes a QR.
type Decode = (data: Uint8ClampedArray, width: number, height: number) => { data: string } | null;
const decode: Decode = ((jsqrModule as unknown as { default?: Decode }).default ?? jsqrModule) as unknown as Decode;

/** Decodes a QR code from RGBA pixels (independent of the encoder under test). */
export function decodeQr(rgba: Uint8ClampedArray, width: number, height: number): string | null {
  return decode(rgba, width, height)?.data ?? null;
}
