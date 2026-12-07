// Builds the web app, stages it with the Electron shell and packs release/Slidefreeze-win32-x64/.
import { execSync } from 'node:child_process';
import { cpSync, mkdirSync, rmSync } from 'node:fs';

const run = (cmd) => execSync(cmd, { stdio: 'inherit' });

run('npm run build');
rmSync('release/stage', { recursive: true, force: true });
mkdirSync('release/stage', { recursive: true });
// main process, its Electron-free helpers (asset server, path checks) and the preload bridge
for (const f of ['main.cjs', 'assetserver.cjs', 'preload.cjs']) cpSync(`desktop/${f}`, `release/stage/${f}`);
cpSync('desktop/package.json', 'release/stage/package.json');
cpSync('dist', 'release/stage/dist', { recursive: true });
run('npx --yes @electron/packager release/stage Slidefreeze --electron-version=45.0.0 --platform=win32 --arch=x64 --out=release --overwrite');
