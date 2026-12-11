export const OPTIONAL_COMPONENTS = ['telegram'];
export const OPTIONAL_CHOICES = [{ value: 'telegram', label: 'Telegram bridge — connect Telegram chats to Ours' }];
export function validateOptionalComponents(value) {
  if (!Array.isArray(value) || value.some(name => !OPTIONAL_COMPONENTS.includes(name)) || new Set(value).size !== value.length)
    throw new Error('Optional components must be telegram or none');
  return OPTIONAL_COMPONENTS.filter(name => value.includes(name));
}
export const selectedOptionalComponents = record => OPTIONAL_COMPONENTS.filter(name => record.services?.includes(name));
export const telegramEnabled = record => record.services === undefined || record.services.includes('telegram');
export function withOptionalComponents(record, selected) {
  const enabled = validateOptionalComponents(selected);
  const services = record.services.filter(name => !OPTIONAL_COMPONENTS.includes(name));
  services.splice(services.indexOf('daemon') + 1, 0, ...enabled);
  return { ...record, services };
}
// A fresh workspace enables every optional component unless --optional-components says otherwise;
// nothing is asked. An existing installation keeps its saved selection (change it with configure).
export const DEFAULT_OPTIONAL_COMPONENTS = Object.freeze([...OPTIONAL_COMPONENTS]);
export async function collectOptionalComponents(_effects, options, existing) {
  if (options.scope === 'client' || (options.product ?? existing?.product) === 'plugin-only') return;
  if (existing) { options.optionalComponents ??= selectedOptionalComponents(existing); return; }
  options.optionalComponents ??= [...DEFAULT_OPTIONAL_COMPONENTS];
}
export function retainOptionalComponents(options, record) {
  const selected = selectedOptionalComponents(record);
  if (options.optionalComponents !== undefined && JSON.stringify(validateOptionalComponents(options.optionalComponents)) !== JSON.stringify(selected))
    throw new Error('Optional components differ from this installation. Use ours-install configure to change them; update and repair keep the current selection.');
  return selected;
}
