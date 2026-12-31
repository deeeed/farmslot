/** A larger frame would hold up the keys and heartbeats that share its socket. */
const MAX_STREAM_FRAME_BYTES = 48 * 1024;
/** Room for the frame's identifiers: about ten, of at most 512 characters each. */
const MAX_TEXT_BYTES = MAX_STREAM_FRAME_BYTES - 8 * 1024;
const MAX_FRAME_CHARACTERS = 32 * 1024;

/** UTF-8 bytes of one UTF-16 code unit inside a JSON string. */
function encodedBytes(code: number): number {
  // Control characters are escaped, all but \b \t \n \f \r as \uXXXX.
  if (code < 0x20) return code >= 0x08 && code <= 0x0d && code !== 0x0b ? 2 : 6;
  if (code < 0x80) return code === 0x22 || code === 0x5c ? 2 : 1;
  if (code < 0x800) return 2;
  // An unpaired surrogate is escaped as \uXXXX, and a paired one costs less than counted here.
  return code >= 0xd800 && code <= 0xdfff ? 6 : 3;
}

/** Where the frame that starts at `start` must end to stay within the limit once it is encoded. */
export function frameTextEnd(text: string, start: number): number {
  let end = Math.min(text.length, start + MAX_FRAME_CHARACTERS);
  // Measuring natively is far cheaper than the count below, and ordinary output fits.
  if (Buffer.byteLength(JSON.stringify(text.slice(start, end))) > MAX_TEXT_BYTES) {
    end = start;
    for (let bytes = 0; ; end += 1) {
      bytes += encodedBytes(text.charCodeAt(end));
      if (bytes > MAX_TEXT_BYTES) break;
    }
  }
  // Never between the halves of a surrogate pair.
  return end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]) ? end - 1 : end;
}
