import { dirname, join } from 'node:path';
import { installationPaths, launchdLabelForStateDir, unitNameForStateDir, validateInstallation } from './plan.mjs';
import { InstallUsageError } from './target.mjs';

export async function outsideRoot(effects, { expectedInstanceId } = {}) {
  const daemon = installationPaths({ root: effects.home }).daemon;
  const service = effects.platform?.platform === 'darwin'
    ? join(effects.home, 'Library/LaunchAgents', `${launchdLabelForStateDir(daemon).label}.plist`)
    : join(effects.home, '.config/systemd/user', unitNameForStateDir(daemon).unit);
  if (effects.exists?.(service)) throw new InstallUsageError(`An Ours service from another folder is set up for your user (${service}). Re-run with --state-dir <its folder> to update it; nothing was changed.`);
  const roots = new Set(), unknown = new Set(), unavailable = [];
  for (const engine of ['docker', 'podman']) {
    let listed;
    try { listed = await effects.run(engine, ['ps', '-a', '--format', '{{.Label "com.docker.compose.project"}}\t{{.Label "com.docker.compose.project.working_dir"}}']); }
    catch (error) {
      if (error?.code === 'ENOENT') continue;
      // An installed engine that cannot be inspected could hide an installation: never assume there is none.
      const unavailableError = new InstallUsageError(`Could not check ${engine === 'docker' ? 'Docker' : 'Podman'} for an existing Ours installation. Start it (or fix access for your user) and retry, or re-run with --state-dir <folder>; nothing was changed.`);
      if (!expectedInstanceId) throw unavailableError;
      unavailable.push(unavailableError); continue;
    }
    for (const line of listed.stdout.split('\n')) {
      const [project = '', workDir = ''] = line.trim().split('\t');
      // Only Compose-created containers name a project folder; images inherit the project label alone.
      if (!/^ours-/.test(project) || !workDir) continue;
      const root = dirname(workDir);
      let record = null;
      try { record = validateInstallation(effects.readJson(join(root, 'installation.json')), root); } catch { record = null; }
      if (record?.project === project && record.workDir === workDir) {
        if (!expectedInstanceId || record.instanceId === expectedInstanceId) roots.add(root);
      }
      else unknown.add(project);
    }
  }
  if (!roots.size && unavailable.length) throw unavailable[0];
  if (unknown.size) throw new InstallUsageError(`Ours containers without a readable installation are on this computer (${[...unknown].join(', ')}). Re-run with --state-dir <its folder> to update it; nothing was changed.`);
  if (roots.size > 1) throw new InstallUsageError(`Several Ours installations are on this computer (${[...roots].join(', ')}). Choose one with --state-dir; nothing was changed.`);
  return roots.size ? { stateDir: [...roots][0] } : {};
}
