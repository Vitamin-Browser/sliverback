/**
 * Zero-dependency Pure-Node X.509 v3 Root CA & SAN Leaf Certificate Generator (`x509_certs.mjs`).
 *
 * Uses Node.js built-in `node:crypto` (RSA-2048 + SHA-256 + RFC 5280 DER/PEM encoding)
 * so Sliverback's scoped HTTPS MITM proxy works identically on Linux, macOS, and Windows
 * with ZERO external `openssl` binary required!
 */

import crypto from 'node:crypto';
import net from 'node:net';

function derLength(len) {
  if (len < 0x80) return Buffer.from([len]);
  const bytes = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag, content) {
  const buf = Buffer.isBuffer(content) ? content : Buffer.concat(content);
  return Buffer.concat([Buffer.from([tag]), derLength(buf.length), buf]);
}

const derSeq = (...items) => derTag(0x30, items);
const derSet = (...items) => derTag(0x31, items);
const derOctet = (buf) => derTag(0x04, buf);
const derNull = () => Buffer.from([0x05, 0x00]);
const derBool = (val) => Buffer.from([0x01, 0x01, val ? 0xff : 0x00]);
const derUtf8 = (str) => derTag(0x0c, Buffer.from(str, 'utf8'));
const derContextExplicit = (num, content) => derTag(0xa0 | num, content);
const derContextPrimitive = (num, content) => derTag(0x80 | num, content);

function derInt(val) {
  let buf;
  if (Buffer.isBuffer(val)) {
    buf = val;
  } else {
    let hex = BigInt(val).toString(16);
    if (hex.length % 2) hex = '0' + hex;
    buf = Buffer.from(hex, 'hex');
  }
  let start = 0;
  while (start < buf.length - 1 && buf[start] === 0x00) start++;
  buf = buf.subarray(start);
  if (buf[0] & 0x80) buf = Buffer.concat([Buffer.from([0x00]), buf]);
  return derTag(0x02, buf);
}

function derBitString(buf, unusedBits = 0) {
  return derTag(0x03, Buffer.concat([Buffer.from([unusedBits]), buf]));
}

function derOid(dotStr) {
  const parts = dotStr.split('.').map(Number);
  const out = [parts[0] * 40 + parts[1]];
  for (let i = 2; i < parts.length; i++) {
    let v = parts[i];
    if (v < 0x80) {
      out.push(v);
    } else {
      const stack = [v & 0x7f];
      v >>>= 7;
      while (v > 0) {
        stack.unshift((v & 0x7f) | 0x80);
        v >>>= 7;
      }
      out.push(...stack);
    }
  }
  return derTag(0x06, Buffer.from(out));
}

