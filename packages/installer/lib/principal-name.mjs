import { hostname, userInfo } from 'node:os';

/** The daemon's name rule. A chosen name must follow it as given, so that nothing is changed silently. */
export function validPrincipalName(value) {
  return typeof value === 'string' && value !== '' && value === value.trim() && value === value.normalize('NFC')
    && [...value].length <= 64 && value !== '.' && value !== '..' && !/[\\/\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value);
}

/**
 * The name for a principal the daemon has still to create: the one chosen for this installation (the
 * App passes the account's user name and the workspace name), else the names of this computer.
 */
export const newPrincipalName = record => record.principalName ?? hostPrincipalName();

/** A chosen name never replaces the one a principal already has; say so instead. Null when they agree. */
export function principalNameNote(actual, chosen) {
  if (!chosen || actual === chosen) return null;
  return `This installation is already named ${actual}, so the chosen name ${chosen} was not used. The name is permanent; it and its identities were kept. For another name, remove Ours first with: ours-install remove. That deletes its identities and messages.`;
}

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
