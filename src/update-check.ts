/** Detached background update check (spawned by update.ts afterCommand): one registry GET, then exit. */
import { refreshCache } from "./update.js";

await refreshCache(3000).catch(() => {});
process.exit(0);
