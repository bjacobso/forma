#!/usr/bin/env node
/**
 * Build a standalone `forma` CLI binary.
 *
 * Targets:
 *   --target node-sea   Bundle `packages/host/dist/cli-static.mjs` into a single CJS
 *                       artifact via tsdown and package it as a Node 24 Single Executable
 *                       Application (zero extra runtime dependencies).
 *   --target perry      Compile `packages/host/dist/cli-static.mjs` ahead-of-time via
 *                       Perry (`perry compile`, experimental).
 *   --target auto       Defaults to `node-sea` for fast, deterministic builds.
 */
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SEA_FUSE_OFF = Buffer.from("NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2:0");
const SEA_FUSE_ON = Buffer.from("NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2:1");

const USAGE = `Usage: node scripts/build-binary.mjs [--target auto|node-sea|perry] [--out <path>] [--json]

Options:
  --target <target>  Build target: auto (default: node-sea), node-sea, or perry
  --out <path>       Output executable path (default: .context/bin/forma)
  --json             Print build metadata as JSON
  -h, --help         Show this help
`;

export function parseArgs(argv) {
  let target = "auto";
  let out = resolve(REPO_ROOT, ".context/bin/forma");
  let json = false;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--target") {
      const next = argv[++i];
      if (!next || !["auto", "node-sea", "perry"].includes(next)) {
        throw new Error(`Invalid --target value: ${next ?? "(missing)"}. Expected auto, node-sea, or perry.`);
      }
      target = next;
    } else if (arg === "--out") {
      const next = argv[++i];
      if (!next) throw new Error("Missing value for --out");
      out = resolve(next);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { target, out, json, help };
}

function runOrThrow(cmd, args, options = {}) {
  const result = spawnSync(cmd, args, {
    encoding: "utf8",
    stdio: options.capture ? "pipe" : "inherit",
    ...options,
  });
  if (result.error) {
    throw new Error(`Failed to spawn ${cmd}: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const detail = options.capture ? `\n${result.stdout ?? ""}\n${result.stderr ?? ""}` : "";
    throw new Error(`${cmd} ${args.join(" ")} exited with code ${result.status}${detail}`);
  }
  return result;
}

function ensureStaticCliBuilt() {
  const entry = resolve(REPO_ROOT, "packages/host/dist/cli-static.mjs");
  if (!existsSync(entry)) {
    throw new Error(
      `Missing ${entry}. Run \`pnpm turbo build --filter=@forma-language/host\` first.`,
    );
  }
  return entry;
}

/**
 * Bundle `packages/host/dist/cli-static.mjs` into a single self-contained CJS file
 * suitable for Node 24 SEA using the repo's installed `tsdown` bundler.
 */
async function bundleStaticCliCjs(entryPath, outDir) {
  const { build } = await import("tsdown");
  const version = JSON.parse(readFileSync(resolve(REPO_ROOT, "packages/forma/package.json"), "utf8")).version;
  await build({
    plugins: [{
      name: "distribution-version",
      transform(code, id) {
        if (id.endsWith("/packages/core/dist/package.mjs")) {
          return code.replace(/(?:const|var) version = "[^"]+"/, `var version = ${JSON.stringify(version)}`);
        }
      },
    }],
    entry: { "cli-static": entryPath },
    outDir,
    format: "cjs",
    platform: "node",
    target: "node24",
    dts: false,
    clean: false,
    unbundle: false,
    noExternal: [/.*/],
    fixedExtension: true,
    silent: true,
    logLevel: "error",
  });
  const bundlePath = resolve(outDir, "cli-static.cjs");
  if (!existsSync(bundlePath)) {
    throw new Error(`Expected tsdown CJS bundle at ${bundlePath}`);
  }
  return bundlePath;
}

function alignUp(value, alignment) {
  const rem = value % alignment;
  return rem === 0 ? value : value + (alignment - rem);
}

/**
 * Pure-Node Mach-O 64-bit NODE_SEA segment injector for macOS (arm64 & x86_64).
 * Inserts a read-only `NODE_SEA` segment containing `__NODE_SEA_BLOB` immediately
 * before `__LINKEDIT`, shifts `__LINKEDIT` and all linkedit-relative load command
 * offsets by the page-aligned blob size, and enables the Node SEA sentinel fuse.
 */
