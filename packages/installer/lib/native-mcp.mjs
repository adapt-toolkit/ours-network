import { join, isAbsolute, basename } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { parse, modify, applyEdits } from 'jsonc-parser';
import { removeTomlTables } from './removal-plan.mjs';

const START = '# >>> ours.network native Fleet MCP';
const END = '# <<< ours.network native Fleet MCP';
export const nativeMcpRecordPath = home => join(home, '.ours-client-install', 'native-mcp.json');
const conflict = path => new Error(`Native Fleet MCP registration in ${path} is not an unchanged installer-owned entry; it was retained. Resolve the ours-fleet entry, then run setup again.`);
export function readNativeMcpText(effects, path) {
  const stat = effects.stat?.(path);
  if (stat && stat.type !== 'file') throw new Error(`Native MCP file ${path} is not a regular file; it was retained.`);
  return effects.readText(path);
}
function json(text) {
  const errors = [];
  const value = parse(text, errors);
  if (errors.length || !value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid native MCP configuration; existing files were retained.');
  return value;
}
function validValue(registration, value) {
  try {
    let server = value;
    if (registration.harness === 'codex') {
      const lines = value.split('\n');
      if (![8, 9].includes(lines.length) || lines[0] !== START || lines[1] !== '[mcp_servers.ours-fleet]' || lines[4] !== '[mcp_servers.ours-fleet.env]' || lines.at(-2) !== END || lines.at(-1) !== '') return false;
      if (!lines[2].startsWith('command = ') || !lines[3].startsWith('args = ') || !lines[5].startsWith('OURS_CONFIG = ') || (lines.length === 9 && !lines[6].startsWith('OURS_MCP_CONFIG = '))) return false;
      server = { type: 'stdio', command: JSON.parse(lines[2].slice(10)), args: JSON.parse(lines[3].slice(7)), env: { OURS_CONFIG: JSON.parse(lines[5].slice(14)), ...(lines.length === 9 ? { OURS_MCP_CONFIG: JSON.parse(lines[6].slice(18)) } : {}) } };
    }
    return server?.type === 'stdio' && isAbsolute(server.command) && Array.isArray(server.args) && server.args.length === 3 && isAbsolute(server.args[0]) && server.args[1] === 'participation' && server.args[2] === 'mcp'
      && server.env?.OURS_CONFIG === registration.profile && Object.keys(server).every(k => ['type', 'command', 'args', 'env'].includes(k))
      && Object.keys(server.env).every(k => ['OURS_CONFIG', 'OURS_MCP_CONFIG'].includes(k));
  } catch { return false; }
}
export function readNativeMcpRecord(text) {
  if (text === null) return { version: 1, registrations: [] };
  const record = json(text);
  if (record.version !== 1 || !Array.isArray(record.registrations) || record.registrations.some(r =>
    !['claude', 'codex'].includes(r.harness) || !isAbsolute(r.path ?? '') || basename(r.path) !== (r.harness === 'claude' ? '.claude.json' : 'config.toml') || !isAbsolute(r.profile ?? '') || !Array.isArray(r.values) || !r.values.length || r.values.some(v => !validValue(r, v))))
    throw new Error('Invalid native MCP ownership record; existing registrations were retained.');
  return record;
}
export function nativeMcpPaths(home, env = {}) {
  return {
    claude: env.CLAUDE_CONFIG_DIR ? join(env.CLAUDE_CONFIG_DIR, '.claude.json') : join(home, '.claude.json'),
    codex: join(env.CODEX_HOME || join(home, '.codex'), 'config.toml'),
  };
}
export function nativeMcpValue(harness, fleetEntry, profile, env = {}) {
  if (![fleetEntry, profile].every(isAbsolute) || [fleetEntry, profile, process.execPath].some(x => /[\r\n\0]/.test(x))) throw new Error('Native MCP setup requires absolute, single-line executable and profile paths.');
  const server = { type: 'stdio', command: process.execPath, args: [fleetEntry, 'participation', 'mcp'], env: { OURS_CONFIG: profile, ...(env.OURS_MCP_CONFIG ? { OURS_MCP_CONFIG: env.OURS_MCP_CONFIG } : {}) } };
  if (harness === 'claude') return server;
  return `${START}\n[mcp_servers.ours-fleet]\ncommand = ${JSON.stringify(server.command)}\nargs = ${JSON.stringify(server.args)}\n[mcp_servers.ours-fleet.env]\n${Object.entries(server.env).map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join('\n')}\n${END}\n`;
}
// Marker comments are not TOML boundaries: Codex may insert another table before
// the closing comment. Scope ownership to the Fleet tables, not that whole span.
function codexMcpTables(source) {
  const headers = [], markers = [];
  let lineOffset = 0, owned = false;
  const fleet = parts => parts[0] === 'mcp_servers' && parts[1] === 'ours-fleet';
  const scan = removeTomlTables(source, parts => {
    owned = fleet(parts);
    headers.push({ start: lineOffset, owned });
    return false;
  }, parts => (parts[0] === 'mcp_servers' && parts.length === 1) || (fleet(parts) && !owned),
  (line, offset) => {
    lineOffset = offset;
    if (line === START || line === END) markers.push({ start: offset, end: Math.min(source.length, offset + line.length + 1) });
  });
  if (!scan) return null;
  const tables = headers.flatMap((header,i) => header.owned ? [{start:header.start,end:headers[i+1]?.start ?? source.length}] : []);
  const withoutMarkers = range => {
    let text = source.slice(range.start,range.end);
    for (const marker of markers.filter(m=>m.start>=range.start && m.end<=range.end).reverse())
      text = text.slice(0,marker.start-range.start) + text.slice(marker.end-range.start);
    return text.trim();
  };
  return { tables, markers, values:tables.map(withoutMarkers) };
}
// Used both when updating and when removing: never delete a modified/manual entry.
export function removeNativeMcp(text, registration) {
  if (registration.harness === 'claude') {
    const config = json(text ?? '{}');
    if (config.mcpServers !== undefined && (!config.mcpServers || typeof config.mcpServers !== 'object' || Array.isArray(config.mcpServers))) throw conflict(registration.path);
    const current = config.mcpServers?.['ours-fleet'];
    if (current === undefined) return text ?? '{}';
    if (!registration.values.some(v => equal(v, current))) throw conflict(registration.path);
    return applyEdits(text, modify(text, ['mcpServers', 'ours-fleet'], undefined, {}));
  }
  const source = text ?? '';
  const current = codexMcpTables(source);
  if (!current) throw conflict(registration.path);
  if (!current.tables.length) return source;
  if (!registration.values.some(value => equal(codexMcpTables(value)?.values,current.values))) throw conflict(registration.path);
  // Remove only the proven tables and our own comment lines. Marketplace and
  // other tables retain their original bytes, even inside old marker comments.
  const ranges = [...current.tables,...current.markers].sort((a,b)=>a.start-b.start);
  let rest = '', end = 0;
  for (const range of ranges) {
    if (range.start > end) rest += source.slice(end,range.start);
    end = Math.max(end,range.end);
  }
  return rest + source.slice(end);
}
export function planNativeMcp(text, old, registration) {
  const absent = { ...registration, values: [] };
  if (old && old.profile !== registration.profile) throw conflict(registration.path);
  const retained = removeNativeMcp(text, old ?? absent);
  if (registration.harness === 'claude') {
    return applyEdits(retained, modify(retained, ['mcpServers', 'ours-fleet'], registration.values[0], { formattingOptions: { insertSpaces: true, tabSize: 2 } }));
  }
  return retained + (retained.endsWith('\n') || !retained ? '' : '\n') + registration.values[0];
}
export function prepareNativeMcp(effects, { selected, fleetEntry, configPath }) {
  const recordPath = nativeMcpRecordPath(effects.home);
  let record = readNativeMcpRecord(readNativeMcpText(effects, recordPath));
  const paths = nativeMcpPaths(effects.home, effects.env);
  const plans = selected.map(harness => {
    const registration = { harness, path: paths[harness], profile: configPath, values: [nativeMcpValue(harness, fleetEntry, configPath, effects.env)] };
    const old = record.registrations.find(r => r.harness === harness && r.path === registration.path);
    planNativeMcp(readNativeMcpText(effects, registration.path), old, registration);
    return registration;
  });
  return () => {
    // Plugin setup may have changed these files since preflight. Re-read all of
    // them before any write, preserving unrelated additions and rejecting new conflicts.
    record = readNativeMcpRecord(readNativeMcpText(effects, recordPath));
    const current = plans.map(registration => {
      const old = record.registrations.find(r => r.harness === registration.harness && r.path === registration.path);
      return { registration, old, text: planNativeMcp(readNativeMcpText(effects, registration.path), old, registration) };
    });
    for (const { registration, text, old } of current) {
      const others = record.registrations.filter(r => !(r.harness === registration.harness && r.path === registration.path));
      // Retain both generations across interruption between recording intent and writing configuration.
      const intent = { ...registration, values: [...new Set([...(old?.values ?? []), ...registration.values])] };
      record.registrations = [...others, intent];
      effects.writeJson(recordPath, JSON.stringify(record, null, 2) + '\n');
      if (effects.readText(registration.path) === null) effects.writeJson(registration.path, text);
      else effects.writeText(registration.path, text);
      record.registrations = [...others, registration];
      effects.writeJson(recordPath, JSON.stringify(record, null, 2) + '\n');
    }
  };
}
