import { createCipheriv, createDecipheriv, randomBytes, createHash } from "node:crypto";

const ALGORITHM = "aes-256-gcm";
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;

/**
 * Envelope encryption for stored secrets. No route returns a value.
 * AES-256-GCM is authenticated, so a tampered ciphertext fails to decrypt.
 */
export class SecretBox {
  private key: Buffer;

  constructor(secret: string) {
    if (secret.length < 32) {
      throw new Error("BENTO_SECRET_KEY must be at least 32 characters. Generate one with: openssl rand -hex 32");
    }
    // Hashing accepts a passphrase of any length and gives AES exactly 32
    // bytes.
    this.key = createHash("sha256").update(secret).digest();
  }

  /** Returns iv:tag:ciphertext, base64 each. */
  encrypt(plaintext: string): string {
    const iv = randomBytes(IV_LENGTH);
    const cipher = createCipheriv(ALGORITHM, this.key, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return [iv.toString("base64"), tag.toString("base64"), ciphertext.toString("base64")].join(":");
  }

  decrypt(stored: string): string {
    const [ivPart, tagPart, dataPart] = stored.split(":");
    if (!ivPart || !tagPart || !dataPart) throw new Error("secret is not in the expected format");
    const tag = Buffer.from(tagPart, "base64");
    if (tag.length !== AUTH_TAG_LENGTH) throw new Error("secret has a malformed authentication tag");

    const decipher = createDecipheriv(ALGORITHM, this.key, Buffer.from(ivPart, "base64"));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(Buffer.from(dataPart, "base64")), decipher.final()]).toString("utf8");
  }
}

/** A non-reversible hint. Short values show nothing at all. */
export function maskSecret(plaintext: string): string {
  if (plaintext.length <= 8) return "•".repeat(8);
  return `${"•".repeat(8)}${plaintext.slice(-4)}`;
}
