import {
  closeSync, fstatSync, fsyncSync, ftruncateSync, mkdirSync, openSync, readdirSync,
  readSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { crc32, gzipSync, gunzipSync } from 'node:zlib';

// Each flush seals one file. Large bursts spill additional frames into the same
// file before its sync. Within a frame a market reader only inflates one lane.
const MAGIC = Buffer.from('GATORQ01');
const LANES = 64, FILTER = 128, DIRECTORY = 8 + FILTER;
const PREFIX = 40, HEADER = PREFIX + LANES * DIRECTORY;
const MAX_BLOCK = 32 * 1024 ** 2;
const MAX_FRAME = 24 * 1024 ** 2;
const CACHE_BYTES = 8 * 1024 ** 2;
const FILE = /^(\d+)-(\d+)\.gq$/u;
const TEMP = /^\d+\.gq\.tmp$/u;
export const MAX_PENDING_RECEIPTS = 8192;
export const EVIDENCE_FRAME_MS = 5000;
const EXPIRE_RECEIPTS = 512;

const fields = ['market', 'reporter', 'srcTs', 'at', 'seq', 'price', 'bid', 'ask',
  'priceUsd', 'baseVol24h', 'quoteVol24hUsd', 'span', 'firstTs', 'bytes'];
function decode(values) {
  const [market, reporter, srcTs, at, seq, price, bid, ask, priceUsd, baseVol24h, quoteVol24hUsd,
    span, firstTs, bytes] = values;
  return { market, reporter, srcTs, at, seq, price, bid, ask, priceUsd, baseVol24h, quoteVol24hUsd, span, firstTs, bytes };
}

function hash(value) {
  let h = 2166136261;
  for (let i = 0; i < value.length; i++) h = Math.imul(h ^ value.charCodeAt(i), 16777619);
  h ^= h >>> 16;
  return h >>> 0;
}

function filter(buffer, at, h, add) {
  let bit = h >>> 6;
  for (let i = 0; i < 3; i++) {
    const offset = at + ((bit >>> 3) % FILTER), mask = 1 << (bit & 7);
    if (add) buffer[offset] |= mask;
    else if (!(buffer[offset] & mask)) return false;
    bit = Math.imul(bit, 31) + (h >>> 17) + 1;
  }
  return true;
}

function read(fd, size, at) {
  const content = Buffer.allocUnsafe(size);
  let read = 0;
  while (read < size) {
    const n = readSync(fd, content, read, size - read, at + read);
    if (!n) throw new Error('Incomplete evidence segment');
    read += n;
  }
  return content;
}

function frameOf(header, remaining) {
  if (!header.subarray(0, MAGIC.length).equals(MAGIC)) return;
  const checksum = header.readUInt32LE(36);
  header.writeUInt32LE(0, 36);
  if (crc32(header) !== checksum) return;
  const from = header.readDoubleLE(8), to = header.readDoubleLE(16), size = header.readUInt32LE(28);
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from > to ||
      size < HEADER || size > Math.min(remaining, MAX_FRAME)) return;
  let end = HEADER;
  for (let lane = 0; lane < LANES; lane++) {
    const at = PREFIX + lane * DIRECTORY;
    const offset = header.readUInt32LE(at), length = header.readUInt32LE(at + 4);
    if (!length) continue;
    if (offset !== end || length > MAX_BLOCK || offset + length > size) return;
    end += length;
  }
  if (end === size) return { header, from, to, size, count: header.readUInt32LE(24) };
}

function initialBucket(path, id, seq) {
  const fd = openSync(path, 'r');
  try {
    const size = fstatSync(fd).size;
    if (size < HEADER) return;
    const bucket = { path, id, seq, size, frames: [], to: 0, count: 0 };
    for (let offset = 0; offset < size;) {
      if (size - offset < HEADER) return;
      const frame = frameOf(read(fd, HEADER, offset), size - offset);
      if (!frame || crc32(read(fd, frame.size - HEADER, offset + HEADER)) !== frame.header.readUInt32LE(32)) return;
      bucket.frames.push({ ...frame, offset });
      offset += frame.size;
      bucket.to = Math.max(bucket.to, frame.to);
      bucket.count += frame.count;
    }
    return bucket;
  } finally { closeSync(fd); }
}

