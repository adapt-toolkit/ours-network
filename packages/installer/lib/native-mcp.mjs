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
  const starts = [];
  // An example inside a multiline string/array is user data, not a registration.
  if (!removeTomlTables(source, () => false, () => false, (line, offset) => { if (line === START) starts.push(offset); })) throw conflict(registration.path);
  const matches = starts.flatMap(offset => registration.values.filter(v => typeof v === 'string' && source.startsWith(v, offset)).map(value => ({ offset, value })));
  if (matches.length > 1) throw conflict(registration.path);
  const match = matches[0];
  // A field added after the end comment still belongs to the last TOML table.
  // Removing the block must not silently move that field into another table.
  if (!removeTomlTables(source, () => false, (parts, offset) => parts[0] === 'mcp_servers' && (parts.length === 1 || parts[1] === 'ours-fleet')
    && !(match && offset >= match.offset && offset < match.offset + match.value.length))) throw conflict(registration.path);
  const rest = match ? source.slice(0, match.offset) + source.slice(match.offset + match.value.length) : source;
  const scan = removeTomlTables(rest, parts => parts[0] === 'mcp_servers' && parts[1] === 'ours-fleet',
    parts => parts[0] === 'mcp_servers' && (parts.length === 1 || parts[1] === 'ours-fleet'));
  // Inline root tables and dotted assignments cannot safely be rewritten as a generated table.
  if (!scan || scan.removed.length) throw conflict(registration.path);
  return rest;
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
