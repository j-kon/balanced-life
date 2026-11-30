#!/usr/bin/env node
/**
 * Authenticated Backup Encryption Helper (AES-256-GCM + scrypt KDF).
 *
 * Wire format:
 *   [6 bytes magic "BLPG1\0"][32 bytes salt][12 bytes IV][16 bytes GCM auth tag][ciphertext]
 *
 * The 50-byte header is bound as Additional Authenticated Data (AAD), so any
 * tampering with the header, IV, salt, auth tag, or ciphertext causes decryption
 * to fail immediately without writing plaintext.
 */

import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  scryptSync,
} from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const MAGIC = Buffer.from("BLPG1\0", "ascii");
const SALT_LEN = 32;
const IV_LEN = 12;
const TAG_LEN = 16;
const HEADER_LEN = MAGIC.length + SALT_LEN + IV_LEN;
const SCRYPT_OPTS = { N: 65536, r: 8, p: 1, maxmem: 128 * 1024 * 1024 };

const [mode, inputPath, outputPath] = process.argv.slice(2);
const passphrase = process.env.BACKUP_ENCRYPTION_PASSPHRASE || "";

if (!mode || !inputPath || !outputPath) {
  console.error("Usage: backup-crypto.mjs <encrypt|decrypt> <in> <out>");
  process.exit(1);
}

if (passphrase.length < 24) {
  console.error(
    "ERROR: BACKUP_ENCRYPTION_PASSPHRASE must be at least 24 characters.",
  );
  process.exit(1);
}

if (mode === "encrypt") {
  const plaintext = readFileSync(inputPath);
  const salt = randomBytes(SALT_LEN);
  const iv = randomBytes(IV_LEN);
  const key = scryptSync(passphrase, salt, 32, SCRYPT_OPTS);
  const header = Buffer.concat([MAGIC, salt, iv]);

  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(header);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();

  const out = Buffer.concat([header, authTag, ciphertext]);
  writeFileSync(outputPath, out, { mode: 0o600 });
} else if (mode === "decrypt") {
  const raw = readFileSync(inputPath);
  if (raw.length < HEADER_LEN + TAG_LEN) {
    console.error("ERROR: Encrypted backup artifact is truncated or invalid.");
    process.exit(1);
  }
  const header = raw.subarray(0, HEADER_LEN);
  if (!header.subarray(0, MAGIC.length).equals(MAGIC)) {
    console.error("ERROR: Unrecognized encrypted backup header magic.");
    process.exit(1);
  }
  const salt = header.subarray(MAGIC.length, MAGIC.length + SALT_LEN);
  const iv = header.subarray(MAGIC.length + SALT_LEN, HEADER_LEN);
  const authTag = raw.subarray(HEADER_LEN, HEADER_LEN + TAG_LEN);
  const ciphertext = raw.subarray(HEADER_LEN + TAG_LEN);

  const key = scryptSync(passphrase, salt, 32, SCRYPT_OPTS);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(header);
  decipher.setAuthTag(authTag);

  const plaintext = Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]);
  writeFileSync(outputPath, plaintext, { mode: 0o600 });
} else {
  console.error(`ERROR: Unknown mode '${mode}'. Use encrypt or decrypt.`);
  process.exit(1);
}