function encode(rows) {
  const lanes = Array.from({ length: LANES }, () => []);
  const header = Buffer.alloc(HEADER);
  MAGIC.copy(header);
  let from = Infinity, to = 0;
  for (const row of rows) {
    const h = hash(row.market), lane = h % LANES;
    filter(header, PREFIX + lane * DIRECTORY + 8, h, true);
    lanes[lane].push(fields.map(key => row[key]));
    from = Math.min(from, row.srcTs);
    to = Math.max(to, row.srcTs);
  }
  const blocks = [header];
  let size = HEADER, checksum = 0;
  for (let lane = 0; lane < LANES; lane++) {
    if (!lanes[lane].length) continue;
    const data = Buffer.from(JSON.stringify(lanes[lane]));
    if (data.length > MAX_BLOCK) throw new RangeError('Evidence block exceeds its size limit');
    const compressed = gzipSync(data, { level: 1 });
    const at = PREFIX + lane * DIRECTORY;
    header.writeUInt32LE(size, at);
    header.writeUInt32LE(compressed.length, at + 4);
    checksum = crc32(compressed, checksum);
    blocks.push(compressed);
    size += compressed.length;
  }
  if (size > MAX_FRAME) throw new RangeError('Evidence frame exceeds its size limit');
  header.writeDoubleLE(from, 8);
  header.writeDoubleLE(to, 16);
  header.writeUInt32LE(rows.length, 24);
  header.writeUInt32LE(size, 28);
  header.writeUInt32LE(checksum, 32);
  header.writeUInt32LE(crc32(header), 36);
  return { bytes: Buffer.concat(blocks, size), frame: { header, from, to, size, count: rows.length } };
}

