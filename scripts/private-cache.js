import fs from 'node:fs';
import path from 'node:path';
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const version = Buffer.from('cycle-cache-v1\0');
const files = ['api-cache.json', 'sync-cache.json'];
const privateDir = path.resolve('.sync-cache');
const encryptedDir = path.resolve('.sync-cache-encrypted');

// Domain-separated key; only encrypted output may enter the public Actions cache.
function keyFor(secret) {
  if (!secret) throw new Error('Cache encryption secret unavailable');
  return Buffer.from(hkdfSync('sha256', secret, 'cycling-beard/cache/v1', 'github-actions-cache', 32));
}
export function seal(plain, secret, name) {
  const nonce = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', keyFor(secret), nonce);
  c.setAAD(Buffer.from('cycling-beard/cache/v1:' + name));
  return Buffer.concat([version, nonce, c.update(plain), c.final(), c.getAuthTag()]);
}
export function open(bytes, secret, name) {
  if (bytes.length < version.length + 28 || !bytes.subarray(0, version.length).equals(version))
    throw new Error('Unknown cache format');
  const nonce = bytes.subarray(version.length, version.length + 12);
  const d = createDecipheriv('aes-256-gcm', keyFor(secret), nonce);
  d.setAAD(Buffer.from('cycling-beard/cache/v1:' + name));
  d.setAuthTag(bytes.subarray(-16));
  return Buffer.concat([d.update(bytes.subarray(version.length + 12, -16)), d.final()]);
}
function processCaches(mode, secret) {
  const encrypt = mode === 'encrypt';
  if (!encrypt && mode !== 'decrypt') throw new Error('Expected encrypt or decrypt');
  const source = encrypt ? privateDir : encryptedDir;
  const target = encrypt ? encryptedDir : privateDir;
  const outputs = files.map(name => {
    const bytes = fs.readFileSync(path.join(source, name + (encrypt ? '' : '.enc')));
    const result = encrypt ? seal(bytes, secret, name) : open(bytes, secret, name);
    JSON.parse((encrypt ? bytes : result).toString('utf8'));
    return [name + (encrypt ? '.enc' : ''), result];
  });
  fs.mkdirSync(target, {recursive: true, mode: 0o700});
  for (const [name, bytes] of outputs) {
    const destination = path.join(target, name);
    const tmp = destination + '.tmp';
    fs.writeFileSync(tmp, bytes, {mode: 0o600});
    fs.renameSync(tmp, destination);
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    processCaches(process.argv[2], process.env.CACHE_ENCRYPTION_SECRET);
  } catch {
    // Don't include exception details, which may contain plaintext from parse errors.
    console.error('Cache processing failed; no plaintext will be published.');
    process.exitCode = 1;
  }
}
