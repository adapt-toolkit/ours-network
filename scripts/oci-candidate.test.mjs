import test from 'node:test';
import assert from 'node:assert/strict';
import {candidateManifest} from './oci-candidate.mjs';
const child={digest:'sha256:'+'a'.repeat(64),platform:{os:'linux',architecture:'amd64'}};
const attest={digest:'sha256:'+'b'.repeat(64),platform:{os:'unknown',architecture:'unknown'},annotations:{'vnd.docker.reference.type':'attestation-manifest','vnd.docker.reference.digest':child.digest}};
test('only the scanned child and its attestations can be promoted',()=>{
 assert.deepEqual(candidateManifest({manifests:[child,attest]}),{child:child.digest});
 for(const entries of [[child,child],[child,{...child,platform:{os:'linux',architecture:'arm64'}}],[child,{...attest,annotations:{}}],[]])
  assert.throws(()=>candidateManifest({manifests:entries}));
 assert.throws(()=>candidateManifest({config:{digest:'wrong'}}));
});
