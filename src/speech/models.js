import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createWriteStream, lstatSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, open, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';

const release = 'https://github.com/k2-fsa/sherpa-onnx/releases/download';
const whisper = (id, size, sha256) => ({
  id, kind: 'stt', name: 'Whisper ' + id, size, sha256,
  url: release + '/asr-models/sherpa-onnx-whisper-' + id + '.tar.bz2',
  files: [id + '-encoder.int8.onnx', id + '-decoder.int8.onnx', id + '-tokens.txt'],
});
// A Piper voice of the sherpa-onnx releases. `model`: the onnx file in the archive (an int8 archive keeps the plain name).
// `fallback`: the voice that `auto` downloads for its language; the others download from the voice list in the settings.
const piper = (id, name, sex, size, sha256, model = id + '.onnx', fallback = false) => ({
  id, kind: 'tts', fallback, name, lang: id.slice(0, 2), region: id.slice(3, 5), sex, quality: id.split('-')[2], size, sha256, model,
  url: release + '/tts-models/vits-piper-' + id + '.tar.bz2',
  files: [model, 'tokens.txt', 'MODEL_CARD'],
});
// whisper.cpp quantized weights, pinned separately from Sherpa's ONNX exports.
const ggml = (name, size, sha256) => ({
  url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-' + name + '.bin', size, sha256,
});
const graphics = {
  tiny: ggml('tiny-q5_1', 32152673, '818710568da3ca15689e31a743197b520007872ff9576237bda97bd1b469c3d7'),
  base: ggml('base-q5_1', 59707625, '422f1ae452ade6f30a004d7e5c6a43195e4433bc370bf23fac9cc591f01a8898'),
  small: ggml('small-q5_1', 190085487, 'ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb'),
  medium: ggml('medium-q5_0', 539212467, '19fea4b380c3a618ec4723c3eef2eb785ffba0d0538cf43f8f235e7b3b34220f'),
  turbo: ggml('large-v3-turbo-q5_0', 574041195, '394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2'),
};

const catalog = [
  { id: 'vad', name: 'Silero', kind: 'vad', size: 643854, files: ['silero_vad.onnx'],
    url: release + '/asr-models/silero_vad.onnx', sha256: '9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6' },
  whisper('tiny', 116204861, 'c46116994e539aa165266d96b325252728429c12535eb9d8b6a2b10f129e66b1'),
  whisper('base', 207557382, '911b2083efd7c0dca2ac3b358b75222660dc09fb716d64fbfc417ba6c99ff3de'),
  whisper('small', 639387718, '486a46afbb7ba798507190ffe02fea2dd726049af212e774537efac6afb210a6'),
  whisper('medium', 1931372882, '614b1172557049069d846c29d9399640bce83a4dd6c580decebd9ce2a4f32c33'),
  whisper('turbo', 563790207, 'b11acbbcd660b44a8e0df33724feb5aaa709cf65668f2823d59f656312544f22'),
  { id: 'parakeet', name: 'NVIDIA Parakeet TDT 0.6B v3', kind: 'stt', size: 488251891,
    url: release + '/asr-models/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8.tar.bz2',
    sha256: 'a2bc508667e1016024d4a335627c1f3d866a0b9e70a2279fed299b18e756e3d1',
    files: ['encoder.int8.onnx', 'decoder.int8.onnx', 'joiner.int8.onnx', 'tokens.txt', 'README.md'] },
  // Voices: every Greek Piper voice of the release and seven English ones (US and GB, female and male).
  piper('el_GR-rapunzelina-low', 'Rapunzelina', 'female', 67105521, 'bb868070a9ba0d7220b3d7c9291a998c2f60accdb73525bd63b8751b86dd4839', undefined, true),
  piper('el_GR-rapunzelina-low-int8', 'Rapunzelina compact', 'female', 21090546, '1fbab58d6380dda2a392ef531de89e8d1202d2dca804db7ebcff5be2b30c823a', 'el_GR-rapunzelina-low.onnx'),
  piper('en_US-ljspeech-medium', 'LJ Speech', 'female', 67169893, '3dfb4b759d8be032a4903a9538d128b0fda2a06ab1de6cbc2d93a97e2dd83dba', undefined, true),
  piper('en_US-kristin-medium', 'Kristin', 'female', 67259230, 'c2206f572df2956c50b1ae3367eebce3853c663e890cba8048cd62b1e4dbe6c7'),
  piper('en_US-norman-medium', 'Norman', 'male', 67203672, '1f32065d480abe9abc7c7f91442125d0b34c1cc065d1e600466cac408eabf3b8'),
  piper('en_US-kusal-medium', 'Kusal', 'male', 67219292, 'e683c4a9a0c1ca28c81cbec77b51fe987cf70efa97edc3ace4c1783083012c33'),
  piper('en_GB-alan-medium', 'Alan', 'male', 67220121, 'a48d4017da0f77668b27bed63fe6e04dd64c6397e1fadad4f460efb0ef7c9012'),
  piper('en_GB-jenny_dioco-medium', 'Jenny', 'female', 67225842, 'a0888024569bafbefc05a4b48ddf8419d8dbbf3205f4af37cf7c6f1a87cc20c5'),
  piper('en_GB-cori-medium', 'Cori', 'female', 67257412, '49c9a5361bbdd95d7ca9687c4de11e5908481f65e7c7c368960df79949fdac2b'),
];

