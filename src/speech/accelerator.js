import { existsSync, readdirSync, readlinkSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { helper } from './process.js';

const require = createRequire(import.meta.url);

// Render nodes that are no GPU: virtual machine and test devices. Vulkan on them is a software device (llvmpipe or
// lavapipe), and a model load waits about 60 s there for a speed the CPU beats.
const SOFT_VENDORS = new Set(['0x1af4', '0x1b36', '0x15ad', '0x1234', '0x80ee', '0x1013']); // virtio, QXL, VMware, QEMU, VirtualBox, Cirrus
const SOFT_DRIVERS = new Set(['vgem', 'vkms', 'simpledrm', 'virtio_gpu', 'vmwgfx', 'qxl', 'bochs-drm', 'bochs', 'cirrus', 'vboxvideo']);

// True when a DRM render node of a hardware GPU exists. read(file) gives a sysfs text; link(file) a link target.
export function hardwareGpu({ list = () => readdirSync('/dev/dri'), read = (f) => readFileSync(f, 'utf8'), link = readlinkSync } = {}) {
  let nodes;
  try { nodes = list().filter((n) => /^renderD\d+$/.test(n)); } catch { return false; }
  return nodes.some((n) => {
    const dev = `/sys/class/drm/${n}/device`;
    let vendor = null, driver = null;
    try { vendor = read(`${dev}/vendor`).trim().toLowerCase(); } catch { /* a platform device has no PCI vendor */ }
    try { driver = path.basename(link(`${dev}/driver`)); } catch { /* no driver bound */ }
    return !!driver && !SOFT_VENDORS.has(vendor) && !SOFT_DRIVERS.has(driver);
  });
}

// Resolve only bundled binaries. Never download or execute code from the model directory.
// gpu(): a hardware GPU for Vulkan on Linux (hardwareGpu); without one the CPU decodes.
export function accelerators(os = process.platform, arch = process.arch, exists = existsSync, resolve = require.resolve, gpu = hardwareGpu) {
  const linux = os === 'linux';
  if (!linux && os !== 'win32') return [];
  const nvidia = !linux || exists('/dev/nvidiactl');
  const backends = [];
  if (nvidia) backends.push('cuda');
  if (nvidia || (exists('/dev/dri') && gpu())) backends.push('vulkan');
  return backends.filter((backend) => {
    try { resolve(`@fugood/node-whisper-${os}-${arch}-${backend}`); return true; }
    catch { return false; }
  });
}

export async function accelerate(filePath, backends, threads) {
  for (const backend of backends) {
    const child = helper(new URL('./whisper.js', import.meta.url));
    try {
      const device = await child.call({ backend, filePath, threads });
      if (device) return {
        device, accelerated: true, close: child.close,
        decode: (pcm, lang) => child.call({ pcm, lang }),
      };
    } catch { /* Missing driver, incompatible binary or insufficient graphics memory. */ }
    child.close();
  }
  return null;
}
