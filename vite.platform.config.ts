import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";

const feature = process.env.OCTOPI_FEATURE;
if (feature && !["agents", "conversations"].includes(feature)) throw new Error("Unknown feature build.");
const root = fileURLToPath(new URL(feature ? "./" : "./src/shell", import.meta.url));

export default defineConfig({
  root,
  envDir: fileURLToPath(new URL("./", import.meta.url)),
  build: feature ? {
    outDir: fileURLToPath(new URL("./dist/client/features", import.meta.url)),
    emptyOutDir: false,
    lib: {
      entry: fileURLToPath(new URL(`./src/features/${feature}/index.ts`, import.meta.url)),
      formats: ["es"],
      fileName: () => `${feature}.js`,
    },
  } : {
    outDir: fileURLToPath(new URL("./dist/client", import.meta.url)),
    emptyOutDir: true,
  },
  server: { host: "127.0.0.1", port: 5173, strictPort: true },
});
