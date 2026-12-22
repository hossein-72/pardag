import { CONSTANTS } from './constants.js';
import { CryptoEngine } from '../content/crypto/crypto.js';
import { collectSenderCandidates, ownPrivateKeys, chatPasswords, TRUST } from './keys.js';

/**
 * رمزنگاری فایل‌ها برای ارسال در پیام‌رسان.
 *
 * ساختار بسته (PDGF، داخل یک فایل zip ساده):
 *   "PDGF" | version(1) | mode(1=RSA, 2=رمز مشترک) | reserved(1)
 *   RSA:      kidLen(1) kid | peerWrapLen(2) peerWrap | selfWrapLen(2) selfWrap
 *   پسورد:    saltLen(1) salt | iterations(4)
 *   ivLen(1) iv                                   ← پایان سرآیند (AAD رمزنگاری)
 *   sigLen(2) signature                           ← امضای ECDSA روی سرآیند + متن رمز (فقط RSA)
 *   ciphertext = AES-256-GCM( metaLen(4) | metaJSON | محتوای فایل [فشرده‌شده] )
 *
 * نام اصلی فایل، نوع و اندازه آن داخل بخش رمزشده است؛ نام فایل zip تصادفی است.
 */

const F = CONSTANTS.FILES;
const MODE_RSA = 1;
const MODE_PASSWORD = 2;

const INCOMPRESSIBLE = /^(image\/(jpeg|png|gif|webp|avif|heic)|video\/|audio\/(mpeg|mp4|aac|ogg|opus|webm)|application\/(zip|x-zip-compressed|gzip|x-gzip|x-7z-compressed|x-rar-compressed|vnd\.rar|pdf|x-bzip2|x-xz|zstd))/i;

// ---------------------------------------------------------------------------
// ابزارهای بایت
// ---------------------------------------------------------------------------

function u16(v) {
  return new Uint8Array([(v >> 8) & 0xff, v & 0xff]);
}
function u32(v) {
  return new Uint8Array([(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff]);
}
function concat(...parts) {
  return CryptoEngine.concatBytes(...parts.map((p) => (p instanceof Uint8Array ? p : new Uint8Array(p))));
}

class Reader {
  constructor(bytes) {
    this.bytes = bytes;
    this.offset = 0;
  }
  ensure(n) {
    if (this.offset + n > this.bytes.length) throw new Error("FILE_MALFORMED");
  }
  u8() {
    this.ensure(1);
    return this.bytes[this.offset++];
  }
  u16() {
    this.ensure(2);
    const v = (this.bytes[this.offset] << 8) | this.bytes[this.offset + 1];
    this.offset += 2;
    return v;
  }
  u32() {
    this.ensure(4);
    const b = this.bytes;
    const o = this.offset;
    this.offset += 4;
    return ((b[o] << 24) >>> 0) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3];
  }
  take(n) {
    this.ensure(n);
    const v = this.bytes.subarray(this.offset, this.offset + n);
    this.offset += n;
    return v;
  }
}

async function streamThrough(bytes, transform) {
  const stream = new Blob([bytes]).stream().pipeThrough(transform);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function maybeCompress(bytes, type) {
  if (typeof CompressionStream === "undefined") return { bytes, compressed: false };
  if (INCOMPRESSIBLE.test(type || "")) return { bytes, compressed: false };
  if (bytes.length > 64 * 1024 * 1024) return { bytes, compressed: false };
  try {
    const out = await streamThrough(bytes, new CompressionStream("deflate-raw"));
    if (out.length < bytes.length * 0.95) return { bytes: out, compressed: true };
  } catch {
    // بدون فشرده‌سازی ادامه می‌دهیم
  }
  return { bytes, compressed: false };
}

async function inflate(bytes) {
  return streamThrough(bytes, new DecompressionStream("deflate-raw"));
}

export function randomFileName() {
  return `${F.NAME_PREFIX}${CryptoEngine.hex(CryptoEngine.randomBytes(6)).toLowerCase()}.zip`;
}

export function isPardagFileName(name) {
  const base = String(name || "").split(/[\\/]/).pop();
  return F.NAME_REGEX.test(base);
}

export function sanitizeFileName(name) {
  const cleaned = String(name || "")
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*‪-‮⁦-⁩]/g, "_")
    .replace(/^\.+/, "")
    .trim()
    .slice(0, 180);
  return cleaned || "pardag-file";
}

// ---------------------------------------------------------------------------
// رمزنگاری
// ---------------------------------------------------------------------------

/**
 * @param {{bytes: Uint8Array, name: string, type?: string}} file
 * @param {{identity: object, chat: object}} ctx
 * @returns {Promise<{container: Uint8Array, zip: Uint8Array, zipName: string}>}
 */