export function openEvidenceSegments(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const cache = new Map(), sealed = [], corrupt = [];
  let cacheBytes = 0, storedBytes = 0, maxSeq = 0, next = 0, open;
  for (const entry of readdirSync(path)) {
    if (TEMP.test(entry)) { unlinkSync(join(path, entry)); continue; }
    const name = FILE.exec(entry);
    if (!name) continue;
    const [seq, id] = name.slice(1).map(Number);
    if (!Number.isSafeInteger(seq) || !Number.isSafeInteger(id)) continue;
    // Preserve the sequence high-water mark even if the last file was corrupt.
    maxSeq = Math.max(seq, maxSeq);
    next = Math.max(id + 1, next);
    const file = join(path, entry);
    const bucket = initialBucket(file, id, seq);
    if (bucket) {
      sealed.push(bucket);
      storedBytes += bucket.size;
    } else corrupt.push(file);
  }
  sealed.sort((a, b) => a.seq - b.seq);
  let latestTime = 0;
  for (const bucket of sealed) bucket.maxEarlierTime = latestTime = Math.max(latestTime, bucket.to);

  function block(bucket, frame, lane, content) {
    const at = PREFIX + lane * DIRECTORY;
    const size = frame.header.readUInt32LE(at + 4);
    if (!size) return [];
    const key = bucket.id + ':' + frame.offset + ':' + lane;
    const prior = !content && cache.get(key);
    if (prior) {
      cache.delete(key);
      cache.set(key, prior);
      return prior.rows;
    }
    let fd, rows, bytes;
    try {
      const offset = frame.header.readUInt32LE(at);
      if (!content) fd = openSync(bucket.path, 'r');
      const compressed = content ? content.subarray(offset - HEADER, offset - HEADER + size) :
        read(fd, size, frame.offset + offset);
      const data = gunzipSync(compressed, { maxOutputLength: MAX_BLOCK });
      bytes = data.length * 4;
      rows = JSON.parse(data).map(decode);
    } catch (error) {
      if (error.code && !['ENOENT', 'Z_DATA_ERROR', 'Z_BUF_ERROR', 'ERR_BUFFER_TOO_LARGE'].includes(error.code)) throw error;
      return [];
    } finally { if (fd !== undefined) closeSync(fd); }
    if (!content && bytes <= CACHE_BYTES) {
      cache.set(key, { rows, bytes });
      cacheBytes += bytes;
      while (cacheBytes > CACHE_BYTES) {
        const oldest = cache.keys().next().value;
        cacheBytes -= cache.get(oldest).bytes;
        cache.delete(oldest);
      }
    }
    return rows;
  }

  function* frameRows(bucket, frame, market, from, to, h) {
    if (frame.from > to || frame.to < from) return;
    if (market === undefined) {
      const fd = openSync(bucket.path, 'r');
      let content;
      try { content = read(fd, frame.size - HEADER, frame.offset + HEADER); }
      finally { closeSync(fd); }
      if (crc32(content) !== frame.header.readUInt32LE(32)) return;
      for (let lane = 0; lane < LANES; lane++) yield* block(bucket, frame, lane, content);
      return;
    }
    const lane = h % LANES;
    if (!filter(frame.header, PREFIX + lane * DIRECTORY + 8, h, false)) return;
    for (const row of block(bucket, frame, lane)) {
      if (row.market === market && row.srcTs >= from && row.srcTs <= to) yield row;
    }
  }

  return {
    get maxSeq() { return maxSeq; },
    get bytes() { return storedBytes; },
    discardCorrupt() { for (const file of corrupt.splice(0)) unlinkSync(file); },
    append(rows, seq) {
      const { bytes, frame } = encode(rows);
      if (!open) {
        const id = next++, pathName = join(path, id + '.gq.tmp');
        open = { path: pathName, id, fd: openSync(pathName, 'ax', 0o600), frames: [], to: 0, size: 0, count: 0 };
      }
      open.fd ??= openSync(open.path, 'a');
      try { writeFileSync(open.fd, bytes); }
      catch (error) { ftruncateSync(open.fd, open.size); throw error; }
      open.frames.push({ ...frame, offset: open.size });
      open.count += rows.length;
      open.size += bytes.length;
      open.to = Math.max(open.to, frame.to);
      open.seq = seq;
      storedBytes += bytes.length;
    },
    seal() {
      if (!open?.frames.length) return;
      const destination = join(path, open.seq + '-' + open.id + '.gq');
      if (open.fd !== undefined) {
        fsyncSync(open.fd);
        closeSync(open.fd);
        open.fd = undefined;
      }
      renameSync(open.path, destination);
      open.path = destination;
      open.maxEarlierTime = latestTime = Math.max(latestTime, open.to);
      sealed.push(open);
      maxSeq = Math.max(maxSeq, open.seq);
      open = undefined;
    },
    close() {
      if (open?.fd !== undefined) closeSync(open.fd);
      open = undefined;
    },
    *rows({ market, from = 0, to = Number.MAX_SAFE_INTEGER, minFrom } = {}) {
      const h = market === undefined ? 0 : hash(market);
      for (let i = sealed.length; i >= 0; i--) {
        const bucket = i === sealed.length ? open : sealed[i];
        const lower = minFrom?.() ?? from;
        if (!bucket) continue;
        // The bound also includes expired files. That can only keep the scan
        // going longer, including when a later file contains old source times.
        if (i < sealed.length && bucket.maxEarlierTime < lower) break;
        if (bucket.to < lower) continue;
        for (let j = bucket.frames.length - 1; j >= 0; j--) {
          yield* frameRows(bucket, bucket.frames[j], market, minFrom?.() ?? lower, to, h);
        }
      }
    },
    expireBatch(cutoff, budget, preserve) {
      const index = sealed.findIndex(bucket => bucket.to < cutoff || storedBytes > budget);
      if (index === -1) return null;
      const bucket = sealed[index];
      // Keep the file readable until every chunk has been committed. Resume
      // the same chunk if a preservation transaction fails.
      const job = bucket.expiry ??= {
        pressure: bucket.to >= cutoff,
        rows: (function* () {
          for (const frame of bucket.frames) yield* frameRows(bucket, frame, undefined, 0, Number.MAX_SAFE_INTEGER, 0);
        })(),
        pending: [],
        done: false,
      };
      while (job.pending.length < EXPIRE_RECEIPTS && !job.done) {
        const row = job.rows.next();
        if (row.done) job.done = true;
        else job.pending.push(row.value);
      }
      if (job.pending.length) {
        preserve(job.pending, job.pressure);
        job.pending = [];
      }
      if (!job.done) return { count: 0 };
      unlinkSync(bucket.path);
      sealed.splice(index, 1);
      storedBytes -= bucket.size;
      return { count: bucket.count };
    },
  };
}
