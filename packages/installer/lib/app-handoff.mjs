// The end of an App-guided setup: the person continues in the Ours App, not in this terminal.
//
// --return-to-app carries the App's public entry URL (its origin plus account base path, e.g.
// https://example.com/ or https://example.com/nightly/) for display only. It is never fetched,
// stored or combined with a grant; anything that could carry a secret (credentials, query,
// fragment) is refused rather than printed.
import { box } from './ui.mjs';

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

export function appReturnUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('--return-to-app requires the App URL, e.g. https://example.com/'); }
  if (!(url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK.has(url.hostname))))
    throw new Error('--return-to-app requires an https App URL (http only on this computer)');
  if (url.username || url.password || url.search || url.hash || value.includes('?') || value.includes('#'))
    throw new Error('--return-to-app takes the App address only, without credentials, query or fragment');
  if (!url.pathname.endsWith('/') || url.pathname.includes('//'))
    throw new Error('--return-to-app must be the App entry address ending in /, e.g. https://example.com/ or https://example.com/nightly/');
  return url.href;
}

/** The final, framed instruction of an App-guided run; printed only after setup succeeded. */
export function appHandoff({ operation, url }) {
  const done = operation === 'update' ? 'Ours is updated on this computer.' : 'Ours is installed on this computer.';
  const lines = url ? [
    done,
    '',
    'Next: go back to the Ours App tab where you started,',
    'or open this address and choose Finish setup:',
    '',
    `  ${url}`,
  ] : [
    done,
    '',
    'Next: go back to the Ours App tab where you copied',
    'this command and finish setting up this workspace.',
  ];
  return `\n${box(lines, 'BACK TO THE APP')}\n`;
}