function derTime(date) {
  const yr = date.getUTCFullYear();
  const pad = (n) => String(n).padStart(2, '0');
  const rest = `${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  if (yr >= 1950 && yr <= 2049) {
    return derTag(0x17, Buffer.from(`${pad(yr % 100)}${rest}`, 'ascii'));
  }
  return derTag(0x18, Buffer.from(`${yr}${rest}`, 'ascii'));
}

function derName(attrs) {
  const rdns = attrs.map(([oid, value]) => derSet(derSeq(derOid(oid), derUtf8(value))));
  return derSeq(...rdns);
}

function derExtension(oid, valueDer, critical = false) {
  return critical
    ? derSeq(derOid(oid), derBool(true), derOctet(valueDer))
    : derSeq(derOid(oid), derOctet(valueDer));
}

function encodeIpBytes(ip) {
  if (net.isIPv4(ip)) {
    return Buffer.from(ip.split('.').map((n) => Number(n) & 0xff));
  }
  if (net.isIPv6(ip)) {
    const [left, right] = ip.split('::');
    const lParts = left ? left.split(':').filter(Boolean) : [];
    const rParts = right ? right.split(':').filter(Boolean) : [];
    const missing = 8 - (lParts.length + rParts.length);
    const full = [...lParts, ...Array(Math.max(0, missing)).fill('0'), ...rParts];
    const buf = Buffer.alloc(16);
    full.slice(0, 8).forEach((hex, idx) => buf.writeUInt16BE(parseInt(hex || '0', 16), idx * 2));
    return buf;
  }
  return null;
}

// --- minimal DER reader (only what is needed to pick certificates apart) -------------------------------------

function readTlv(buf, offset) {
  if (offset + 2 > buf.length) throw new Error('DER: truncated');
  const tag = buf[offset];
  let len = buf[offset + 1];
  let headerLen = 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n < 1 || n > 4 || offset + 2 + n > buf.length) throw new Error('DER: bad length');
    len = 0;
    for (let i = 0; i < n; i++) len = (len * 256) + buf[offset + 2 + i];
    headerLen = 2 + n;
  }
  const start = offset + headerLen;
  const end = start + len;
  if (end > buf.length) throw new Error('DER: length overruns buffer');
  return { tag, start, end, offset };
}

function derChildren(buf, tlv) {
  const out = [];
  let at = tlv.start;
  while (at < tlv.end) {
    const child = readTlv(buf, at);
    out.push(child);
    at = child.end;
  }
  return out;
}

/**
 * RFC 5280 §4.2.1.2 method (1): keyIdentifier = SHA-1 of the subjectPublicKey BIT STRING *contents*
 * (without tag, length and the unused-bits octet) — NOT of the whole SubjectPublicKeyInfo.
 */
function extractSpkiKeyHash(spkiDer) {
  const spki = readTlv(spkiDer, 0);
  const [, bitString] = derChildren(spkiDer, spki); // [AlgorithmIdentifier, BIT STRING]
  if (!bitString || bitString.tag !== 0x03) throw new Error('SPKI: missing subjectPublicKey BIT STRING');
  return crypto.createHash('sha1').update(spkiDer.subarray(bitString.start + 1, bitString.end)).digest();
}

/** Pull the raw subject Name and (if present) the real SubjectKeyIdentifier extension out of a certificate. */
function parseIssuerParts(certDer) {
  const cert = readTlv(certDer, 0);
  const [tbs] = derChildren(certDer, cert);
  const fields = derChildren(certDer, tbs);
  const base = fields[0].tag === 0xa0 ? 1 : 0; // optional [0] version
  const subject = fields[base + 4];
  const extWrapper = fields.find((f) => f.tag === 0xa3);
  let ski = null;
  if (extWrapper) {
    const [extSeq] = derChildren(certDer, extWrapper);
    for (const ext of derChildren(certDer, extSeq)) {
      const parts = derChildren(certDer, ext);
      const oid = certDer.subarray(parts[0].start, parts[0].end);
      if (!oid.equals(Buffer.from([0x55, 0x1d, 0x0e]))) continue; // 2.5.29.14 subjectKeyIdentifier
      const octets = parts[parts.length - 1]; // extnValue OCTET STRING wrapping the keyIdentifier OCTET STRING
      const [inner] = derChildren(certDer, octets);
      if (inner?.tag === 0x04) ski = Buffer.from(certDer.subarray(inner.start, inner.end));
    }
  }
  return { subjectDer: Buffer.from(certDer.subarray(subject.offset, subject.end)), ski };
}

function derToPem(derBuf, label = 'CERTIFICATE') {
  const b64 = derBuf.toString('base64');
  const lines = b64.match(/.{1,64}/g) || [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

const OID_SHA256_RSA = '1.2.840.113549.1.1.11';
const OID_CN = '2.5.4.3';
const OID_O = '2.5.4.10';
const OID_SKI = '2.5.29.14';
const OID_KEY_USAGE = '2.5.29.15';
const OID_SAN = '2.5.29.17';
const OID_BASIC_CONSTRAINTS = '2.5.29.19';
const OID_AKI = '2.5.29.35';
const OID_EKU = '2.5.29.37';
const OID_SERVER_AUTH = '1.3.6.1.5.5.7.3.1';

function buildSignedCert({
  subjectAttrs,
  issuerAttrs,
  issuerDer = null, // raw issuer Name; wins over issuerAttrs so the chain's names match the CA byte-for-byte
  subjectPublicKey,
  signingPrivateKey,
  validDays,
  notAfterMax = null, // never outlive the issuing CA
  extensions,
}) {
  const serial = crypto.randomBytes(16);
  serial[0] &= 0x7f; // positive serial
  if (serial[0] === 0) serial[0] = 1;

  const now = new Date(Date.now() - 5 * 60 * 1000); // 5m skew tolerance
  let notAfter = new Date(Date.now() + validDays * 24 * 60 * 60 * 1000);
  if (notAfterMax && notAfter > notAfterMax) notAfter = new Date(notAfterMax.getTime());
  const sigAlg = derSeq(derOid(OID_SHA256_RSA), derNull());
  const spkiDer = subjectPublicKey.export({ type: 'spki', format: 'der' });

  const tbs = derSeq(
    derContextExplicit(0, derInt(2)), // v3
    derInt(serial),
    sigAlg,
    issuerDer || derName(issuerAttrs),
    derSeq(derTime(now), derTime(notAfter)),
    derName(subjectAttrs),
    spkiDer,
    derContextExplicit(3, derSeq(...extensions)),
  );

  const signature = crypto.sign('sha256', tbs, signingPrivateKey);
  const certDer = derSeq(tbs, sigAlg, derBitString(signature, 0));
  return { certPem: derToPem(certDer, 'CERTIFICATE'), spkiDer, notAfter };
}

/**
 * Generate a self-signed X.509 v3 Root CA keypair & certificate (pure Node.js, zero `openssl`).
 */
export function generateRootCa({
  commonName = 'Sliverback Local Development CA',
  organization = 'Sliverback Local Proxy',
  validDays = 3650,
} = {}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
  const ski = extractSpkiKeyHash(spkiDer);
  const attrs = [
    [OID_CN, commonName],
    [OID_O, organization],
  ];

  // KeyUsage bitstring: keyCertSign (bit 5) + cRLSign (bit 6) => 0x06, 1 unused bit
  const keyUsage = derBitString(Buffer.from([0x06]), 1);
  const basicConstraints = derSeq(derBool(true), derInt(0)); // CA:TRUE, pathlen:0
  const extensions = [
    derExtension(OID_BASIC_CONSTRAINTS, basicConstraints, true),
    derExtension(OID_KEY_USAGE, keyUsage, true),
    derExtension(OID_SKI, derOctet(ski), false),
  ];

  const { certPem, notAfter } = buildSignedCert({
    subjectAttrs: attrs,
    issuerAttrs: attrs,
    subjectPublicKey: publicKey,
    signingPrivateKey: privateKey,
    validDays,
    extensions,
  });

  return {
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    cert: certPem,
    ski,
    notAfter,
  };
}

/**
 * Issue a signed X.509 v3 SAN leaf certificate for one hostname or IP using the Root CA.
 */
export function generateHostLeafCert(hostname, {
  caKeyPem,
  caCertPem,
  validDays = 30,
  caCommonName = 'Sliverback Local Development CA',
  caOrganization = 'Sliverback Local Proxy',
} = {}) {
  const norm = String(hostname || '').trim().toLowerCase();
  if (!norm || /[^a-z0-9._:-]/.test(norm)) {
    throw new Error(`Invalid hostname for leaf certificate: ${hostname}`);
  }

  const caPrivateKey = crypto.createPrivateKey(caKeyPem);
  const caX509 = new crypto.X509Certificate(caCertPem);
  // Issuer name + AKI must match the CA certificate as it actually is on disk (it may come from an older
  // release / openssl): reuse its raw subject Name and its real SubjectKeyIdentifier extension; only fall
  // back to computing the RFC 5280 method-1 hash when the CA carries no SKI.
  let caSubjectDer = null;
  let caSki = null;
  try {
    const parts = parseIssuerParts(caX509.raw);
    caSubjectDer = parts.subjectDer;
    caSki = parts.ski;
  } catch {}
  if (!caSki) caSki = extractSpkiKeyHash(caX509.publicKey.export({ type: 'spki', format: 'der' }));
  const caNotAfter = new Date(caX509.validTo);

  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const leafSpkiDer = publicKey.export({ type: 'spki', format: 'der' });
  const leafSki = extractSpkiKeyHash(leafSpkiDer);

  const ipBytes = encodeIpBytes(norm);
  const sanEntries = ipBytes
    ? [derContextPrimitive(7, ipBytes)] // iPAddress
    : [derContextPrimitive(2, Buffer.from(norm, 'ascii'))]; // dNSName

  // KeyUsage: digitalSignature (bit 0) + keyEncipherment (bit 2) => 0xa0, 5 unused bits
  const keyUsage = derBitString(Buffer.from([0xa0]), 5);
  const basicConstraints = derSeq(); // CA:FALSE
  const eku = derSeq(derOid(OID_SERVER_AUTH));
  const aki = derSeq(derContextPrimitive(0, caSki));

  const extensions = [
    derExtension(OID_BASIC_CONSTRAINTS, basicConstraints, true),
    derExtension(OID_KEY_USAGE, keyUsage, true),
    derExtension(OID_EKU, eku, false),
    derExtension(OID_SAN, derSeq(...sanEntries), false),
    derExtension(OID_SKI, derOctet(leafSki), false),
    derExtension(OID_AKI, aki, false),
  ];

  const { certPem, notAfter } = buildSignedCert({
    subjectAttrs: [[OID_CN, norm]],
    issuerAttrs: [[OID_CN, caCommonName], [OID_O, caOrganization]],
    issuerDer: caSubjectDer,
    subjectPublicKey: publicKey,
    signingPrivateKey: caPrivateKey,
    validDays,
    notAfterMax: Number.isNaN(caNotAfter.getTime()) ? null : caNotAfter,
    extensions,
  });

  return {
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    cert: certPem,
    notAfter,
  };
}

/**
 * Sanity-check an on-disk CA key/cert pair: parseable, a CA, currently valid and (crucially) belonging together.
 * Returns `{ ok: true, notAfter }` or `{ ok: false, reason }` with reason in
 * `unparseable | not_ca | not_yet_valid | expired | key_mismatch`.
 */
export function validateCaPair({ keyPem, certPem, now = Date.now() } = {}) {
  let x509;
  let key;
  try {
    x509 = new crypto.X509Certificate(certPem);
    key = crypto.createPrivateKey(keyPem);
  } catch {
    return { ok: false, reason: 'unparseable' };
  }
  const notAfter = new Date(x509.validTo);
  const notBefore = new Date(x509.validFrom);
  if (!x509.ca) return { ok: false, reason: 'not_ca' };
  if (notAfter.getTime() <= now) return { ok: false, reason: 'expired', notAfter };
  // 10 minutes of grace for a CA that was generated a moment ago on a machine whose clock is slightly behind.
  if (notBefore.getTime() > now + 10 * 60 * 1000) return { ok: false, reason: 'not_yet_valid', notAfter };
  try {
    if (!x509.checkPrivateKey(key)) return { ok: false, reason: 'key_mismatch', notAfter };
  } catch {
    return { ok: false, reason: 'key_mismatch', notAfter };
  }
  return { ok: true, notAfter };
}

/** Exposed for tests and tooling: RFC 5280 method-1 key identifier of a public key / SPKI. */
export function computeKeyIdentifier(publicKeyOrSpki) {
  const spki = Buffer.isBuffer(publicKeyOrSpki)
    ? publicKeyOrSpki
    : crypto.createPublicKey(publicKeyOrSpki).export({ type: 'spki', format: 'der' });
  return extractSpkiKeyHash(spki);
}
