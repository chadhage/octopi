import { randomBytes } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { loadEnvFile } from "node:process";
import { z } from "zod";
import { newPasswordSchema } from "../shared/contracts.ts";
import { hashPassword } from "./crypto.ts";
import { loadConfig } from "./config.ts";

async function passwordPrompt(label: string): Promise<string> {
  if (!process.stdin.isTTY) throw new Error("Use an interactive terminal or set OCTOPI_SETUP_PASSWORD for automation.");
  process.stdout.write(label);
  const muted = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  const reader = createInterface({ input: process.stdin, output: muted, terminal: true });
  return new Promise((resolve, reject) => {
    reader.once("SIGINT", () => {
      reader.close();
      process.stdout.write("\n");
      reject(new Error("Setup cancelled."));
    });
    reader.question("", (value) => {
      reader.close();
      process.stdout.write("\n");
      resolve(value);
    });
  });
}

export async function collectSetupPassword(
  suppliedPassword: string | undefined,
  prompt = passwordPrompt,
  report: (message: string) => void = (message) => { process.stderr.write(`${message}\n`); },
): Promise<string> {
  if (suppliedPassword !== undefined) return newPasswordSchema.parse(suppliedPassword);
  while (true) {
    const result = newPasswordSchema.safeParse(await prompt("New account password (12+ characters, hidden): "));
    if (!result.success) {
      report(`${result.error.issues.map((issue) => issue.message).join(" ")} Please try again.`);
      continue;
    }
    if (result.data !== await prompt("Confirm password: ")) {
      report("Passwords do not match. Please try again.");
      continue;
    }
    return result.data;
  }
}

if (import.meta.main) {
  try {
    const flag = process.argv.indexOf("--username");
    const username = z.string().regex(/^[a-zA-Z0-9._@-]{1,80}$/)
      .parse(flag >= 0 ? process.argv[flag + 1] : "admin");
    const password = await collectSetupPassword(process.env.OCTOPI_SETUP_PASSWORD);
    if (!existsSync(".env") && !process.env.OCTOPI_ENCRYPTION_KEY) {
      writeFileSync(".env", [
        "OCTOPI_HOST=127.0.0.1",
        "OCTOPI_PORT=3000",
        "OCTOPI_PUBLIC_ORIGIN=http://localhost:3000",
        `OCTOPI_ENCRYPTION_KEY=${randomBytes(32).toString("base64")}`,
        "OCTOPI_ALLOWED_ORIGINS=https://api.openai.com,https://api.anthropic.com,https://api.x.ai",
        "",
      ].join("\n"), { flag: "wx", mode: 0o600 });
    }
    if (existsSync(".env")) loadEnvFile(".env");
    const config = loadConfig();
    const { Store } = await import("./store.ts");
    const store = new Store(config.database, config.encryptionKey, config);
    try {
      store.createUser(username, await hashPassword(password));
      process.stdout.write(`Account "${username}" created. Run npm run build, then npm start.\n`);
    } finally { store.close(); }
  } catch (error) {
    const message = error instanceof z.ZodError
      ? error.issues.map((issue) => issue.message).join("\n")
      : error instanceof Error ? error.message : "Setup failed.";
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  }
}