function injectMachOSeaBlob(binaryBytes, blobBytes) {
  const MH_MAGIC_64 = 0xfeedfacf;
  const CPU_TYPE_ARM64 = 0x0100000c;
  const LC_SEGMENT_64 = 0x19;
  const LC_SYMTAB = 0x2;
  const LC_DYSYMTAB = 0xb;
  const LC_CODE_SIGNATURE = 0x1d;
  const LC_SEGMENT_SPLIT_INFO = 0x1e;
  const LC_DYLD_INFO = 0x22;
  const LC_FUNCTION_STARTS = 0x26;
  const LC_DATA_IN_CODE = 0x29;
  const LC_DYLIB_CODE_SIGN_DRS = 0x2b;
  const LC_LINKER_OPTIMIZATION_HINT = 0x2e;
  const LC_DYLD_INFO_ONLY = 0x80000022;
  const LC_DYLD_EXPORTS_TRIE = 0x80000033;
  const LC_DYLD_CHAINED_FIXUPS = 0x80000034;

  const magic = binaryBytes.readUInt32LE(0);
  if (magic !== MH_MAGIC_64) {
    throw new Error(`Unsupported Mach-O magic: 0x${magic.toString(16)} (expected 64-bit Mach-O 0xfeedfacf)`);
  }

  const cpuType = binaryBytes.readUInt32LE(4);
  const pageSize = cpuType === CPU_TYPE_ARM64 ? 0x4000 : 0x1000;
  const ncmds = binaryBytes.readUInt32LE(16);
  const sizeofcmds = binaryBytes.readUInt32LE(20);

  const NEW_CMD_SIZE = 72 + 80; // segment_command_64 + 1 section_64
  const headerEnd = 32 + sizeofcmds;

  // Scan load commands to find __LINKEDIT and the earliest section file offset.
  let offset = 32;
  let linkeditCmdOffset = -1;
  let linkeditVmaddr = 0n;
  let linkeditFileoff = 0n;
  let firstSectionFileoff = Infinity;

  for (let i = 0; i < ncmds; i++) {
    const cmd = binaryBytes.readUInt32LE(offset);
    const cmdsize = binaryBytes.readUInt32LE(offset + 4);
    if (cmd === LC_SEGMENT_64) {
      const segname = binaryBytes.subarray(offset + 8, offset + 24).toString("utf8").replace(/\0.*$/, "");
      if (segname === "__LINKEDIT") {
        linkeditCmdOffset = offset;
        linkeditVmaddr = binaryBytes.readBigUInt64LE(offset + 24);
        linkeditFileoff = binaryBytes.readBigUInt64LE(offset + 40);
      }
      const nsects = binaryBytes.readUInt32LE(offset + 64);
      for (let s = 0; s < nsects; s++) {
        const sectOff = binaryBytes.readUInt32LE(offset + 72 + s * 80 + 48);
        if (sectOff > 0 && sectOff < firstSectionFileoff) {
          firstSectionFileoff = sectOff;
        }
      }
    }
    offset += cmdsize;
  }

  if (linkeditCmdOffset === -1) {
    throw new Error("Could not find __LINKEDIT segment in Mach-O binary");
  }
  if (headerEnd + NEW_CMD_SIZE > firstSectionFileoff) {
    throw new Error(
      `Insufficient Mach-O header padding: need ${NEW_CMD_SIZE} bytes, have ${firstSectionFileoff - headerEnd}`,
    );
  }

  const alignedBlobSize = alignUp(blobBytes.length, pageSize);
  const shift = BigInt(alignedBlobSize);
  const oldLinkeditFileoffNum = Number(linkeditFileoff);

  // Copy prefix [0 .. oldLinkeditFileoff] and mutate load commands in place.
  const prefix = Buffer.from(binaryBytes.subarray(0, oldLinkeditFileoffNum));

  // Shift load commands starting from linkeditCmdOffset forward by NEW_CMD_SIZE bytes.
  const tailCmdsLen = headerEnd - linkeditCmdOffset;
  prefix.copy(prefix, linkeditCmdOffset + NEW_CMD_SIZE, linkeditCmdOffset, headerEnd);

  // Write the new NODE_SEA LC_SEGMENT_64 + __NODE_SEA_BLOB section_64 at linkeditCmdOffset.
  prefix.fill(0, linkeditCmdOffset, linkeditCmdOffset + NEW_CMD_SIZE);
  prefix.writeUInt32LE(LC_SEGMENT_64, linkeditCmdOffset);
  prefix.writeUInt32LE(NEW_CMD_SIZE, linkeditCmdOffset + 4);
  prefix.write("NODE_SEA", linkeditCmdOffset + 8, "utf8");
  prefix.writeBigUInt64LE(linkeditVmaddr, linkeditCmdOffset + 24);
  prefix.writeBigUInt64LE(shift, linkeditCmdOffset + 32); // vmsize
  prefix.writeBigUInt64LE(linkeditFileoff, linkeditCmdOffset + 40);
  prefix.writeBigUInt64LE(shift, linkeditCmdOffset + 48); // filesize
  prefix.writeUInt32LE(1, linkeditCmdOffset + 56); // maxprot = VM_PROT_READ
  prefix.writeUInt32LE(1, linkeditCmdOffset + 60); // initprot = VM_PROT_READ
  prefix.writeUInt32LE(1, linkeditCmdOffset + 64); // nsects = 1
  prefix.writeUInt32LE(0, linkeditCmdOffset + 68); // flags

  const sectBase = linkeditCmdOffset + 72;
  prefix.write("__NODE_SEA_BLOB", sectBase, "utf8");
  prefix.write("NODE_SEA", sectBase + 16, "utf8");
  prefix.writeBigUInt64LE(linkeditVmaddr, sectBase + 32); // addr
  prefix.writeBigUInt64LE(BigInt(blobBytes.length), sectBase + 40); // exact blob size
  prefix.writeUInt32LE(oldLinkeditFileoffNum, sectBase + 48); // file offset
  prefix.writeUInt32LE(0, sectBase + 52); // align

  // Update mach_header_64 ncmds and sizeofcmds.
  prefix.writeUInt32LE(ncmds + 1, 16);
  prefix.writeUInt32LE(sizeofcmds + NEW_CMD_SIZE, 20);

  // Helper to shift a uint32 file offset field if it points into __LINKEDIT.
  const shiftU32 = (pos) => {
    const val = prefix.readUInt32LE(pos);
    if (val >= oldLinkeditFileoffNum) {
      prefix.writeUInt32LE(val + alignedBlobSize, pos);
    }
  };

  // Walk all load commands (now ncmds + 1) and update __LINKEDIT and linkedit-relative offsets.
  let pos = 32;
  for (let i = 0; i < ncmds + 1; i++) {
    const cmd = prefix.readUInt32LE(pos);
    const cmdsize = prefix.readUInt32LE(pos + 4);
    if (cmd === LC_SEGMENT_64) {
      const segname = prefix.subarray(pos + 8, pos + 24).toString("utf8").replace(/\0.*$/, "");
      if (segname === "__LINKEDIT") {
        prefix.writeBigUInt64LE(linkeditVmaddr + shift, pos + 24);
        prefix.writeBigUInt64LE(linkeditFileoff + shift, pos + 40);
      }
    } else if (
      cmd === LC_DYLD_CHAINED_FIXUPS ||
      cmd === LC_DYLD_EXPORTS_TRIE ||
      cmd === LC_FUNCTION_STARTS ||
      cmd === LC_DATA_IN_CODE ||
      cmd === LC_CODE_SIGNATURE ||
      cmd === LC_SEGMENT_SPLIT_INFO ||
      cmd === LC_DYLIB_CODE_SIGN_DRS ||
      cmd === LC_LINKER_OPTIMIZATION_HINT
    ) {
      shiftU32(pos + 8);
    } else if (cmd === LC_SYMTAB) {
      shiftU32(pos + 8); // symoff
      shiftU32(pos + 16); // stroff
    } else if (cmd === LC_DYSYMTAB) {
      shiftU32(pos + 32); // tocoff
      shiftU32(pos + 40); // modtaboff
      shiftU32(pos + 48); // extrefsymoff
      shiftU32(pos + 56); // indirectsymoff
      shiftU32(pos + 64); // extreloff
      shiftU32(pos + 72); // locreloff
    } else if (cmd === LC_DYLD_INFO || cmd === LC_DYLD_INFO_ONLY) {
      shiftU32(pos + 8); // rebase_off
      shiftU32(pos + 16); // bind_off
      shiftU32(pos + 24); // weak_bind_off
      shiftU32(pos + 32); // lazy_bind_off
      shiftU32(pos + 40); // export_off
    }
    pos += cmdsize;
  }

  // Flip the Node SEA sentinel fuse in the binary.
  const fuseIdx = prefix.indexOf(SEA_FUSE_OFF);
  if (fuseIdx === -1) {
    throw new Error("Could not locate NODE_SEA_FUSE sentinel in Node executable");
  }
  SEA_FUSE_ON.copy(prefix, fuseIdx);

  // Assemble: [prefix] + [padded blob] + [__LINKEDIT].
  const paddedBlob = Buffer.alloc(alignedBlobSize);
  blobBytes.copy(paddedBlob, 0);
  const linkeditTail = binaryBytes.subarray(oldLinkeditFileoffNum);

  return Buffer.concat([prefix, paddedBlob, linkeditTail]);
}