// Check installed files before handing paths to the native runtime, including after a restart.
const tokens = 'b34b360dbb493e781e479794586d661700670d65564001f23024971d1f2fa126';
// The two phoneme tables of the English Piper voices.
const piperTokens = 'ef3a7e4a8d1af0c9d4dc45aaae1a6242ebe24a7ed6f3d025a49eb29682784c6d';
const mimicTokens = '87c8ef66eae5473ed0cc0366b3964c736ca6c5f676c979522ea31234e47430b9';
const checksums = {
  vad: [catalog[0].sha256],
  parakeet: [
    '269c3819b33395c9a85b68afa6378d76cb52ccb2f38cb9e657285c23e0a1ebe8',
    '0222a86147299d4dee90edf95b6d13827edb42ad8b7c9cf0b2582f030937c0b5',
    'cbd02f3696e9944970111fb439d9c3fd365a80374565f13f2b9c7007d253fc98',
    'd58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d',
    '701a3375e3fe77308d280c673d34146162d2f1602b44f97d99086e3f537a1119',
  ],
  'tiny': [
    'd24fb083ae3b1041fc24e97971d60e280c9342201fbb67b0ab428a8b4a51a434',
    'd2fece8dd42771f1df975c6c0445770d0c292bf7547c2cae04a6c0cc57540925',
    tokens,
  ],
  'base': [
    '0b8fb1304b6109976038efff5ace81720e00386f3ff6b54ee8c75291ca0a1e11',
    '9759d217388a01b3a4c7c15533201067b48ae819c4daafc8624e64b9409dc02d',
    tokens,
  ],
  'small': [
    '4cbe7b22fa9026b843b60a68640c747de05bafb1a11b57edc0e66c232d9f33a9',
    'acad50b5c782696e91b55914cc5ab4f756f1532f76e22aa6fc615f39fb69a8ee',
    tokens,
  ],
  'medium': [
    '1c54582b4d829de0089f6cb63bbbdb3bf7555398bacaf855fbecf1a84dfd193e',
    '595d00a338a365a7bfa0ca7f296cabc639583bef770ab6130df90f49a6412747',
    tokens,
  ],
  'turbo': [
    'b02dcdf54f348741e93fe732b67d933c8dcb6735655f710640143081db38878b',
    '20accd02388482eb3a46bd615631adfdc85e1eb2c7db9ea3f02a40ffe6b81547',
    tokens,
  ],
  'el_GR-rapunzelina-low': [
    '7824cd5c9912e8aab9fce653f7af9d609c4e2e1d6e4c81d823699afa6d1b1537',
    '42d1a69ed2b91a51928a711aa228ed9f3dc021c6d359a3e9c4f37eb1d20f80bd',
    '741740e84ad0a46bed544ef96e9885d70ebcc3544bcb1bc49ca459ddb1c748ca',
  ],
  'en_US-ljspeech-medium': [
    '8ceba58a4b540d4e7e7e24ad079cf0d92762a4fd334e059f12940787c6c37b3d',
    'ef3a7e4a8d1af0c9d4dc45aaae1a6242ebe24a7ed6f3d025a49eb29682784c6d',
    'fbee1529c89d36b3fe76d7e9f3f832dce17f44900a52d76a9bda735654766b4d',
  ],
  // The other voices: the onnx file, tokens.txt and MODEL_CARD (hashed from the release archives on 2026-12-16).
  ...Object.fromEntries([
    ['el_GR-rapunzelina-low-int8', '80c2f9736ea0827aeb63c90257c38e2a280e98dec2777c5aa3b6f42ac1823062', '42d1a69ed2b91a51928a711aa228ed9f3dc021c6d359a3e9c4f37eb1d20f80bd', '741740e84ad0a46bed544ef96e9885d70ebcc3544bcb1bc49ca459ddb1c748ca'],
    ['en_US-kristin-medium', 'f9a5c375c70ddc33ccdb3969c76a4d7cc5255ac08119a312b0034a1d07041be6', piperTokens, '8c181b1d5f7d8152b914faab941fcbe6b8f0495e63e5189d6f27b8c68c8393fc'],
    ['en_US-norman-medium', 'fa06b6b8b280e176b17f8424e05ca12d0223eeac9a31c87230937fe7120fbe2a', piperTokens, '60eaf4d10009d1bd4a1aa555d337dae00f60421d72fee415b9139a021e7cb5d0'],
    ['en_US-kusal-medium', 'd7b0e39e4e73fecff92e53221a63008f28e44d98993a94e549470130eae2ccee', mimicTokens, 'a454839f8e027b64aa4be40edb33d7fb4dd17cb9cab6d406a872c130f35ba763'],
    ['en_GB-alan-medium', 'd907c48857000940104a9ad3248a94617df917d1a525c9495490fdbf87fd54b2', mimicTokens, 'abcbc3e961124398911436acd9eaaa0ab167cdf221d5a24146aa08732c52630f'],
    ['en_GB-jenny_dioco-medium', 'bd5207a2752d8766a8b771437776fd7575031a9f9876eaf13b8db778b150993a', mimicTokens, 'bc8aec32196ab14f46260ab6e002cf004b0793ddd7886011145fe00106e20d45'],
    ['en_GB-cori-medium', '8b0d3cdd77f2878e0aa2048103eabb4d01b334783f99629f042bcf703aeba487', piperTokens, '38d76dfde845837b184668f8bab1c6426ad740b1af0fcebc349037822739e536'],
  ].map(([id, ...sums]) => [id, sums])),
};