export async function encryptFile(file, { identity, chat }) {
  const bytes = file.bytes instanceof Uint8Array ? file.bytes : new Uint8Array(file.bytes);
  if (bytes.length > F.MAX_BYTES) throw new Error("FILE_TOO_LARGE");

  const mode = chat?.mode || (chat?.password ? "password" : "rsa");
  const { bytes: body, compressed } = await maybeCompress(bytes, file.type);
  const meta = CryptoEngine.encoder.encode(
    JSON.stringify({
      name: sanitizeFileName(file.name),
      type: String(file.type || "application/octet-stream").slice(0, 120),
      size: bytes.length,
      compressed
    })
  );
  const plain = concat(u32(meta.length), meta, body);
  const iv = CryptoEngine.randomBytes(CONSTANTS.IV_LENGTH);

  let header;
  let aesKey;
  let signingKeyJwk = null;

  if (mode === "password") {
    if (!chat.password) throw new Error("NO_PASSWORD");
    const salt = CryptoEngine.randomBytes(16);
    aesKey = await CryptoEngine.deriveKeyWithSalt(chat.password, salt, F.PBKDF2_ITERATIONS);
    header = concat(
      CryptoEngine.encoder.encode(F.MAGIC),
      new Uint8Array([F.VERSION, MODE_PASSWORD, 0]),
      new Uint8Array([salt.length]),
      salt,
      u32(F.PBKDF2_ITERATIONS),
      new Uint8Array([iv.length]),
      iv
    );
  } else {
    if (!chat?.peerPublicKey) throw new Error("NO_PEER_KEY");
    const raw = CryptoEngine.randomBytes(CONSTANTS.AES_KEY_LENGTH);
    aesKey = await crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt"]);
    const peerWrapped = await CryptoEngine.wrapAesKey(raw, chat.peerPublicKey);
    const selfWrapped = await CryptoEngine.wrapAesKey(raw, identity.encryption.publicKeySpki);
    const kid = CryptoEngine.encoder.encode(String(identity.fingerprint || "").slice(0, 16));
    header = concat(
      CryptoEngine.encoder.encode(F.MAGIC),
      new Uint8Array([F.VERSION, MODE_RSA, 0]),
      new Uint8Array([kid.length]),
      kid,
      u16(peerWrapped.length),
      peerWrapped,
      u16(selfWrapped.length),
      selfWrapped,
      new Uint8Array([iv.length]),
      iv
    );
    signingKeyJwk = identity.signing.privateKeyJwk;
  }

  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: header, tagLength: 128 }, aesKey, plain)
  );

  let signature = new Uint8Array(0);
  if (signingKeyJwk) {
    const signingKey = await CryptoEngine.importEcdsaPrivateKey(signingKeyJwk);
    signature = new Uint8Array(
      await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signingKey, concat(header, ciphertext))
    );
  }

  const container = concat(header, u16(signature.length), signature, ciphertext);
  const zipName = randomFileName();
  const zip = createZip([
    { name: F.README_NAME, data: CryptoEngine.encoder.encode(README_TEXT) },
    { name: F.INNER_NAME, data: container }
  ]);
  return { container, zip, zipName };
}

const README_TEXT = [
  "This file is encrypted with Pardag (end-to-end encryption extension).",
  "Open it with the Pardag browser extension: it decrypts the file and saves the original to your Downloads folder.",
  "",
  "این فایل با افزونه پردگ رمزنگاری شده است.",
  "برای باز کردن آن افزونه پردگ را نصب کنید؛ افزونه فایل را رمزگشایی و فایل اصلی را در پوشه دانلودها ذخیره می‌کند.",
  ""
].join("\r\n");

// ---------------------------------------------------------------------------
// رمزگشایی
// ---------------------------------------------------------------------------

export function parseContainer(container) {
  const r = new Reader(container);
  const magic = CryptoEngine.decoder.decode(r.take(4));
  if (magic !== F.MAGIC) throw new Error("NOT_PARDAG_FILE");
  const version = r.u8();
  if (version !== F.VERSION) throw new Error("UNSUPPORTED_VERSION");
  const mode = r.u8();
  r.u8();

  const out = { version, mode };
  if (mode === MODE_RSA) {
    out.kid = CryptoEngine.decoder.decode(r.take(r.u8()));
    out.peerWrapped = r.take(r.u16());
    out.selfWrapped = r.take(r.u16());
  } else if (mode === MODE_PASSWORD) {
    out.salt = r.take(r.u8());
    out.iterations = r.u32();
    if (out.iterations < 100000 || out.iterations > 10000000) throw new Error("FILE_MALFORMED");
  } else {
    throw new Error("UNSUPPORTED_MODE");
  }
  out.iv = r.take(r.u8());
  if (out.iv.length !== CONSTANTS.IV_LENGTH) throw new Error("FILE_MALFORMED");
  out.header = container.subarray(0, r.offset);
  out.signature = r.take(r.u16());
  out.ciphertext = container.subarray(r.offset);
  if (out.ciphertext.length < 16) throw new Error("FILE_MALFORMED");
  return out;
}

