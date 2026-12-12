import { open, mkdir, unlink } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { loadConfig } from "./config.ts";

export async function backupDatabase(source: string, destination: string) {
  const input = resolve(source);
  const output = resolve(destination);
  if ((process.platform === "win32" ? input.toLowerCase() : input) ===
      (process.platform === "win32" ? output.toLowerCase() : output)) {
    throw new Error("The backup destination must differ from the live database.");
  }
  await mkdir(dirname(output), { recursive: true, mode: 0o700 });
  const reservation = await open(output, "wx", 0o600);
  await reservation.close();
  let database: DatabaseSync | undefined;
  try {
    database = new DatabaseSync(input, { readOnly: true });
    const pages = await backup(database, output);
    return { destination: output, pages };
  } catch (error) {
    await unlink(output);
    throw error;
  } finally { database?.close(); }
}

if (import.meta.main) {
  try {
    const config = loadConfig();
    const flag = process.argv.indexOf("--output");
    if (flag >= 0 && !process.argv[flag + 1]) throw new Error("--output requires a destination filename.");
    const output = flag >= 0 ? process.argv[flag + 1] :
      resolve(dirname(config.database), "backups", `octopi-${new Date().toISOString().replace(/[:.]/g, "-")}.sqlite`);
    if (!output) throw new Error("A backup filename is required.");
    const result = await backupDatabase(config.database, output);
    process.stdout.write(`Consistent SQLite backup created: ${result.destination} (${result.pages} pages).\n`);
    process.stdout.write("Keep this private. Back up the original encryption key and Copilot state separately; neither is included.\n");
  } catch (error) {
    process.stderr.write(`Backup failed: ${error instanceof Error ? error.message : "Unknown backup error."}\n`);
    process.exitCode = 1;
  }
}
