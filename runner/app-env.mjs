// EAS builds get the env of their eas.json profile. The EXPO_USE_* switches decide how Expo sets up pods and Gradle, and some apps install only
// with them, so a run here takes over those and nothing else.
const NAME = /^EXPO_USE_[A-Z0-9_]+$/;
const VALUE = /^[\w.-]{1,40}$/;

/** { NAME: value } of the release profile (production, else store, else base) and the profiles it extends. */
export function buildSwitches(eas) {
  const build = eas?.build ?? {};
  const chain = [];
  for (let p = build.production ?? build.store ?? build.base; p && !chain.includes(p); p = build[p.extends]) chain.unshift(p);
  const env = Object.assign({}, ...chain.map((p) => p.env));
  return Object.fromEntries(Object.entries(env).filter(([k, v]) => NAME.test(k) && VALUE.test(v)));
}