async function openPlain(plain) {
  const r = new Reader(plain);
  const meta = JSON.parse(CryptoEngine.decoder.decode(r.take(r.u32())));
  let body = plain.subarray(r.offset);
  if (meta.compressed) body = await inflate(body);
  if (Number.isFinite(meta.size) && body.length !== meta.size) throw new Error("FILE_SIZE_MISMATCH");
  return {
    name: sanitizeFileName(meta.name),
    type: String(meta.type || "application/octet-stream"),
    bytes: body
  };
}

/**
 * رمزگشایی بسته فایل. چون فایل دانلودشده به چت خاصی گره نخورده، فرستنده با جستجو در
 * کلیدهای تأییدشده همه چت‌ها شناسایی و نام آن چت به کاربر نمایش داده می‌شود.
 *
 * @param {Uint8Array} container
 * @param {{identity: object, chats: object, recovered?: object}} ctx
 */
export async function decryptContainer(container, { identity, chats = {}, recovered = {} }) {
  const parsed = parseContainer(container);

  if (parsed.mode === MODE_PASSWORD) {
    for (const [key, chat] of Object.entries(chats)) {
      for (const pwd of chatPasswords(chat)) {
        let aesKey;
        try {
          aesKey = await CryptoEngine.deriveKeyWithSalt(pwd, parsed.salt, parsed.iterations);
        } catch {
          continue;
        }
        let plain;
        try {
          plain = new Uint8Array(
            await crypto.subtle.decrypt(
              { name: "AES-GCM", iv: parsed.iv, additionalData: parsed.header, tagLength: 128 },
              aesKey,
              parsed.ciphertext
            )
          );
        } catch {
          continue;
        }
        const file = await openPlain(plain);
        return {
          ...file,
          mode: "password",
          sender: { trust: TRUST.PEER, chatKey: key, displayName: chat.displayName || chat.uid || "" }
        };
      }
    }
    throw new Error("NO_MATCHING_PASSWORD");
  }

  // RSA: یافتن امضاکننده در میان کلیدهای خودمان و کلیدهای هر چت
  const signedData = concat(parsed.header, parsed.ciphertext);
  const sources = [{ key: null, chat: null, recovered: [] }];
  for (const [key, chat] of Object.entries(chats)) {
    sources.push({ key, chat, recovered: recovered[key] || [] });
  }

  let sender = null;
  outer: for (const source of sources) {
    const candidates = collectSenderCandidates(parsed.kid, {
      identity: source.key === null ? identity : null,
      chat: source.chat,
      recovered: source.recovered
    });
    for (const c of candidates) {
      try {
        const verifyKey = await CryptoEngine.importEcdsaPublicKey(c.signingPublicKeySpki);
        const ok = await crypto.subtle.verify(
          { name: "ECDSA", hash: "SHA-256" },
          verifyKey,
          parsed.signature,
          signedData
        );
        if (ok) {
          sender = {
            trust: c.trust,
            chatKey: source.key,
            displayName: source.chat ? source.chat.displayName || source.chat.uid || "" : ""
          };
          break outer;
        }
      } catch {
        // کلید بعدی
      }
    }
  }
  if (!sender) throw new Error("UNKNOWN_SENDER");

  let raw = null;
  for (const priv of ownPrivateKeys(identity)) {
    for (const wrapped of [parsed.peerWrapped, parsed.selfWrapped]) {
      try {
        raw = await CryptoEngine.unwrapAesKey(wrapped, priv);
        break;
      } catch {
        // کلید بعدی
      }
    }
    if (raw) break;
  }
  if (!raw) throw new Error("KEY_UNWRAP_FAILED");

  const aesKey = await crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["decrypt"]);
  const plain = new Uint8Array(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: parsed.iv, additionalData: parsed.header, tagLength: 128 },
      aesKey,
      parsed.ciphertext
    )
  );
  const file = await openPlain(plain);
  return { ...file, mode: "rsa", sender };
}

/** پذیرش هم فایل zip و هم بسته خام PDGF. */
export async function decryptPardagFile(bytes, ctx) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const isZip = data[0] === 0x50 && data[1] === 0x4b;
  const container = isZip ? await extractFromZip(data, (n) => n.toLowerCase().endsWith(".pdgf")) : data;
  if (!container) throw new Error("NOT_PARDAG_FILE");
  return decryptContainer(container, ctx);
}

