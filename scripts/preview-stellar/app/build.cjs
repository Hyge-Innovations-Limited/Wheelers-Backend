// Bundles the driver app's three escrow screens (their real code and styles) for a browser, with stand-ins only for
// navigation, sign-in and the phone's secure store. The whole app cannot be bundled for a browser (its map is phone-only).
const path = require('path');
const fs = require('fs');
const esbuild = require('esbuild');

const APP = path.resolve(process.env.WHEELERS_APP_DIR || path.join(__dirname, '../../../../Wheelersapp'));
const OUT = path.join(__dirname, 'dist');
const stub = (name) => path.join(__dirname, 'stubs', name);
const swaps = { 'expo-router': stub('expo-router.tsx'), '@/lib/auth': stub('auth.tsx'), '@/lib/access-token': stub('access-token.ts'), 'expo-secure-store': stub('secure-store.ts') };

async function buildPreview(apiBase) {
  if (!fs.existsSync(path.join(APP, 'app/driver/stellar-trip.tsx'))) throw new Error(`The driver app was not found at ${APP} (set WHEELERS_APP_DIR).`);
  fs.mkdirSync(path.join(OUT, 'fonts'), { recursive: true });
  await esbuild.build({
    entryPoints: [path.join(__dirname, 'entry.tsx')], bundle: true, outfile: path.join(OUT, 'bundle.js'), platform: 'browser', format: 'iife', logLevel: 'error', logLimit: 30,
    tsconfig: path.join(APP, 'tsconfig.json'), jsx: 'automatic', nodePaths: [path.join(APP, 'node_modules')],
    resolveExtensions: ['.web.tsx', '.web.ts', '.web.js', '.tsx', '.ts', '.jsx', '.js', '.json'], mainFields: ['browser', 'module', 'main'], conditions: ['browser', 'import', 'require'],
    // One copy of React, the app's: the stand-ins beside this file would otherwise pick up this repo's own.
    alias: { 'react-native': path.join(APP, 'node_modules/react-native-web'), react: path.join(APP, 'node_modules/react'), 'react-dom': path.join(APP, 'node_modules/react-dom') },
    define: { 'process.env.EXPO_PUBLIC_API_BASE_URL': JSON.stringify(apiBase), 'process.env.NODE_ENV': '"development"', __DEV__: 'true', global: 'window' },
    loader: { '.ttf': 'dataurl', '.png': 'dataurl', '.js': 'jsx' },
    plugins: [{ name: 'preview-swaps', setup(build) { build.onResolve({ filter: /^(expo-router|@\/lib\/auth|@\/lib\/access-token|expo-secure-store)$/ }, (args) => ({ path: swaps[args.path] })); } }],
  });
  // The app's own fonts, beside the page.
  const copy = (from) => { if (fs.existsSync(from)) fs.copyFileSync(from, path.join(OUT, 'fonts', path.basename(from))); };
  for (const f of fs.readdirSync(path.join(APP, 'assets/fonts'))) copy(path.join(APP, 'assets/fonts', f));
  copy(path.join(APP, 'node_modules/@expo/vector-icons/build/vendor/react-native-vector-icons/Fonts/MaterialIcons.ttf'));
  for (const [pkg, names] of [['hanken-grotesk', ['400Regular', '500Medium', '600SemiBold', '700Bold', '800ExtraBold'].map((n) => `HankenGrotesk_${n}`)], ['bricolage-grotesque', ['700Bold', '800ExtraBold'].map((n) => `BricolageGrotesque_${n}`)]]) {
    const dir = path.join(APP, 'node_modules/@expo-google-fonts', pkg);
    const find = (d) => fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap((x) => (x.isDirectory() ? find(path.join(d, x.name)) : [path.join(d, x.name)])) : [];
    for (const file of find(dir)) if (names.some((n) => path.basename(file) === `${n}.ttf`)) copy(file);
  }
  fs.copyFileSync(path.join(__dirname, 'index.html'), path.join(OUT, 'index.html'));
  return OUT;
}
module.exports = { buildPreview };
