/**
 * Creates (or rotates) the hidden admin panel credentials.
 *   npm run admin:setup            -> new path + password + TOTP secret
 *   npm run admin:setup -- --keep-path   -> keep the current ADMIN_PATH
 * Writes ADMIN_PATH / ADMIN_PASSWORD_HASH / ADMIN_TOTP_SECRET into .env and the plain
 * credentials + authenticator QR into ../secrets (chmod 600). Prints file paths only.
 */
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import QRCode from 'qrcode';
import dotenv from 'dotenv';

const root = path.resolve(import.meta.dirname, '..');
const envFile = path.join(root, '.env');
const secretsDir = path.resolve(process.env.ADMIN_SECRETS_DIR || path.join(root, '..', 'secrets'));
const publicUrl = (process.env.ADMIN_PUBLIC_URL || 'https://nind.pro').replace(/\/+$/, '');
const localUrl = (process.env.ADMIN_LOCAL_URL || 'http://localhost:3100').replace(/\/+$/, '');
const keepPath = process.argv.includes('--keep-path');

const B62 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const rand = (n: number, abc = B62) => { let s = ''; while (s.length < n) { const b = crypto.randomBytes(64); for (const x of b) if (x < 248 && s.length < n) s += abc[x % abc.length]; } return s; };
const base32 = (buf: Buffer) => { const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let bits = 0, val = 0, out = ''; for (const b of buf) { val = (val << 8) | b; bits += 8; while (bits >= 5) { out += A[(val >>> (bits - 5)) & 31]; bits -= 5; } } if (bits) out += A[(val << (5 - bits)) & 31]; return out; };

const current = fs.existsSync(envFile) ? dotenv.parse(fs.readFileSync(envFile)) : {};
const adminPath = keepPath && /^\/_[A-Za-z0-9_-]{32,}$/.test(current.ADMIN_PATH || '') ? current.ADMIN_PATH : `/_${rand(40)}`;
const password = `${rand(6)}-${rand(6)}-${rand(6)}-${rand(6)}`;
const hash = bcrypt.hashSync(password, 12);
const totp = base32(crypto.randomBytes(20));

// update .env in place (other keys untouched)
let env = fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf8') : '';
const set = (k: string, v: string) => {
  const line = `${k}='${v}'`;
  const re = new RegExp(`^${k}=.*$`, 'm');
  env = re.test(env) ? env.replace(re, line) : `${env.replace(/\n*$/, '\n')}${line}\n`;
};
set('ADMIN_PATH', adminPath);
set('ADMIN_PASSWORD_HASH', hash);
set('ADMIN_TOTP_SECRET', totp);
fs.writeFileSync(envFile, env, { mode: 0o600 });

fs.mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
const otpauth = `otpauth://totp/${encodeURIComponent('nind admin')}?secret=${totp}&issuer=${encodeURIComponent('nind')}&algorithm=SHA1&digits=6&period=30`;
const qrFile = path.join(secretsDir, 'admin_totp_qr.png');
await QRCode.toFile(qrFile, otpauth, { width: 420, margin: 2 });
fs.chmodSync(qrFile, 0o600);
const credFile = path.join(secretsDir, 'admin_credentials.txt');
fs.writeFileSync(credFile, [
  'nind admin panel (keep private)',
  `created: ${new Date().toISOString()}`,
  '',
  `URL (production): ${publicUrl}${adminPath}/`,
  `URL (local):      ${localUrl}${adminPath}/`,
  `password:         ${password}`,
  '',
  '2FA: scan admin_totp_qr.png with Google Authenticator / 1Password / Authy,',
  `or enter this key manually (TOTP, SHA1, 6 digits, 30 s): ${totp}`,
  '',
  'The server reads ADMIN_PATH, ADMIN_PASSWORD_HASH and ADMIN_TOTP_SECRET from .env (restart after changes).',
  'Rotate everything: npm run admin:setup   (keep the URL: npm run admin:setup -- --keep-path)',
  '',
].join('\n'), { mode: 0o600 });
fs.chmodSync(credFile, 0o600);
console.log(`admin credentials written: ${credFile}`);
console.log(`authenticator QR written:  ${qrFile}`);
