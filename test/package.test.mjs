import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { crc32, inflateRawSync } from "node:zlib";
import { joined } from "../tools/build.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
// Expected public contents of the installer, independent of the writer's FILES list.
const names = [
  "Installieren.cmd", "Deinstallieren.cmd", "install.ps1", "uninstall.ps1",
  "LIES MICH.txt", "ANLEITUNG.md", "LICENSE", "playlistMixer.js",
  "CustomApps/playlist-mixer/index.js", "CustomApps/playlist-mixer/manifest.json",
];

// Read via the central directory, as an unzip program would. The writer emits
// ordinary ZIP entries with sizes and CRC stored in both headers.
function readEntries(zip) {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
  assert.notEqual(end, -1, "missing ZIP end record");
  assert.equal(end + 22 + zip.readUInt16LE(end + 20), zip.length, "end record length");
  assert.equal(zip.readUInt16LE(end + 4), 0, "archive disk");
  assert.equal(zip.readUInt16LE(end + 6), 0, "central directory disk");
  const count = zip.readUInt16LE(end + 10);
  assert.equal(zip.readUInt16LE(end + 8), count, "entries on this disk");
  const dirStart = zip.readUInt32LE(end + 16);
  let pos = dirStart;
  assert.equal(pos + zip.readUInt32LE(end + 12), end, "central directory size");
  const entries = new Map();
  for (let i = 0; i < count; i++) {
    assert.equal(zip.readUInt32LE(pos), 0x02014b50, "central header");
    const nameLen = zip.readUInt16LE(pos + 28);
    const name = zip.toString("utf8", pos + 46, pos + 46 + nameLen);
    assert.equal(zip.readUInt16LE(pos + 34), 0, name + ": local header disk");
    const local = zip.readUInt32LE(pos + 42);
    assert.equal(zip.readUInt32LE(local), 0x04034b50, name + ": local header");
    const nameEnd = local + 30 + zip.readUInt16LE(local + 26);
    assert.equal(zip.toString("utf8", local + 30, nameEnd), name);
    const needed = zip.readUInt16LE(pos + 6);
    assert.equal(zip.readUInt16LE(local + 4), needed, name + ": version needed");
    assert.ok(needed <= 20, name + ": requires more than ZIP 2.0");
    const flags = zip.readUInt16LE(pos + 8);
    assert.equal(zip.readUInt16LE(local + 6), flags, name + ": flags");
    // Only the UTF-8 name bit and deflate-level hints apply to this format.
    assert.equal(flags & ~0x0806, 0, name + ": unsupported flags");
    const method = zip.readUInt16LE(pos + 10);
    assert.equal(zip.readUInt16LE(local + 8), method, name + ": method");
    const size = zip.readUInt32LE(pos + 20);
    assert.equal(zip.readUInt32LE(local + 18), size, name + ": compressed size");
    const start = nameEnd + zip.readUInt16LE(local + 28);
    assert.ok(start + size <= dirStart, name + ": truncated packed data");
    const packed = zip.subarray(start, start + size);
    assert.ok(method === 0 || method === 8, name + ": unsupported compression");
    const data = method === 8 ? inflateRawSync(packed) : packed;
    const crc = crc32(data);
    assert.equal(zip.readUInt32LE(pos + 16), crc, name + ": central CRC");
    assert.equal(zip.readUInt32LE(local + 14), crc, name + ": local CRC");
    assert.equal(zip.readUInt32LE(pos + 24), data.length, name + ": central size");
    assert.equal(zip.readUInt32LE(local + 22), data.length, name + ": local size");
    assert.ok(!entries.has(name), name + ": duplicate entry");
    entries.set(name, data);
    pos += 46 + nameLen + zip.readUInt16LE(pos + 30) + zip.readUInt16LE(pos + 32);
  }
  assert.equal(pos, end, "central directory entry count");
  return entries;
}

test("Release-ZIP enthält die lesbaren Installationsdateien mit korrekten Zeilenenden", (t) => {
  // Packaging also rewrites playlistMixer.js. Isolate that write from the build
  // consistency test and never overwrite a developer's existing release ZIP.
  const dist = path.join(ROOT, "dist");
  fs.mkdirSync(dist, { recursive: true });
  const dir = fs.mkdtempSync(path.join(dist, "package-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const subdir of ["tools", "src"]) {
    fs.cpSync(path.join(ROOT, subdir), path.join(dir, subdir), { recursive: true });
  }
  const expected = new Map();
  for (const name of names) {
    if (name === "playlistMixer.js") {
      expected.set(name, Buffer.from(joined()));
      fs.writeFileSync(path.join(dir, name), "stale build\n");
      continue;
    }
    const source = name === "ANLEITUNG.md" ? "docs/ANLEITUNG.md" : name;
    let input = fs.readFileSync(path.join(ROOT, source));
    expected.set(name, input);
    if (/\.(cmd|ps1|txt)$/.test(name)) {
      // Git normally checks these out as CRLF, masking a missing conversion.
      const lines = input.toString("utf8").split(/\r?\n/);
      expected.set(name, Buffer.from(lines.join("\r\n")));
      input = Buffer.from(lines.join("\n").replace("\n", "\r\n"));
    }
    const dest = path.join(dir, source);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, input);
  }

  execFileSync(process.execPath, ["tools/package.mjs"], { cwd: dir });
  const entries = readEntries(fs.readFileSync(path.join(dir, "dist", "Playlist-Mixer.zip")));
  assert.deepEqual([...entries.keys()].sort(), [...names].sort());
  for (const [name, bytes] of expected) {
    assert.ok(entries.get(name).equals(bytes), name + ": unexpected file contents");
  }
});
