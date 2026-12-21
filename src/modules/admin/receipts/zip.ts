import { crc32 } from 'node:zlib';

// A small .zip writer for the accountant's package. Files are stored as they are (photos and PDFs don't get smaller) and passed on piece
// by piece, so a package of hundreds of receipts never sits in the server's memory. Sizes and checksums are known before a file starts,
// which every unzip program can read.

export interface ZipFile {
  name: string;
  size: number;
  crc32: number;
  body: AsyncIterable<Uint8Array>;
}
const MAX_TOTAL = 0xffff_fff0;

/** A file already in memory (the spreadsheet). */
export function zipBuffer(name: string, bytes: Buffer): ZipFile {
  return {
    name,
    size: bytes.length,
    crc32: crc32(bytes),
    // eslint-disable-next-line @typescript-eslint/require-await
    body: (async function* () {
      yield bytes;
    })(),
  };
}

/** The bytes of a zip holding `files`. Throws when a file turns out not to be the one that was announced. */
export async function* zipStream(
  files: AsyncIterable<ZipFile>,
  date = new Date(),
): AsyncGenerator<Uint8Array> {
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
  const day = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  const central: Buffer[] = [];
  let offset = 0;
  for await (const file of files) {
    const name = Buffer.from(file.name, 'utf8');
    // the fields the local and the central header share
    const shared = Buffer.alloc(26);
    shared.writeUInt16LE(20, 0); // zip version 2.0
    shared.writeUInt16LE(0x0800, 2); // the name is UTF-8
    shared.writeUInt16LE(0, 4); // stored
    shared.writeUInt16LE(time, 6);
    shared.writeUInt16LE(day, 8);
    shared.writeUInt32LE(file.crc32, 10);
    shared.writeUInt32LE(file.size, 14);
    shared.writeUInt32LE(file.size, 18);
    shared.writeUInt16LE(name.length, 22);
    if (offset + file.size + name.length + 100 > MAX_TOTAL)
      throw new Error('The package is larger than 4 GB.');

    yield Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), shared, name]);
    let size = 0;
    let crc = 0;
    for await (const chunk of file.body) {
      size += chunk.length;
      crc = crc32(chunk, crc);
      yield chunk;
    }
    if (size !== file.size || crc !== file.crc32)
      throw new Error(`${file.name} is not the file that was uploaded.`);

    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(offset, 10);
    central.push(Buffer.concat([Buffer.from('PK\x01\x02\x14\x00', 'latin1'), shared, tail, name]));
    offset += 30 + name.length + file.size;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06', 0, 'latin1');
  end.writeUInt16LE(central.length, 8);
  end.writeUInt16LE(central.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  yield Buffer.concat([directory, end]);
}
