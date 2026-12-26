#!/usr/bin/env node
/**
 * Stage the extraResources bundled into Electron Builder artifacts:
 *   release-resources/bin/htk[.exe]  ->  <resources>/bin/htk[.exe]
 *   release-resources/proto/htk.proto -> <resources>/proto/htk.proto
 *
 * Run automatically by the `package:*` scripts before electron-builder. The
 * staged binary is validated (format + architecture) so a macOS artifact can
 * never silently ship an arm64 daemon on x64, or a non-Windows executable as
 * `htk.exe`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(scriptDir, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const stagingRoot = path.join(appRoot, 'release-resources');
const protoSource = path.join(repoRoot, 'core', 'crates', 'htk-proto', 'proto', 'htk.proto');

const TRIPLES = {
  darwin: {
    x64: 'x86_64-apple-darwin',
    arm64: 'aarch64-apple-darwin',
  },
  win32: {
    x64: 'x86_64-pc-windows-msvc',
    arm64: 'aarch64-pc-windows-msvc',
  },
  linux: {
    x64: 'x86_64-unknown-linux-gnu',
    arm64: 'aarch64-unknown-linux-gnu',
  },
};

function fail(message) {
  console.error(`stage-release-resources: ${message}`);
  process.exit(1);
}

function normalizePlatform(value) {
  const raw = String(value ?? '').trim().toLowerCase();
  if (raw === 'mac' || raw === 'macos' || raw === 'darwin') return 'darwin';
  if (raw === 'win' || raw === 'windows' || raw === 'win32') return 'win32';
  if (raw === 'linux') return 'linux';
  throw new Error(`Unsupported platform "${value}" (use mac, win or linux)`);
}

function normalizeArch(value) {
  const raw = String(value ?? '').trim().toLowerCase();
  if (raw === 'x64' || raw === 'x86_64' || raw === 'amd64') return 'x64';
  if (raw === 'arm64' || raw === 'aarch64') return 'arm64';
  throw new Error(`Unsupported architecture "${value}" (use x64 or arm64)`);
}

function parseArgs(argv) {
  const options = {
    platform: normalizePlatform(process.env.HTK_TARGET_PLATFORM || process.platform),
    arch: normalizeArch(process.env.HTK_TARGET_ARCH || process.arch),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/stage-release-resources.mjs [--platform mac|win|linux] [--arch x64|arm64]',
      );
      process.exit(0);
    }
    if (arg === '--platform' || arg === '-p') {
      options.platform = normalizePlatform(argv[++i]);
    } else if (arg.startsWith('--platform=')) {
      options.platform = normalizePlatform(arg.slice('--platform='.length));
    } else if (arg === '--arch' || arg === '-a') {
      options.arch = normalizeArch(argv[++i]);
    } else if (arg.startsWith('--arch=')) {
      options.arch = normalizeArch(arg.slice('--arch='.length));
    } else {
      throw new Error(`Unknown argument ${arg}`);
    }
  }
  return options;
}

function executableName(platform) {
  return platform === 'win32' ? 'htk.exe' : 'htk';
}

function binaryCandidates(platform, arch, exe) {
  const triple = TRIPLES[platform][arch];
  const candidates = [];
  for (const key of ['HTK_DAEMON_BIN', 'HTK_BIN']) {
    const override = process.env[key]?.trim();
    if (override) candidates.push(path.resolve(override));
  }
  candidates.push(path.join(repoRoot, 'core', 'target', triple, 'release', exe));
  if (platform === process.platform && arch === process.arch) {
    candidates.push(path.join(repoRoot, 'core', 'target', 'release', exe));
  }
  return { triple, candidates: Array.from(new Set(candidates)) };
}

function readBinaryInfo(filePath) {
  const stat = fs.statSync(filePath);
  if (!stat.isFile() || stat.size < 64) return null;
  const length = Math.min(stat.size, 64 * 1024);
  const buffer = Buffer.alloc(length);
  const handle = fs.openSync(filePath, 'r');
  try {
    fs.readSync(handle, buffer, 0, length, 0);
  } finally {
    fs.closeSync(handle);
  }

  // ELF
  if (
    buffer[0] === 0x7f &&
    buffer[1] === 0x45 &&
    buffer[2] === 0x4c &&
    buffer[3] === 0x46
  ) {
    if (buffer[4] !== 2) return { platform: 'linux', archs: [] };
    const littleEndian = buffer[5] === 1;
    const machine = littleEndian ? buffer.readUInt16LE(18) : buffer.readUInt16BE(18);
    const arch = machine === 0x3e ? 'x64' : machine === 0xb7 ? 'arm64' : null;
    return { platform: 'linux', archs: arch ? [arch] : [] };
  }

  // PE/COFF
  if (buffer[0] === 0x4d && buffer[1] === 0x5a) {
    const peOffset = buffer.readUInt32LE(0x3c);
    if (
      peOffset + 6 <= buffer.length &&
      buffer.subarray(peOffset, peOffset + 4).toString('latin1') === 'PE\0\0'
    ) {
      const machine = buffer.readUInt16LE(peOffset + 4);
      const arch = machine === 0x8664 ? 'x64' : machine === 0xaa64 ? 'arm64' : null;
      return { platform: 'win32', archs: arch ? [arch] : [] };
    }
    return null;
  }

  // Mach-O thin (little or big endian)
  const magicLE = buffer.readUInt32LE(0);
  const magicBE = buffer.readUInt32BE(0);
  const isMachMagic = (magic) =>
    magic === 0xfeedface || magic === 0xfeedfacf || magic === 0xcefaedfe || magic === 0xcffaedfe;
  if (isMachMagic(magicLE) || isMachMagic(magicBE)) {
    const littleEndian = isMachMagic(magicLE);
    const cpu = littleEndian ? buffer.readUInt32LE(4) : buffer.readUInt32BE(4);
    const arch = cpu === 0x01000007 ? 'x64' : cpu === 0x0100000c ? 'arm64' : null;
    return { platform: 'darwin', archs: arch ? [arch] : [] };
  }

  // Mach-O universal/fat (big-endian headers)
  if (magicBE === 0xcafebabe || magicBE === 0xcafebabf) {
    const fat64 = magicBE === 0xcafebabf;
    const count = buffer.readUInt32BE(4);
    const entrySize = fat64 ? 32 : 20;
    const archs = [];
    for (let index = 0; index < count; index += 1) {
      const entry = 8 + index * entrySize;
      if (entry + 4 > buffer.length) break;
      const cpu = buffer.readUInt32BE(entry);
      if (cpu === 0x01000007) archs.push('x64');
      if (cpu === 0x0100000c) archs.push('arm64');
    }
    return { platform: 'darwin', archs: Array.from(new Set(archs)) };
  }

  return null;
}

function findDaemonBinary(platform, arch) {
  const exe = executableName(platform);
  const { triple, candidates } = binaryCandidates(platform, arch, exe);
  const selected = candidates.find((candidate) => {
    try {
      return fs.statSync(candidate).isFile();
    } catch {
      return false;
    }
  });
  const buildHint =
    `cd core && cargo build --release -p htk-cli --target ${triple}\n` +
    'Or point HTK_DAEMON_BIN at an existing release binary for this platform/architecture.';
  if (!selected) {
    fail(
      `No ${exe} binary found for ${platform}-${arch} (${triple}).\n` +
        `Looked in:\n${candidates.map((item) => `  - ${item}`).join('\n')}\n` +
        buildHint,
    );
  }

  const info = readBinaryInfo(selected);
  if (!info) {
    fail(`${selected} is not a recognized executable (Mach-O, PE or ELF).`);
  }
  if (info.platform !== platform) {
    fail(
      `${selected} is a ${info.platform} binary, but ${platform} resources are being staged. ` +
        `Set HTK_DAEMON_BIN to a ${platform}-${arch} build.`,
    );
  }
  if (!info.archs.includes(arch)) {
    fail(
      `${selected} targets [${info.archs.join(', ') || 'unknown'}], but ${arch} is required for ` +
        `${platform}. Build the ${triple} target or set HTK_DAEMON_BIN.`,
    );
  }
  return selected;
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
  const { platform, arch } = options;
  const exe = executableName(platform);

  if (!fs.existsSync(protoSource)) {
    fail(`Missing protobuf contract at ${protoSource}`);
  }
  if (fs.statSync(protoSource).size === 0) {
    fail(`Protobuf contract at ${protoSource} is empty`);
  }

  const binarySource = findDaemonBinary(platform, arch);
  const stagingBin = path.join(stagingRoot, 'bin');
  const stagingProto = path.join(stagingRoot, 'proto');
  fs.rmSync(stagingRoot, { recursive: true, force: true });
  fs.mkdirSync(stagingBin, { recursive: true });
  fs.mkdirSync(stagingProto, { recursive: true });

  const binaryTarget = path.join(stagingBin, exe);
  fs.copyFileSync(binarySource, binaryTarget);
  if (platform !== 'win32') fs.chmodSync(binaryTarget, 0o755);

  const protoTarget = path.join(stagingProto, 'htk.proto');
  fs.copyFileSync(protoSource, protoTarget);

  console.log(`Staged release resources for ${platform}-${arch}:`);
  console.log(`  bin/${exe} <- ${binarySource}`);
  console.log(`  proto/htk.proto <- ${protoSource}`);
}

main();
