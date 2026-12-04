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
export async function collectOptionalComponents(effects, options, existing) {
  if (options.scope === 'client' || (options.product ?? existing?.product) === 'plugin-only') return;
  if (existing) { options.optionalComponents ??= selectedOptionalComponents(existing); return; }
  if (options.optionalComponents !== undefined) return;
  effects.out('Optional components. Select only integrations you use; Space toggles a choice, Enter continues. You can change these later with ours-install configure.');
  options.optionalComponents = validateOptionalComponents(await effects.multiselect('Which optional components should be enabled?', OPTIONAL_CHOICES, []));
}
export function retainOptionalComponents(options, record) {
  const selected = selectedOptionalComponents(record);
  if (options.optionalComponents !== undefined && JSON.stringify(validateOptionalComponents(options.optionalComponents)) !== JSON.stringify(selected))
    throw new Error('Optional components differ from this installation. Use ours-install configure to change them; update and repair keep the current selection.');
  return selected;
}
