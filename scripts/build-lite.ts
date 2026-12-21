import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { buildCescacsEvalWasmBytes } from '../src/lite/wasmKernelBuilder';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const SRC_LITE = path.join(ROOT, 'src', 'lite');
const DIST_LITE = path.join(ROOT, 'dist-lite');
const PUBLIC_LITE = path.join(ROOT, 'public', 'lite');

function ensureCleanDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

async function buildLite(): Promise<void> {
  const startedAt = Date.now();
  ensureCleanDir(DIST_LITE);

  // 1. Bundle main client script (IIFE so it works over both HTTP and file://)
  await esbuild.build({
    entryPoints: [path.join(SRC_LITE, 'main.ts')],
    bundle: true,
    minify: true,
    format: 'iife',
    target: ['es2020'],
    platform: 'browser',
    outfile: path.join(DIST_LITE, 'cescacs-lite.js'),
    define: {
      'process.env.NODE_ENV': '"production"',
    },
  });

  // 2. Bundle AI / cuda-wasm Web Worker
  await esbuild.build({
    entryPoints: [path.join(SRC_LITE, 'aiWorker.ts')],
    bundle: true,
    minify: true,
    format: 'iife',
    target: ['es2020'],
    platform: 'browser',
    outfile: path.join(DIST_LITE, 'cescacs-worker.js'),
    define: {
      'process.env.NODE_ENV': '"production"',
    },
  });

  // 3. Minify CSS
  const rawCss = fs.readFileSync(path.join(SRC_LITE, 'lite.css'), 'utf8');
  const cssResult = await esbuild.transform(rawCss, {
    loader: 'css',
    minify: true,
  });
  fs.writeFileSync(path.join(DIST_LITE, 'cescacs-lite.css'), cssResult.code, 'utf8');

  // 4. Copy static HTML shell
  const rawHtml = fs.readFileSync(path.join(SRC_LITE, 'index.html'), 'utf8');
  fs.writeFileSync(path.join(DIST_LITE, 'index.html'), rawHtml, 'utf8');

  // 5. Emit & validate compiled WebAssembly 1.0 SoA evaluator binary
  const wasmBytes = buildCescacsEvalWasmBytes();
  const isValidWasm = WebAssembly.validate(wasmBytes);
  if (!isValidWasm) {
    throw new Error('Generated cescacs-eval.wasm failed WebAssembly.validate()');
  }
  fs.writeFileSync(path.join(DIST_LITE, 'cescacs-eval.wasm'), wasmBytes);

  // 6. Mirror dist-lite into public/lite so it is also servable at /lite/index.html
  ensureCleanDir(PUBLIC_LITE);
  const files = fs.readdirSync(DIST_LITE);
  let totalBytes = 0;
  for (const file of files) {
    const srcPath = path.join(DIST_LITE, file);
    const dstPath = path.join(PUBLIC_LITE, file);
    fs.copyFileSync(srcPath, dstPath);
    const stat = fs.statSync(srcPath);
    totalBytes += stat.size;
    console.log(`  dist-lite/${file.padEnd(20)} ${formatBytes(stat.size)}`);
  }

  const elapsed = Date.now() - startedAt;
  console.log(`\nBuilt C'escacs Lite (${files.length} files, ${formatBytes(totalBytes)} total) in ${elapsed} ms.`);
  console.log(`Mirrored static folder to public/lite/ (/lite/index.html).`);
}

buildLite().catch((err) => {
  console.error('build:lite failed:', err);
  process.exit(1);
});
