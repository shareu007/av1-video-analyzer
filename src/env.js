export function readEnv(primaryName, legacyName = null, env = process.env) {
  const primary = env?.[primaryName];
  if (typeof primary === "string" && primary.length > 0) {
    return primary;
  }
  if (legacyName) {
    const legacy = env?.[legacyName];
    if (typeof legacy === "string" && legacy.length > 0) {
      return legacy;
    }
  }
  return undefined;
}
