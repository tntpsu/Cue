import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { deflateSync } from 'node:zlib'

const [source, output] = process.argv.slice(2)
if (!source || !output) throw new Error('Usage: node scripts/build-hub-icon.mjs <grid.txt> <icon.png>')
const grid = readFileSync(source, 'utf8').trim().split(/\r?\n/)
assert.equal(grid.length, 12)
assert(grid.every(row => /^[.#]{12}$/.test(row)))

// Each grid cell becomes one complete 2x2 block of #F4F4F4 or transparency.
const rows = Buffer.alloc(24 * (1 + 24 * 4))
for (let y = 0; y < 24; y++) for (let x = 0; x < 24; x++) {
  if (grid[y >> 1][x >> 1] === '#') {
    const i = y * 97 + 1 + x * 4
    rows.set([244, 244, 244, 255], i)
  }
}
function chunk(name, data) {
  const payload = Buffer.concat([Buffer.from(name), data])
  let crc = -1
  for (const byte of payload) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0)
  }
  const result = Buffer.alloc(payload.length + 8)
  result.writeUInt32BE(data.length)
  payload.copy(result, 4)
  result.writeUInt32BE((~crc) >>> 0, result.length - 4)
  return result
}
const ihdr = Buffer.alloc(13)
ihdr.writeUInt32BE(24, 0)
ihdr.writeUInt32BE(24, 4)
ihdr.set([8, 6], 8)
writeFileSync(output, Buffer.concat([
  Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', ihdr),
  chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0)),
]))
