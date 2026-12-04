/** Require exactly the scanned platform plus its BuildKit attestations. */
export function candidateManifest(manifest, platform='linux/amd64') {
  if(!manifest.manifests) {
    if(!/^sha256:[a-f0-9]{64}$/.test(manifest.config?.digest??''))throw Error('Missing OCI config');
    return {config:manifest.config.digest};
  }
  const [os,architecture]=platform.split('/');
  const real=manifest.manifests.filter(m=>m.platform?.os===os&&m.platform?.architecture===architecture&&!m.platform.variant);
  if(real.length!==1)throw Error('Expected exactly one scanned platform');
  const child=real[0];
  if(!/^sha256:[a-f0-9]{64}$/.test(child.digest??''))throw Error('Invalid platform digest');
  for(const entry of manifest.manifests){
    if(entry===child)continue;
    if(entry.platform?.os!=='unknown'||entry.platform?.architecture!=='unknown'||
      entry.annotations?.['vnd.docker.reference.type']!=='attestation-manifest'||
      entry.annotations?.['vnd.docker.reference.digest']!==child.digest)
      throw Error('OCI index contains an unscanned sibling');
  }
  return {child:child.digest};
}
