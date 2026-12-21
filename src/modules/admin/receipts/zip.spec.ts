import { mkdtempSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { zipBuffer, zipStream, type ZipFile } from './zip.js';

const zip = async (files: ZipFile[]) => {
  const chunks: Uint8Array[] = [];
  const list = (async function* () {
    yield* files;
  })();
  for await (const chunk of zipStream(list)) chunks.push(chunk);
  return Buffer.concat(chunks);
};

describe('zipStream', () => {
  it('makes a zip another program can read, with accents in a name', async () => {
    const bytes = await zip([
      zipBuffer('a.txt', Buffer.from('hello')),
      zipBuffer('receipts/café.txt', Buffer.from('crème')),
    ]);
    // the way any unzip program goes: the end record, then the list of files, then each file
    const end = bytes.length - 22;
    expect(bytes.readUInt32LE(end)).toBe(0x06054b50);
    expect(bytes.readUInt16LE(end + 10)).toBe(2);
    let at = bytes.readUInt32LE(end + 16);
    const found: Record<string, string> = {};
    for (let i = 0; i < 2; i++) {
      expect(bytes.readUInt32LE(at)).toBe(0x02014b50);
      const size = bytes.readUInt32LE(at + 24);
      const nameLength = bytes.readUInt16LE(at + 28);
      const local = bytes.readUInt32LE(at + 42);
      const name = bytes.toString('utf8', at + 46, at + 46 + nameLength);
      expect(bytes.readUInt32LE(local)).toBe(0x04034b50);
      const from = local + 30 + bytes.readUInt16LE(local + 26);
      found[name] = bytes.toString('utf8', from, from + size);
      at += 46 + nameLength;
    }
    expect(found).toEqual({ 'a.txt': 'hello', 'receipts/café.txt': 'crème' });
  });

  it.runIf(process.platform === 'win32')(
    'opens in Windows',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'zip-'));
      writeFileSync(join(dir, 'a.zip'), await zip([zipBuffer('x/b.txt', Buffer.from('ok'))]));
      execFileSync('powershell', [
        '-NoProfile',
        '-Command',
        `Expand-Archive -LiteralPath '${join(dir, 'a.zip')}' -DestinationPath '${join(dir, 'out')}'; if ((Get-Content '${join(dir, 'out', 'x', 'b.txt')}') -ne 'ok') { exit 1 }`,
      ]);
    },
    30_000,
  );

  it('stops when a stored file is not the one that was uploaded', async () => {
    const file = zipBuffer('a.txt', Buffer.from('hello'));
    await expect(zip([{ ...file, crc32: 1 }])).rejects.toThrow('a.txt is not the file');
  });
});
