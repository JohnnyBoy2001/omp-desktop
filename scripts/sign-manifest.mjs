#!/usr/bin/env node
/**
 * Ed25519 manifest signing helper (Node 24 built-in `node:crypto`, zero npm deps).
 *
 * Commands:
 *   node scripts/sign-manifest.mjs keygen
 *     Prints a fresh keypair:
 *       - OMP_DESKTOP_RELEASE_PUBKEY (64-hex raw Ed25519 public key, safe to commit or store in GitHub Variables)
 *       - OMP_RELEASE_SIGNING_KEY    (base64 PKCS#8 DER private key, store in GitHub Actions Secrets)
 *
 *   OMP_RELEASE_SIGNING_KEY=<b64> node scripts/sign-manifest.mjs sign --file <manifest> --out <manifest.sig>
 *     Signs the raw bytes of <manifest> and writes the 128-hex Ed25519 signature to <manifest.sig>.
 *
 *   node scripts/sign-manifest.mjs verify --file <manifest> --sig <manifest.sig> --pubkey <64-hex>
 *     Verifies <manifest.sig> against <manifest> and exits 0 on success, 1 on failure.
 */
import crypto from "node:crypto";
import fs from "node:fs";

// ASN.1 DER prefix for an Ed25519 SubjectPublicKeyInfo (12 bytes + 32-byte raw key = 44 bytes).
const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith("--")) {
      args[argv[i].slice(2)] = argv[++i];
    }
  }
  return args;
}

function loadPrivateKey(raw) {
  const trimmed = (raw || "").trim();
  if (!trimmed) {
    throw new Error("OMP_RELEASE_SIGNING_KEY environment variable is empty or unset");
  }
  if (trimmed.includes("BEGIN PRIVATE KEY")) {
    return crypto.createPrivateKey({ key: trimmed, format: "pem" });
  }
  return crypto.createPrivateKey({
    key: Buffer.from(trimmed, "base64"),
    format: "der",
    type: "pkcs8",
  });
}

function loadPublicKey(hex) {
  const trimmed = (hex || "").trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(trimmed)) {
    throw new Error(`Invalid --pubkey (expected 64 hex chars, got ${trimmed.length})`);
  }
  const der = Buffer.concat([SPKI_PREFIX, Buffer.from(trimmed, "hex")]);
  return crypto.createPublicKey({ key: der, format: "der", type: "spki" });
}

const [cmd, ...rest] = process.argv.slice(2);
const args = parseArgs(rest);

if (cmd === "keygen") {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" });
  if (spki.length !== 44 || !spki.subarray(0, 12).equals(SPKI_PREFIX)) {
    throw new Error("Unexpected Ed25519 SPKI encoding");
  }
  const rawPubHex = spki.subarray(12).toString("hex");
  const pkcs8B64 = privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  console.log(`OMP_DESKTOP_RELEASE_PUBKEY=${rawPubHex}`);
  console.log(`OMP_RELEASE_SIGNING_KEY=${pkcs8B64}`);
} else if (cmd === "sign") {
  const file = args.file;
  const out = args.out || `${file}.sig`;
  if (!file) throw new Error("Missing --file <path>");
  const key = loadPrivateKey(process.env.OMP_RELEASE_SIGNING_KEY);
  const data = fs.readFileSync(file);
  const sig = crypto.sign(null, data, key).toString("hex");
  fs.writeFileSync(out, `${sig}\n`, "utf8");
  console.log(`Signed ${file} -> ${out}`);
} else if (cmd === "verify") {
  const file = args.file;
  const sigFile = args.sig || `${file}.sig`;
  const pubHex = args.pubkey || process.env.OMP_DESKTOP_RELEASE_PUBKEY;
  if (!file || !sigFile || !pubHex) {
    throw new Error("Usage: verify --file <path> --sig <sig> --pubkey <64-hex>");
  }
  const data = fs.readFileSync(file);
  const sigHex = fs.readFileSync(sigFile, "utf8").trim();
  if (!/^[0-9a-f]{128}$/i.test(sigHex)) {
    console.error("Invalid signature format (expected 128 hex chars)");
    process.exit(1);
  }
  const ok = crypto.verify(null, data, loadPublicKey(pubHex), Buffer.from(sigHex, "hex"));
  if (!ok) {
    console.error("Signature verification FAILED");
    process.exit(1);
  }
  console.log("Signature OK");
} else {
  console.error("Usage: node scripts/sign-manifest.mjs <keygen|sign|verify> [options]");
  process.exit(2);
}
