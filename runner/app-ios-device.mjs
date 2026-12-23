import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function checkIosDevice(family) {
  if (family !== 'iphone' && family !== 'iphone-max' && family !== 'ipad') throw new Error('--ios-device must be iphone, iphone-max or ipad');
  return family;
}

// Foldables can move the tab bar and intercept edge swipes intended for phone layouts.
const FOLDABLE = /\b(?:Duo|Fold|Flip|Dual)\b/i;

export function selectSimulator(devices, family = 'iphone') {
  checkIosDevice(family);
  const runtimes = Object.keys(devices).filter((key) => key.includes('.iOS-'))
    .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
  for (const runtime of runtimes) {
    const available = devices[runtime].filter((device) => device.isAvailable !== false);
    // The largest iPhone: the size App Store pictures are asked in.
    const match = family === 'iphone-max' ? available.find((device) => /^iPhone \d+ Pro Max$/.test(device.name))
      : family === 'ipad' ? available.find((device) => /^iPad(?: |$)/.test(device.name))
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
