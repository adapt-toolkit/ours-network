import { hostname, userInfo } from 'node:os';

// Control, format, surrogate and line-separator characters, and path separators: the daemon's name rule.
const UNSUITABLE = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}/\\]/gu;
function suitable(text) {
  const name = [...String(text ?? '').normalize('NFC').replace(UNSUITABLE, '').trim()].slice(0, 64).join('').trim();
  return name === '.' || name === '..' ? '' : name;
}
const read = value => { try { return value(); } catch { return ''; } };

/**
 * `username@host` of this computer, with only the first part of the host name. The daemon uses it
 * when it creates a principal and ignores it for one that exists, so nobody is asked for a name.
 * A container cannot see these values, which is why the installer passes them. Empty when neither
 * can be read; the daemon then names the principal itself.
 */
export function hostPrincipalName(username = read(() => userInfo().username), host = read(hostname)) {
  const user = suitable(username), computer = suitable(String(host ?? '').split('.')[0]);
  return suitable(user && computer ? `${user}@${computer}` : user || computer);
}
