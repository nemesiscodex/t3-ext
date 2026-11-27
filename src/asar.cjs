"use strict";

// Reads Electron's asar archive and writes a copy with one file replaced. Layout: an 8-byte
// pickle holding the header pickle's size, then the header pickle (payload size, string length,
// the JSON header, padding to 4 bytes), then the file data. Each file entry in the header gives
// its offset (a string) from the start of the data, and its size.
// `replaceFile` appends the new content after the existing data and points the entry at it, so
// every other file keeps its bytes and its offset, and `*.asar.unpacked` stays valid.

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

function readHeader(file) {
  const fd = fs.openSync(file, "r");
  try {
    const sizes = Buffer.alloc(16);
    fs.readSync(fd, sizes, 0, 16, 0);
    if (sizes.readUInt32LE(0) !== 4) throw new Error(`${file} is not an asar archive`);
    const headerPickleSize = sizes.readUInt32LE(4);
    const length = sizes.readUInt32LE(12);
    if (length > headerPickleSize) throw new Error(`${file} has a corrupt asar header`);
    const json = Buffer.alloc(length);
    fs.readSync(fd, json, 0, length, 16);
    return { header: JSON.parse(json.toString("utf8")), dataStart: 8 + headerPickleSize };
  } finally {
    fs.closeSync(fd);
  }
}

function entryOf(header, rel) {
  let node = header;
  for (const part of rel.split("/").filter(Boolean)) {
    node = node.files?.[part];
    if (!node) throw new Error(`No ${rel} in the archive`);
  }
  if (node.files || node.link) throw new Error(`${rel} in the archive is not a file`);
  if (node.unpacked) throw new Error(`${rel} is outside the archive, in .asar.unpacked`);
  return node;
}

function readFile(file, rel) {
  const { header, dataStart } = readHeader(file);
  const entry = entryOf(header, rel);
  const content = Buffer.alloc(entry.size);
  const fd = fs.openSync(file, "r");
  try {
    fs.readSync(fd, content, 0, entry.size, dataStart + Number(entry.offset));
  } finally {
    fs.closeSync(fd);
  }
  return content;
}

// The per-file hashes Electron checks when the EnableEmbeddedAsarIntegrityValidation fuse is on.
function integrity(content) {
  const blockSize = 4 * 1024 * 1024;
  const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
  const blocks = [];
  for (let at = 0; at < content.length; at += blockSize) blocks.push(sha256(content.subarray(at, at + blockSize)));
  if (blocks.length === 0) blocks.push(sha256(Buffer.alloc(0)));
  return { algorithm: "SHA256", hash: sha256(content), blockSize, blocks };
}

function headerBytes(header) {
  const json = Buffer.from(JSON.stringify(header), "utf8");
  const padded = Math.ceil(json.length / 4) * 4;
  const headerPickle = Buffer.alloc(8 + padded);
  headerPickle.writeUInt32LE(4 + padded, 0);
  headerPickle.writeUInt32LE(json.length, 4);
  json.copy(headerPickle, 8);
  const sizePickle = Buffer.alloc(8);
  sizePickle.writeUInt32LE(4, 0);
  sizePickle.writeUInt32LE(headerPickle.length, 4);
  return Buffer.concat([sizePickle, headerPickle]);
}

// Writes `dest`: `src` with `rel` holding `content`.
function replaceFile(src, dest, rel, content) {
  const { header, dataStart } = readHeader(src);
  const srcSize = fs.statSync(src).size;
  const entry = entryOf(header, rel);
  entry.offset = String(srcSize - dataStart);
  entry.size = content.length;
  if (entry.integrity) entry.integrity = integrity(content);

  const out = fs.openSync(dest, "w");
  const inp = fs.openSync(src, "r");
  try {
    fs.writeSync(out, headerBytes(header));
    const chunk = Buffer.alloc(8 << 20);
    for (let at = dataStart; at < srcSize; ) {
      const read = fs.readSync(inp, chunk, 0, Math.min(chunk.length, srcSize - at), at);
      if (read === 0) throw new Error(`${src} ended early`);
      fs.writeSync(out, chunk, 0, read);
      at += read;
    }
    fs.writeSync(out, content);
    fs.fsyncSync(out);
  } finally {
    fs.closeSync(inp);
    fs.closeSync(out);
  }
}

// A minimal archive from { "path/in/archive": Buffer | string }, for tests.
function build(dest, files) {
  const header = { files: {} };
  const parts = [];
  let offset = 0;
  for (const [rel, value] of Object.entries(files)) {
    const content = Buffer.from(value);
    const names = rel.split("/");
    let node = header;
    for (const name of names.slice(0, -1)) node = node.files[name] ??= { files: {} };
    node.files[names.at(-1)] = { size: content.length, offset: String(offset), integrity: integrity(content) };
    parts.push(content);
    offset += content.length;
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, Buffer.concat([headerBytes(header), ...parts]));
}

module.exports = { readHeader, readFile, replaceFile, build };
