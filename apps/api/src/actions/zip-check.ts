/**
 * Word documents (.docx) and spreadsheets (.xlsx) are zip files. A small zip
 * can unpack to gigabytes and stop the worker, so before one is read, every
 * part is unpacked here with a hard limit on the total. The sizes a zip
 * declares are not trusted: the parts are really unpacked, then dropped.
 *
 * A zip lists its parts twice: in the directory at the end, and in a header
 * before each part. Readers differ in which they use (the spreadsheet reader
 * walks the headers from the start of the file and sizes its buffers from
 * them), so both lists must agree, part for part, and leave no bytes between
 * parts where an unlisted one could hide.
 */
import { inflateRawSync } from 'node:zlib';

/** The most a document may unpack to. Far beyond any real one. */
export const MAX_UNPACKED = 100 * 1024 * 1024;
const MAX_PARTS = 5_000;
/** Zip64 marks a size or position that does not fit here. Office documents never need it. */
const ZIP64 = 0xffffffff;
/** General purpose flag: sizes follow the data, in a data descriptor. */
const DESCRIPTOR = 0x0008;

interface Part {
  local: number;
  method: number;
  flags: number;
  packed: number;
  unpacked: number;
}

/** Null when the zip is safe to read, otherwise why not. */
export function zipProblem(zip: Buffer, limit = MAX_UNPACKED): string | null {
  // The end-of-directory record is in the last 64 KB.
  let end = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 65_557); i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) {
      end = i;
      break;
    }
  }
  if (end < 0) return 'it is not a valid file of this kind';
  const tooBig = 'it unpacks to more than ' + Math.round(limit / 1024 / 1024) + ' MB';
  const count = zip.readUInt16LE(end + 10);
  if (count > MAX_PARTS) return 'it has too many parts';
  const directory = zip.readUInt32LE(end + 16);
  if (directory === ZIP64 || directory > end) return 'it is damaged';

  // The directory's list.
  const parts: Part[] = [];
  let at = directory;
  for (let n = 0; n < count; n++) {
    if (at + 46 > zip.length || zip.readUInt32LE(at) !== 0x02014b50) return 'it is damaged';
    const part = {
      flags: zip.readUInt16LE(at + 8),
      method: zip.readUInt16LE(at + 10),
      packed: zip.readUInt32LE(at + 20),
      unpacked: zip.readUInt32LE(at + 24),
      local: zip.readUInt32LE(at + 42),
    };
    if (part.packed === ZIP64 || part.unpacked === ZIP64 || part.local === ZIP64) return 'it is damaged';
    if (part.unpacked > limit) return tooBig;
    parts.push(part);
    at += 46 + zip.readUInt16LE(at + 28) + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }

  // The headers' list: walked from the start, as a streaming reader does.
  parts.sort((a, b) => a.local - b.local);
  let budget = limit;
  at = 0;
  for (const part of parts) {
    if (part.local !== at || at + 30 > zip.length || zip.readUInt32LE(at) !== 0x04034b50) return 'it is damaged';
    const flags = zip.readUInt16LE(at + 6);
    const method = zip.readUInt16LE(at + 8);
    const packed = zip.readUInt32LE(at + 18);
    const unpacked = zip.readUInt32LE(at + 22);
    const descriptor = (flags & DESCRIPTOR) !== 0;
    if (method !== part.method || descriptor !== ((part.flags & DESCRIPTOR) !== 0)) return 'it is damaged';
    // With a data descriptor the header may leave the sizes as zero; otherwise they must match.
    const sizesAgree = packed === part.packed && unpacked === part.unpacked;
    if (!sizesAgree && !(descriptor && packed === 0 && unpacked === 0)) return 'it is damaged';
    // Stored data with its size only after it cannot be read safely from the start.
    if (descriptor && method === 0) return 'it is damaged';

    const start = at + 30 + zip.readUInt16LE(at + 26) + zip.readUInt16LE(at + 28);
    if (start + part.packed > directory) return 'it is damaged';
    const data = zip.subarray(start, start + part.packed);
    let size: number;
    if (method === 0) {
      size = data.length;
    } else if (method === 8) {
      try {
        size = inflateRawSync(data, { maxOutputLength: Math.max(1, budget) }).length;
      } catch (err) {
        if (err instanceof RangeError) return tooBig;
        return 'it is damaged';
      }
    } else {
      return 'it uses a kind of compression that is not supported';
    }
    // The declared size is what readers allocate, so it must be the real one.
    if (size !== part.unpacked) return 'it is damaged';
    budget -= size;
    if (budget < 0) return tooBig;

    at = start + part.packed;
    if (descriptor) {
      if (at + 4 <= zip.length && zip.readUInt32LE(at) === 0x08074b50) at += 4;
      if (at + 12 > directory) return 'it is damaged';
      if (zip.readUInt32LE(at + 4) !== part.packed || zip.readUInt32LE(at + 8) !== part.unpacked) return 'it is damaged';
      at += 12;
    }
  }
  // Nothing between the last part and the directory.
  if (at !== directory) return 'it is damaged';
  return null;
}
