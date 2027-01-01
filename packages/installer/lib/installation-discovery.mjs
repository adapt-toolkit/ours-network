import { basename, dirname, join } from 'node:path';
import { installationPaths, launchdLabelForStateDir, unitNameForStateDir, validateInstallation } from './plan.mjs';
import { readableProject } from './project-names.mjs';
import { InstallUsageError } from './target.mjs';

const LABELS = ['com.docker.compose.project', 'com.docker.compose.project.working_dir', 'network.ours.installation-root', 'network.ours.instance-id'];
const listFormat = LABELS.map(label => `{{.Label "${label}"}}`).join('\t');

// Names only the installer generates: a hash of the folder (older installations) or an update candidate.
// ours-workspace and ours-tools are ordinary words, so those also need the installer's runtime folder.
const installerProject = (project, workDir) => /^ours-(?:[0-9a-f]{16}|build[0-9a-f]{32})$/.test(project)
  || (readableProject(project) && basename(workDir) === 'runtime');

export async function outsideRoot(effects, { expectedInstanceId } = {}) {
  const daemon = installationPaths({ root: effects.home }).daemon;
  const service = effects.platform?.platform === 'darwin'
    ? join(effects.home, 'Library/LaunchAgents', `${launchdLabelForStateDir(daemon).label}.plist`)
    : join(effects.home, '.config/systemd/user', unitNameForStateDir(daemon).unit);
  if (effects.exists?.(service)) throw new InstallUsageError(`An Ours service from another folder is set up for your user (${service}). Re-run with --state-dir <its folder> to update it; nothing was changed.`);
  const roots = new Set(), unknown = new Set(), unavailable = [];
  for (const engine of ['docker', 'podman']) {
    let listed;
    try { listed = await effects.run(engine, ['ps', '-a', '--format', listFormat]); }
    catch (error) {
      if (error?.code === 'ENOENT') continue;
      // An installed engine that cannot be inspected could hide an installation: never assume there is none.
      const unavailableError = new InstallUsageError(`Could not check ${engine === 'docker' ? 'Docker' : 'Podman'} for an existing Ours installation. Start it (or fix access for your user) and retry, or re-run with --state-dir <folder>; nothing was changed.`);
      if (!expectedInstanceId) throw unavailableError;
      unavailable.push(unavailableError); continue;
    }
    for (const line of listed.stdout.split('\n')) {
      const [project = '', workDir = '', ownerRoot = '', ownerId = ''] = line.split('\t').map(value => value.trim());
      // Only Compose-created containers name a project folder; images inherit the project label alone.
      if (!/^ours-/.test(project) || !workDir) continue;
      const root = dirname(workDir), recordPath = join(root, 'installation.json');
      let record = null;
      try { record = validateInstallation(effects.readJson(recordPath), root); } catch { record = null; }
      if (record?.project === project && record.workDir === workDir) {
        if (!expectedInstanceId || record.instanceId === expectedInstanceId) roots.add(root);
      }
      // Other software may use the ours- prefix too. Refuse only with evidence of a damaged installation:
      // ownership labels, a name the installer generates, or an installation record that does not match.
      else if (ownerRoot || ownerId || installerProject(project, workDir) || record || effects.exists?.(recordPath)) unknown.add(project);
    }
  }
  if (!roots.size && unavailable.length) throw unavailable[0];
  if (unknown.size) throw new InstallUsageError(`Ours containers without a readable installation are on this computer (${[...unknown].join(', ')}). Re-run with --state-dir <its folder> to update it; nothing was changed.`);
  if (roots.size > 1) throw new InstallUsageError(`Several Ours installations are on this computer (${[...roots].join(', ')}). Choose one with --state-dir; nothing was changed.`);
  return roots.size ? { stateDir: [...roots][0] } : {};
}
