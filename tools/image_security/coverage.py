"""Required Ours OS/npm inventory; no Atlas-specific suppressions."""
import json
import subprocess
from collections import Counter
from advisories import string

def target_summary(result):
    cls, target, kind = (result.get(key) for key in ("Class", "Target", "Type"))
    if cls not in ("os-pkgs", "lang-pkgs") or not string(target) or not string(kind):
        raise ValueError("invalid Trivy result target")
    packages = result.get("Packages")
    if not isinstance(packages, list) or not packages or not all(isinstance(p, dict) for p in packages):
        raise ValueError("missing or invalid Trivy package inventory")
    named, anonymous = [], []
    for package in packages:
        if string(package.get("Name")) and string(package.get("Version")):
            named.append(package)
        else:
            anonymous.append(package)
    ids = {p["ID"] for p in named if string(p.get("ID"))}
    if not named or any(not (cls == "lang-pkgs" and kind == "cargo" and p.get("AnalyzedBy") == "cargo"
            and p.get("Name") in (None, "") and p.get("Version") in (None, "") and string(p.get("ID"))
            and p["ID"] not in ids and p.get("Relationship") == "root"
            and isinstance(p.get("DependsOn"), list) and p["DependsOn"]
            and all(string(dep) and dep in ids for dep in p["DependsOn"])) for p in anonymous):
        raise ValueError("incomplete Trivy package inventory")
    scope = "OS packages" if cls == "os-pkgs" else "source metadata" if kind == "cargo" else "library metadata"
    return {"class": cls, "target": target, "type": kind, "scope": scope,
            "package_count": len(named), "metadata_row_count": len(anonymous),
            "analyzers": dict(Counter(p["AnalyzedBy"] if string(p.get("AnalyzedBy")) else "unspecified"
                                      for p in named))}


PLATFORMS = {f"{target}-{role}": {"linux/amd64"}
             for target in ("runtime", "maintenance") for role in ("server", "daemon")}


def collect_coverage(producer, candidate, report, reports, *, archive_bound=True):
    result = {"errors": [], "findings": [], "applicability": {}, "limitations": [
        "Package metadata scanning does not prove complete coverage of static/native linkage; "
        "ADAPT/native addon supplier composition requires separate upstream evidence."]}
    if candidate.get("platform") not in PLATFORMS.get(producer, set()):
        result["errors"].append("Unknown Ours producer or unsupported platform")
    if not archive_bound:
        result["errors"].append("Candidate archive is not bound")
    rows = (report or {}).get("Results", [])
    if not any(r.get("Class") == "os-pkgs" and r.get("Packages") for r in rows):
        result["errors"].append("Missing OS inventory")
    npm = [p for r in rows if r.get("Type") in ("npm", "node-pkg") for p in r.get("Packages", [])]
    names = {p.get("Name") for p in npm}
    required = {"@ours.network/sdk", "@ours.network/cli", "@ours.network/daemon"}
    if producer.endswith("-server"):
        required |= {"@ours.network/tg-connector", "@ours.network/cowork", "@ours.network/messenger-server"}
    if not required <= names:
        result["errors"].append("Missing required installed npm inventory: " + ", ".join(sorted(required - names)))
    if archive_bound:
        try:
            raw = subprocess.check_output([
                'docker','run','--rm','--platform',candidate['platform'],'--network','none',
                '--read-only','--cap-drop','ALL','--security-opt','no-new-privileges:true',
                '--user','1000:1000','--entrypoint','node',candidate['id'],'-e', INVENTORY], timeout=120)
            inventory = json.loads(raw)
            if not inventory.get('node') or not inventory.get('nodeSha256') or not inventory.get('native'):
                raise ValueError('Missing Node/native runtime inventory')
            if producer.startswith('maintenance-') and not any('/opt/ours/docker/node_modules/' in item.get('path','') for item in inventory['native']):
                raise ValueError('Missing maintenance native dependency inventory')
            (reports / 'runtime-inventory.json').write_text(json.dumps(inventory, indent=2)+'\n')
        except (KeyError, ValueError, OSError, subprocess.SubprocessError) as error:
            result['errors'].append('Runtime inventory failed: '+str(error))
    return result


INVENTORY = r"""
const fs=require('fs'),path=require('path'),crypto=require('crypto');
const hash=p=>crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const native=[];
function walk(p){for(const e of fs.readdirSync(p,{withFileTypes:true})){
 const f=path.join(p,e.name);if(e.isDirectory())walk(f);
 else if(e.isFile()&&e.name.endsWith('.node'))native.push({path:f,sha256:hash(f),bytes:fs.statSync(f).size});
}}
walk('/opt/ours/node_modules');
if(fs.existsSync('/opt/ours/docker/node_modules'))walk('/opt/ours/docker/node_modules');
console.log(JSON.stringify({node:process.versions.node,nodeSha256:hash(process.execPath),native}));
"""
