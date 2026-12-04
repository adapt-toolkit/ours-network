/** skopeo does not inherit Docker CLI context or DOCKER_HOST routing. */
export function skopeoDaemonArgs(direction, env = process.env) {
  if (!['src', 'dest'].includes(direction)) throw new Error('Invalid daemon transport direction');
  const host = env.DOCKER_HOST || 'unix:///var/run/docker.sock';
  if (!/^unix:\/\/\/[^\0\r\n]+$/.test(host)) throw new Error('Release tooling requires a Unix Docker daemon socket');
  return [`--${direction}-daemon-host`, host];
}