// ---------------------------------------------------------------------------
// ZIP (بدون فشرده‌سازی؛ محتوای رمزشده فشرده‌پذیر نیست)
// ---------------------------------------------------------------------------

let CRC_TABLE = null;
function crc32(bytes) {
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function le16(v) {
  return new Uint8Array([v & 0xff, (v >>> 8) & 0xff]);
}
function le32(v) {
  return new Uint8Array([v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff]);
}

// تاریخ ثابت ۱۹۸۰-۰۱-۰۱ تا زمان ساخت فایل در zip فاش نشود
const DOS_TIME = 0;
const DOS_DATE = (0 << 9) | (1 << 5) | 1;

export function createZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const entry of entries) {
    const name = CryptoEngine.encoder.encode(entry.name);
    const data = entry.data;
    const crc = crc32(data);
    const local = concat(
      le32(0x04034b50), le16(20), le16(0x0800), le16(0), le16(DOS_TIME), le16(DOS_DATE),
      le32(crc), le32(data.length), le32(data.length), le16(name.length), le16(0), name
    );
    centrals.push(
      concat(
        le32(0x02014b50), le16(20), le16(20), le16(0x0800), le16(0), le16(DOS_TIME), le16(DOS_DATE),
        le32(crc), le32(data.length), le32(data.length), le16(name.length), le16(0), le16(0),
        le16(0), le16(0), le32(0), le32(offset), name
      )
    );
    locals.push(local, data);
    offset += local.length + data.length;
  }

  const central = concat(...centrals);
  const end = concat(
    le32(0x06054b50), le16(0), le16(0), le16(entries.length), le16(entries.length),
    le32(central.length), le32(offset), le16(0)
  );
  return concat(...locals, central, end);
}

function rd16(b, o) {
  return b[o] | (b[o + 1] << 8);
}
function rd32(b, o) {
  return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16)) + b[o + 3] * 0x1000000;
}

/** استخراج اولین فایل داخل zip که matcher برایش true برگرداند (روش stored یا deflate). */
export async function extractFromZip(zip, matcher) {
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 65557); i--) {
    if (rd32(zip, i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("ZIP_MALFORMED");

  const count = rd16(zip, eocd + 10);
  let p = rd32(zip, eocd + 16);
  for (let i = 0; i < count; i++) {
    if (p + 46 > zip.length || rd32(zip, p) !== 0x02014b50) throw new Error("ZIP_MALFORMED");
    const method = rd16(zip, p + 10);
    const compSize = rd32(zip, p + 20);
    const nameLen = rd16(zip, p + 28);
    const extraLen = rd16(zip, p + 30);
    const commentLen = rd16(zip, p + 32);
    const localOffset = rd32(zip, p + 42);
    const name = CryptoEngine.decoder.decode(zip.subarray(p + 46, p + 46 + nameLen));
    p += 46 + nameLen + extraLen + commentLen;

    if (!matcher(name)) continue;
    if (rd32(zip, localOffset) !== 0x04034b50) throw new Error("ZIP_MALFORMED");
    const start = localOffset + 30 + rd16(zip, localOffset + 26) + rd16(zip, localOffset + 28);
    if (start + compSize > zip.length) throw new Error("ZIP_MALFORMED");
    const data = zip.subarray(start, start + compSize);
    if (method === 0) return data;
    if (method === 8) return inflate(data);
    throw new Error("ZIP_UNSUPPORTED");
  }
  return null;
}

export function describeFileError(err) {
  const code = err?.message || "";
  switch (code) {
    case "FILE_TOO_LARGE":
      return `حجم فایل بیش از ${Math.round(F.MAX_BYTES / 1024 / 1024)} مگابایت است.`;
    case "NOT_PARDAG_FILE":
    case "ZIP_MALFORMED":
    case "FILE_MALFORMED":
      return "این فایل یک فایل رمزنگاری‌شده پردگ نیست یا آسیب دیده است.";
    case "UNKNOWN_SENDER":
      return "کلید فرستنده این فایل در هیچ‌یک از چت‌های شما شناخته نشده است.";
    case "KEY_UNWRAP_FAILED":
      return "این فایل برای کلید شما رمزنگاری نشده است (یا کلید خصوصی قبلی شما در دسترس نیست).";
    case "NO_MATCHING_PASSWORD":
      return "هیچ‌یک از پسوردهای چت‌های شما این فایل را باز نکرد.";
    case "NO_PEER_KEY":
      return "تبادل کلید با این مخاطب هنوز کامل نشده است.";
    case "NO_PASSWORD":
      return "برای این چت پسوردی تنظیم نشده است.";
    default:
      return "رمزگشایی فایل ناموفق بود.";
  }
}