function injectLinuxElfSeaBlob(outPath, blobPath) {
  const postjectCheck = spawnSync("which", ["postject"], { encoding: "utf8" });
  if (postjectCheck.status === 0) {
    runOrThrow("postject", [
      outPath,
      "NODE_SEA_BLOB",
      blobPath,
      "--sentinel-fuse",
      "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2",
    ], { capture: true });
    return;
  }

  const objcopyCheck = spawnSync("which", ["objcopy"], { encoding: "utf8" });
  if (objcopyCheck.status === 0) {
    runOrThrow("objcopy", ["--add-section", `NODE_SEA_BLOB=${blobPath}`, outPath], { capture: true });
    const bytes = readFileSync(outPath);
    const fuseIdx = bytes.indexOf(SEA_FUSE_OFF);
    if (fuseIdx === -1) {
      throw new Error("Could not locate NODE_SEA_FUSE sentinel in Node executable");
    }
    SEA_FUSE_ON.copy(bytes, fuseIdx);
    writeFileSync(outPath, bytes);
    return;
  }

  throw new Error(
    "Linux SEA injection requires `postject` or `objcopy` on PATH.",
  );
}

async function buildNodeSea(outPath) {
  const t0 = performance.now();
  const entry = ensureStaticCliBuilt();
  const workDir = mkdtempSync(resolve(tmpdir(), "forma-sea-"));

  try {
    const bundlePath = await bundleStaticCliCjs(entry, workDir);
    const bundleBytes = statSync(bundlePath).size;

    const blobPath = resolve(workDir, "sea-prep.blob");
    const seaConfigPath = resolve(workDir, "sea-config.json");
    writeFileSync(
      seaConfigPath,
      JSON.stringify(
        {
          main: bundlePath,
          output: blobPath,
          disableExperimentalSEAWarning: true,
          useCodeCache: true,
        },
        null,
        2,
      ),
    );

    runOrThrow(process.execPath, ["--experimental-sea-config", seaConfigPath], { capture: true });

    mkdirSync(dirname(outPath), { recursive: true });
    copyFileSync(process.execPath, outPath);

    if (process.platform === "darwin") {
      runOrThrow("codesign", ["--remove-signature", outPath], { capture: true });
      const binaryBytes = readFileSync(outPath);
      const blobBytes = readFileSync(blobPath);
      const injected = injectMachOSeaBlob(binaryBytes, blobBytes);
      writeFileSync(outPath, injected);
      runOrThrow("codesign", ["--sign", "-", outPath], { capture: true });
    } else if (process.platform === "linux") {
      injectLinuxElfSeaBlob(outPath, blobPath);
    } else {
      throw new Error(
        `Unsupported platform for built-in Node SEA injection: ${process.platform}. Install postject or use macOS/Linux.`,
      );
    }

    chmodSync(outPath, 0o755);
    const sizeBytes = statSync(outPath).size;
    return {
      target: "node-sea",
      out: outPath,
      sizeBytes,
      bundleBytes,
      buildMs: Math.round(performance.now() - t0),
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

function findPerryBinary() {
  if (process.env.PERRY_BIN && existsSync(process.env.PERRY_BIN)) {
    return process.env.PERRY_BIN;
  }
  const which = spawnSync("which", ["perry"], { encoding: "utf8" });
  if (which.status === 0 && which.stdout.trim()) {
    return which.stdout.trim();
  }
  const localSpike = resolve(REPO_ROOT, ".context/perry-spike/perry-bin/perry");
  if (existsSync(localSpike)) {
    return localSpike;
  }
  return null;
}

async function buildPerry(outPath) {
  const t0 = performance.now();
  const perryBin = findPerryBinary();
  if (!perryBin) {
    throw new Error(
      "Perry compiler not found. Install via `brew install perryts/perry/perry` or set PERRY_BIN=/path/to/perry.",
    );
  }
  const entry = ensureStaticCliBuilt();
  mkdirSync(dirname(outPath), { recursive: true });
  runOrThrow(perryBin, ["compile", entry, "-o", outPath], {
    cwd: REPO_ROOT,
    env: { ...process.env, PERRY_NO_TELEMETRY: "1" },
  });
  chmodSync(outPath, 0o755);
  const sizeBytes = statSync(outPath).size;
  return {
    target: "perry",
    out: outPath,
    sizeBytes,
    buildMs: Math.round(performance.now() - t0),
  };
}

export async function buildBinary({ target = "auto", out = resolve(REPO_ROOT, ".context/bin/forma") } = {}) {
  const resolvedTarget = target === "auto" ? "node-sea" : target;
  if (resolvedTarget === "node-sea") {
    return buildNodeSea(out);
  }
  if (resolvedTarget === "perry") {
    return buildPerry(out);
  }
  throw new Error(`Unsupported target: ${resolvedTarget}`);
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      process.stdout.write(USAGE);
      process.exit(0);
    }
    const result = await buildBinary(opts);
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      const mb = (result.sizeBytes / (1024 * 1024)).toFixed(1);
      process.stdout.write(
        `Built standalone forma binary (${result.target}): ${result.out} (${mb} MB, ${result.buildMs} ms)\n`,
      );
    }
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
