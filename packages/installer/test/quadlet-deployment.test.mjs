import test from 'node:test';
import assert from 'node:assert/strict';
import { renderQuadletDeployment } from '../lib/quadlet-deployment.mjs';

const record = { project: 'ours-workspace-2', root: '/home/me/ours', workDir: '/home/me/ours/runtime', instanceId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', services: ['daemon','gateway'] };
const imageId = 'sha256:' + 'a'.repeat(64);
const service = {
 image: 'localhost/ours-runtime:2.4.1-server', platform: 'linux/amd64', restart: 'unless-stopped', user: '1000:1000',
 init: true, read_only: true, cap_drop: ['ALL'], security_opt: ['no-new-privileges:true'],
 networks: {ours: null}, tmpfs: ['/tmp:rw,nosuid,nodev,noexec,size=64m,mode=1777'], stop_grace_period: '30s',
 environment: {HOME:'/tmp', EXAMPLE:'line\n$$literal %literal "quote" \\backslash'},
 volumes: [{type:'volume',source:'server-storage',target:'/data',read_only:true,volume:{nocopy:true,subpath:'state/daemon'}}],
 command:null, entrypoint:null, healthcheck:{test:['CMD','node','/health.js'],interval:'5s',timeout:'4s',start_period:'30s',retries:12},
};
const config = { services: {
 daemon: {...service, healthcheck:{...service.healthcheck,start_period:'1200s'}},
 telegram: {...service},
 gateway: {...service, image:'nginx:1.28', volumes:[], user:'101:101', init:false, entrypoint:['/bin/sh','-ec','echo "$$variable"\nexit 0'], ports:[{mode:'ingress',host_ip:'127.0.0.1',target:8080,published:'3050',protocol:'tcp'}]},
}, volumes:{'server-storage':{name:'ours-workspace-2_server-storage'}}, networks:{ours:{name:'ours-workspace-2_ours',driver:'bridge',ipam:{}}}};
const ids = {'localhost/ours-runtime:2.4.1-server':imageId,'nginx:1.28':'sha256:'+'b'.repeat(64)};

test('render only selected services, preserve immutable image/mount and runtime options', () => {
 const units = renderQuadletDeployment(record, config, ids);
 assert.deepEqual(Object.keys(units), ['daemon', 'gateway']);
 const d = units.daemon.container;
 assert.match(d,/Image=sha256:a{64}/);
 assert.match(d,/ContainerName=ours-workspace-2-daemon-1/);
 assert.match(d,/Network=ours-workspace-2_ours/);
 assert.match(d,/NetworkAlias=daemon/);
 assert.match(d,/Mount=type=volume,source=ours-workspace-2_server-storage,target=\/data,subpath=state\/daemon,ro/);
 assert.match(d,/ReadOnly=true/);
 assert.match(d,/User=1000\nGroup=1000/);
 assert.match(d,/RunInit=true/);
 assert.match(d,/DropCapability=ALL/);
 assert.match(d,/NoNewPrivileges=true/);
 assert.match(d,/Notify=healthy/);
 assert.match(d,/HealthStartPeriod=1200s/);
 assert.match(d,/TimeoutStartSec=1320s/);
 assert.match(units.gateway.container,/HealthStartPeriod=30s/);
 assert.match(units.gateway.container,/TimeoutStartSec=240s/);
 assert.match(d,/Restart=always/);
 assert.match(d,/--rm=false/);
 assert.match(d,/--replace=false/);
 assert.match(d,/network\.ours\.instance-id/);
 assert.doesNotMatch(d,/WantedBy|--restart/);
 assert.match(units.gateway.container,/PublishPort=127\.0\.0\.1:3050:8080\/tcp/);
 assert.match(units.gateway.container,/--entrypoint/);
 assert.ok(d.includes('line\\n$$literal %%literal'));
 assert.ok(!d.includes('line\n$literal'));
});
test('unrecognized settings or unbound images fail closed before rendering', () => {
 for(const change of [{privileged:true},{network_mode:'host'},{volumes:[{type:'bind',source:'/etc',target:'/data'}]},{ports:[{host_ip:'0.0.0.0',published:'3050',target:80}]}]){
  assert.throws(()=>renderQuadletDeployment(record,{...config,services:{...config.services,daemon:{...service,...change}}},ids));
 }
 assert.throws(()=>renderQuadletDeployment(record,config,{}),/image/i);
 assert.throws(()=>renderQuadletDeployment(record,{...config,volumes:{'server-storage':{name:'foreign'}}},ids),/volume/i);
});

test('renderer rejects injected service keys and control characters in a unit argument', () => {
 assert.throws(()=>renderQuadletDeployment(record,{...config,services:{...config.services,daemon:{...service,environment:{BAD:'value\u0000'}}}},ids),/unsafe unit/);
 assert.throws(()=>renderQuadletDeployment(record,{...config,services:{...config.services,daemon:{...service,depends_on:{gateway:{condition:'service_healthy',required:true}}}}},ids),/dependency/);
});

test('Compose normalized compound and fractional durations render with correct stop seconds',()=>{
 const resolved=structuredClone(config);
 Object.assign(resolved.services.daemon.healthcheck,{start_period:'20m0s',interval:'1m5s',timeout:'500ms'});
 resolved.services.daemon.stop_grace_period='1m0.5s';
 const d=renderQuadletDeployment(record,resolved,ids).daemon;
 assert.match(d.container,/HealthStartPeriod=20m0s/);
 assert.match(d.container,/HealthInterval=1m5s/);
 assert.match(d.container,/HealthTimeout=500ms/);
 assert.match(d.container,/TimeoutStartSec=1320s/);
 assert.match(d.container,/TimeoutStopSec=81s/);
 assert.equal(d.stopTimeout,61);
 assert.ok(d.container.includes('"--stop-timeout" "61"'));
});
test('malformed or nonpositive Compose durations are refused',()=>{
 for(const value of ['20m0s garbage','20m\n0s','-1s','0s','1e3s','Infinitys','9'.repeat(310)+'h']) {
  const resolved=structuredClone(config);resolved.services.daemon.healthcheck.timeout=value;
  assert.throws(()=>renderQuadletDeployment(record,resolved,ids),/healthcheck/);
 }
});

test('normalized daemon start period alone preserves the established startup deadline',()=>{
 const resolved=structuredClone(config);resolved.services.daemon.healthcheck.start_period='20m0s';
 const d=renderQuadletDeployment(record,resolved,ids).daemon;
 assert.match(d.container,/HealthStartPeriod=20m0s/);
 assert.match(d.container,/TimeoutStartSec=1320s/);
 assert.equal(d.stopTimeout,30);
});
