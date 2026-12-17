// Repack only the unsigned static AppImage produced by electron-builder, before signing or publishing.
// npm run repack:appimage -- [block size] [file]. On a test machine, blocks above 128K exceed the 10% startup budget.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function checkPrefix(file, runtime) {
  const fd = fs.openSync(file, 'r');
  try {
    const bytes = Buffer.alloc(runtime.length + 4);
    fs.readSync(fd, bytes);
    if (!bytes.subarray(0, runtime.length).equals(runtime) || bytes.toString('latin1', runtime.length) !== 'hsqs') {
      throw new Error('Unexpected AppImage runtime or SquashFS offset. Rebuild with the pinned static toolset.');
    }
  } finally { fs.closeSync(fd); }
}

export async function repack(file, runtime, block = '128K') {
  if (!['128K', '256K', '512K', '1M'].includes(block)) throw new Error('Unsupported SquashFS block size.');
  if (!fs.lstatSync(file).isFile()) throw new Error('Expected a regular AppImage file.');
  checkPrefix(file, runtime);
  const { buildBlockMap } = await import('app-builder-lib/out/targets/blockmap/blockmap.js');
  const before = fs.statSync(file), offset = String(runtime.length);
  const tmp = fs.mkdtempSync(path.join(path.dirname(file), '.repack-'));
  const root = path.join(tmp, 'root'), out = path.join(tmp, 'pilot.AppImage');
  try {
    execFileSync('unsquashfs', ['-quiet', '-no-progress', '-strict-errors', '-offset', offset, '-dest', root, file]);
    execFileSync('mksquashfs', [root, out, '-offset', offset, '-comp', 'zstd', '-Xcompression-level', '22', '-b', block,
      '-all-root', '-noappend', '-no-xattrs', '-quiet', '-no-progress']);
    // mksquashfs reserves the prefix. Never search for magic bytes inside the executable or execute the input.
    fs.writeFileSync(out, runtime, { flag: 'r+' });
    checkPrefix(out, runtime);
    execFileSync('unsquashfs', ['-s', '-offset', offset, out]);
    // The old embedded block map describes different compressed bytes.
    const { size } = await buildBlockMap(out, 'deflate');
    fs.chmodSync(out, before.mode & 0o777);
    fs.renameSync(out, file);
    console.log(`${file}: ${before.size} -> ${size} bytes, runtime ${offset} bytes, zstd 22, ${block} blocks`);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const { Arch } = await import('electron-builder');
  const { getAppImageTools } = await import('app-builder-lib/out/toolsets/linux.js');
  const arch = process.arch === 'arm' ? 'armv7l' : process.arch;
  const name = arch === 'x64' ? 'x86_64' : arch;
  const [block, file = `dist/pilot-${process.env.npm_package_version}-linux-${name}.AppImage`] = process.argv.slice(2);
  // Match electron-builder.yml. Comparing the complete prefix also rejects older FUSE2 runtimes and signatures.
  const tools = await getAppImageTools('1.0.3', Arch[arch]);
  await repack(path.resolve(file), fs.readFileSync(tools.runtime), block);
}
