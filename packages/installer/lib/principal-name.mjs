import { hostname, userInfo } from 'node:os';

const read = value => { try { return value() ?? ''; } catch { return ''; } };

/**
 * `username@host` of this computer, with only the first part of the host name. The daemon uses it
 * when it creates a principal and ignores it for one that exists, so nobody is asked for a name.
 * A container cannot see these values, which is why the installer passes them. The daemon owns the
 * name rule and drops unsuitable characters; only control characters are removed here, because an
 * environment file cannot carry them. Empty when neither part can be read: the daemon then names
 * the principal after its CID and does not take the names of its container.
 */
export function hostPrincipalName(username = read(() => userInfo().username), host = read(hostname)) {
  return [username, host.split('.')[0]].map(part => part.replace(/\p{Cc}/gu, '').trim()).filter(Boolean).join('@');
}
