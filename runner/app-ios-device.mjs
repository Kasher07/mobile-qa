import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function checkIosDevice(family) {
  if (family !== 'iphone' && family !== 'ipad') throw new Error('--ios-device must be iphone or ipad');
  return family;
}

// A foldable or dual-screen simulator ("iPhone Duo" on the iOS 27.2 runtime of Codemagic's Xcode, 2026-12-11) is not the phone the flows
// are written for: its 1398x2034 screen lays the app out with the tab bar at the side, an edge swipe opens Control Center over the app,
// and the screen recording of flow 01 could not start. It is chosen only when no other iPhone exists in any runtime.
const FOLDABLE = /\b(?:Duo|Fold|Flip|Dual)\b/i;

export function selectSimulator(devices, family = 'iphone') {
  checkIosDevice(family);
  const runtimes = Object.keys(devices).filter((key) => key.includes('.iOS-'))
    .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
  for (const runtime of runtimes) {
    const available = devices[runtime].filter((device) => device.isAvailable !== false);
    const match = family === 'ipad'
      ? available.find((device) => /^iPad(?: |$)/.test(device.name))
      : available.find((device) => /^iPhone \d+( Pro)?$/.test(device.name))
        || available.find((device) => device.name.startsWith('iPhone') && !FOLDABLE.test(device.name));
    if (match) return match.udid;
  }
  if (family === 'iphone') {
    for (const runtime of runtimes) {
      const match = devices[runtime].find((device) => device.isAvailable !== false && device.name.startsWith('iPhone'));
      if (match) return match.udid;
    }
  }
  throw new Error('no available ' + family + ' simulator');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(selectSimulator(JSON.parse(readFileSync(0, 'utf8')).devices, process.env.IOS_DEVICE || 'iphone'));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
