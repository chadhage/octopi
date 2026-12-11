import {
  createCipheriv, createDecipheriv, createHash, randomBytes, scrypt, timingSafeEqual,
} from "node:crypto";
function derive(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 64, { N: 32_768, r: 8, p: 1, maxmem: 64 * 1_024 * 1_024 }, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

export function parseEncryptionKey(value: string): Buffer {
  const key = Buffer.from(value, "base64");
  if (key.length !== 32 || key.toString("base64") !== value) {
    throw new Error("OCTOPI_ENCRYPTION_KEY must be a base64-encoded 32-byte key. Run npm run setup.");
  }
  return key;
}

export class Vault {
  readonly key: Buffer;
  constructor(key: Buffer) {
    if (key.length !== 32) throw new Error("Vault requires a 32-byte key.");
    this.key = key;
  }
  seal(value: string, context: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(Buffer.from(context));
    const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    return [iv, cipher.getAuthTag(), encrypted].map((part) => part.toString("base64")).join(".");
  }
  open(value: string, context: string): string {
    const parts = value.split(".");
    if (parts.length !== 3) throw new Error("Stored credential is malformed.");
    const [iv, tag, encrypted] = parts.map((part) => Buffer.from(part, "base64"));
    if (!iv || !tag || !encrypted) throw new Error("Stored credential is malformed.");
    const cipher = createDecipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(Buffer.from(context));
    cipher.setAuthTag(tag);
    return Buffer.concat([cipher.update(encrypted), cipher.final()]).toString("utf8");
  }
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await derive(password, salt);
  return `${salt.toString("base64")}.${hash.toString("base64")}`;
}

export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  const [salt, expected] = encoded.split(".");
  if (!salt || !expected) throw new Error("Stored password hash is malformed.");
  const actual = await derive(password, Buffer.from(salt, "base64"));
  const comparison = Buffer.from(expected, "base64");
  return actual.length === comparison.length && timingSafeEqual(actual, comparison);
}

export function sessionHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}
