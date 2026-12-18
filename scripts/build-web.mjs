import { build } from "vite";
import { fileURLToPath } from "node:url";

const configFile = fileURLToPath(new URL("../vite.platform.config.ts", import.meta.url));
delete process.env.OCTOPI_FEATURE;
await build({ configFile });
for (const feature of ["agents", "conversations"]) {
  process.env.OCTOPI_FEATURE = feature;
  await build({ configFile });
}
delete process.env.OCTOPI_FEATURE;
