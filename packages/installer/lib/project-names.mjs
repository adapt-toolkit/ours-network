import { inspectObjects, runContainer } from './container-engine.mjs';

export const readableProject = name => /^ours-(?:workspace|tools)(?:-[2-9][0-9]*|-1[0-9]+)?$/.test(name ?? '');
export const projectLabels = record => ({
  'network.ours.installation-root': record.root,
  'network.ours.instance-id': record.instanceId,
});
export const ownsProjectResource = (value, record) => {
  const labels = value.Config?.Labels ?? value.Labels ?? {};
  return Object.entries(projectLabels(record)).every(([key, value]) => labels[key] === value);
};

// The engine answers with these fields only. Full descriptions of unrelated containers can add
// up to megabytes, and nothing else in them says whose an object is.
const OWNERSHIP_LABELS = ['com.docker.compose.project', 'network.ours.installation-root', 'network.ours.instance-id'];
const ownershipFormat = kind => {
  const labels = kind === 'container' ? '.Config.Labels' : '.Labels';
  return `[${['{{json .Name}}', ...OWNERSHIP_LABELS.map(name => `{{json (index ${labels} "${name}")}}`)].join(',')}]`;
};

// Inspect stopped containers and unused volumes/networks too: names alone are not ownership.
export async function selectProjectName(effects, record) {
  const inventory = [];
  for (const [kind, list] of [['container', ['ps', '-aq']], ['volume', ['volume', 'ls', '-q']], ['network', ['network', 'ls', '-q']]]) {
    const ids = (await runContainer(effects, record, list)).stdout.trim().split(/\s+/).filter(Boolean);
    for (const [Name, ...values] of await inspectObjects(effects, record, kind, ids, { format: ownershipFormat(kind) }))
      inventory.push({ Name, Labels: Object.fromEntries(OWNERSHIP_LABELS.map((label, i) => [label, values[i]])) });
  }
  const base = record.product === 'plugin-only' ? 'ours-tools' : 'ours-workspace';
  const resources = project => inventory.filter(value => {
    const name = (value.Name ?? '').replace(/^\//, '');
    return value.Labels['com.docker.compose.project'] === project || name === project
      || name.startsWith(`${project}_`) || new RegExp(`^${project}-(?:daemon|cowork|messenger|telegram|gateway|state-operation)-`).test(name);
  });
  // Reuse a previous claim even if a lower-numbered foreign project has disappeared.
  const owned = inventory.filter(value => ownsProjectResource(value, record))
    .map(value => value.Labels['com.docker.compose.project'])
    .filter(name => readableProject(name) && (name === base || name.startsWith(`${base}-`)));
  for (const name of new Set(owned)) {
    if (resources(name).every(value => ownsProjectResource(value, record))) return name;
    throw new Error(`Installation project ${name} contains foreign resources`);
  }
  for (let index = 1; index < 10000; index++) {
    const name = index === 1 ? base : `${base}-${index}`;
    if (resources(name).length) continue;
    // Reserve the namespace before creating Compose resources.
    const labels = { ...projectLabels(record), 'com.docker.compose.project': name, 'com.docker.compose.network': 'ours' };
    await runContainer(effects, record, ['network', 'create', ...Object.entries(labels).flatMap(([k, v]) => ['--label', `${k}=${v}`]), `${name}_ours`]);
    return name;
  }
  throw new Error('No free Ours project name found');
}