const stat = (path) => lstatSync(path, { throwIfNoEntry: false });
const unlink = (path) => rm(path, { force: true });
const removeDir = (path) => rm(path, { recursive: true, force: true });

async function digest(file) {
  const hash = createHash('sha256');
  // A model can be over a gigabyte. Reuse one buffer instead of filling the heap during startup.
  const input = await open(file, 'r');
  try {
    const buffer = Buffer.allocUnsafe(256 * 1024);
    for (;;) {
      const { bytesRead } = await input.read(buffer);
      if (!bytesRead) break;
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally { await input.close(); }
  return hash.digest('hex');
}

// Keep interrupted transfers. Never append a full response to a partial one. A connection that sends nothing for
// stallMs ends the attempt, so a stalled download does not show "downloading" for the whole 30 minutes.
export async function download(asset, file, progress, { stallMs = 60000 } = {}) {
  const { url, size, sha256 } = asset;
  const old = stat(file);
  if (old && (!old.isFile() || old.size > size)) await unlink(file);
  let received = stat(file)?.size || 0;
  if (received < size) {
    const stall = new AbortController();
    let timer;
    const idle = () => {
      clearTimeout(timer);
      timer = setTimeout(() => stall.abort(new Error('The speech model download stalled. Retry to resume.')), stallMs);
    };
    idle();
    try {
      await transfer(stall.signal, idle);
    } catch (err) {
      throw stall.signal.aborted ? stall.signal.reason : err;
    } finally { clearTimeout(timer); }
  }
  if (received !== size) throw new Error('The speech model download stopped. Retry to resume.');
  if (await digest(file) !== sha256) {
    await unlink(file);
    throw new Error('The speech model failed its SHA-256 check. Retry the download.');
  }
  progress(size);

  async function transfer(stalled, idle) {
    const headers = received ? { Range: 'bytes=' + received + '-' } : {};
    const res = await fetch(url, { headers, signal: AbortSignal.any([AbortSignal.timeout(30 * 60000), stalled]) });
    if (res.status === 200) received = 0;
    else if (res.status !== 206 || res.headers.get('content-range') !== `bytes ${received}-${size - 1}/${size}`) {
      await res.body?.cancel();
      if (res.status === 416 || res.status === 206) await unlink(file);
      throw new Error('Speech model download failed (HTTP ' + res.status + '). Retry the download.');
    }
    progress(received);
    let last = 0;
    await pipeline(res.body, async function* (chunks) {
      for await (const bytes of chunks) {
        idle();
        received += bytes.length;
        if (received > size) throw new Error('The speech model exceeds its expected size.');
        yield bytes;
        if (Date.now() - last >= 100) { progress(received); last = Date.now(); }
      }
    }, createWriteStream(file, { flags: received ? 'a' : 'w', mode: 0o600 })).catch(async (err) => {
      if (received > size) await unlink(file);
      throw err;
    });
  }
}

// Only unpack named files from a verified archive. Avoid extracting the float models.
async function install(asset, file, path) {
  const temp = await mkdtemp(path + '.install-');
  try {
    if (asset.kind === 'vad') await rename(file, join(temp, asset.files[0]));
    else {
      const root = asset.url.split('/').pop().replace('.tar.bz2', '');
      await promisify(execFile)('tar', ['-xjf', file, '--no-same-owner', '--strip-components=1',
        '-C', temp, ...asset.files.map((name) => root + '/' + name)], { windowsHide: true });
    }
    for (const name of asset.files) await chmod(join(temp, name), 0o600);
    await rename(temp, path);
    await unlink(file);
  } finally { await removeDir(temp); }
}

export async function createModels(dir, onProgress = () => {}, backends = []) {
  if (typeof dir !== 'string' || !dir.trim() || typeof onProgress !== 'function') throw new TypeError('Invalid speech model options.');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const pending = new Map(), verified = new Map(), checking = new Map();
  function find(id) {
    const asset = catalog.find((a) => a.id === id);
    if (!asset) throw new Error('Unknown speech model.');
    return asset;
  }
  const gpuPath = (id) => join(dir, 'ggml-' + id + '.bin');
  function installed(asset) {
    if (asset.gpu) {
      const file = stat(gpuPath(asset.id));
      return file?.isFile() && file.size === asset.size;
    }
    const path = join(dir, asset.id);
    return !!stat(path)?.isDirectory() && asset.files.every((name) => {
      const info = stat(join(path, name));
      return info?.isFile() && info.size > 0;
    });
  }
  async function valid(asset) {
    if (!installed(asset)) return false;
    const files = asset.gpu ? [gpuPath(asset.id)] : asset.files.map((name) => join(dir, asset.id, name));
    for (const [i, file] of files.entries()) {
      const info = stat(file);
      const key = [info.ino, info.size, info.ctimeMs].join(':');
      if (verified.get(file) === key) continue;
      if (await digest(file) !== (asset.gpu ? asset.sha256 : checksums[asset.id][i])) return false;
      verified.set(file, key);
    }
    return true;
  }
  function select(id, gpu) {
    const asset = find(id);
    return gpu && graphics[id] ? { ...asset, ...graphics[id], gpu: true } : asset;
  }
  // Startup and the first listen can overlap. Share the read without starting a download at boot.
  function verify(id, gpu = backends.length > 0) {
    const asset = select(id, gpu);
    const path = asset.gpu ? gpuPath(id) : join(dir, id);
    if (!checking.has(path)) checking.set(path, valid(asset).finally(() => checking.delete(path)));
    return checking.get(path);
  }
  async function ensure(id, gpu = backends.length > 0) {
    const asset = select(id, gpu), path = asset.gpu ? gpuPath(id) : join(dir, id);
    if (pending.has(path)) return pending.get(path);
    const file = path + '.part';
    const report = (received, status = 'downloading') => onProgress({ id, received, total: asset.size, status });
    const job = async () => {
      if (!await verify(id, gpu)) {
        if (stat(path)) await (asset.gpu ? unlink(path) : removeDir(path));
        await download(asset, file, report);
        report(asset.size, 'installing');
        if (asset.gpu) await rename(file, path);
        else await install(asset, file, path);
      }
      report(asset.size, 'ready');
      return path;
    };
    pending.set(path, job().finally(() => pending.delete(path)));
    return pending.get(path);
  }
  return {
    backends,
    installedCpu: (id) => installed(find(id)),
    list: () => catalog.map((item) => {
      const asset = select(item.id, backends.length > 0);
      const { id, kind, name, lang, region, sex, quality, model, fallback, size, url, sha256 } = asset;
      return { id, kind, name, lang, ...(kind === 'tts' && { region, sex, quality, model, fallback }), size, url, sha256,
        sizeMb: Math.ceil(size / 1e6), installed: installed(asset) };
    }),
    ensure, verify,
    async remove(id) {
      find(id);
      if (pending.has(join(dir, id)) || pending.has(gpuPath(id))) throw new Error('The speech model is downloading.');
      await removeDir(join(dir, id));
      await unlink(join(dir, id + '.part'));
      if (graphics[id]) {
        await unlink(gpuPath(id));
        await unlink(gpuPath(id) + '.part');
      }
    },
  };
}
