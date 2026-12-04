/** Bind scanner children to the checked-out image source, including PR head checkouts. */
export function securityEnvironment(commit, checkout, env = process.env) {
  if (!/^[a-f0-9]{40}$/.test(commit ?? '') || checkout !== commit)
    throw new Error('Security revision must match the checked-out image plan commit');
  return { ...env, GITHUB_SHA: commit };
}
