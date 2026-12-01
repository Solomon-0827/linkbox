const test=require('node:test'),assert=require('node:assert/strict'),os=require('node:os'),path=require('node:path'),fs=require('node:fs/promises');
const {Backend,isolatedConfig,matchClaudeConnections,EXPECTED}=require('../backend.cjs');
const {networkVerdict,ipv6Assessment,assessClaude}=require('../network-verdict.js');
const {Clash, ENTRY, EXIT}=require('../clash.cjs');
const ipComparison=require('../../fixtures/ip-comparison.json');
function fakeBackend(folder, Constructor=Backend) {
 const b=new Constructor(folder);
 b.clash=new Clash(()=>b.settings,script=>b.powershell(script),{
  endpoint:{}, transport:(_endpoint,...args)=>b.controller(...args),
 });
 return b;
}
function mockConfig(b, config = {proxies:[]}) {
 b.clash.config = async () => ({root:b.dataDir, config});
}

test('subscription requests advertise the running Mihomo version and safely fall back',async t=>{
 const https=require('node:https'),{EventEmitter}=require('node:events');
 const b=new Backend('unused'),headers=[];
 t.mock.method(https,'get',(_url,options,respond)=>{
  headers.push(options.headers);
  const req=new EventEmitter();
  req.destroy=error=>{if(error)req.emit('error',error);req.emit('close');};
  queueMicrotask(()=>{
   const response=new EventEmitter();response.statusCode=200;respond(response);
   response.emit('data',Buffer.from('fixture'));response.emit('end');req.emit('close');
  });
  return req;
 });
 b.clash.version=async()=>({version:'v1.19.33'});
 assert.equal(await b.textRequest('https://example.invalid',null,{subscription:true}),'fixture');
 assert.equal(headers.at(-1)['User-Agent'],'mihomo/1.19.33');
 b.clash.version=async()=>{throw Error('controller unavailable');};
 await b.textRequest('https://example.invalid',null,{subscription:true});
 assert.equal(headers.at(-1)['User-Agent'],'mihomo');
 b.clash.version=async()=>({version:'invalid\r\nInjected: header'});
 await b.textRequest('https://example.invalid',null,{subscription:true});
 assert.equal(headers.at(-1)['User-Agent'],'mihomo');
 await b.textRequest('https://example.invalid');
 assert.match(headers.at(-1)['User-Agent'],/^LinkBox\//);
});

test('isolated probes normalize optional nulls without editing the saved relay',()=>{
 const relay={name:'relay',type:'hysteria2',server:'example.invalid',port:443,up:null,down:null,sni:null};
 const config=isolatedConfig(relay,{name:EXIT,sni:null},12345,'fixture');
 for(const node of config.proxies)for(const key of ['up','down','sni'])assert.notEqual(node[key],null);
 assert.equal(relay.sni,null);
 assert.equal(config.proxies[1]['dialer-proxy'],'TEST_ENTRY');
});
test('Claude proxy exit checks compare parsed addresses',()=>{
 const rows=[{LocalPort:5000,LocalAddress:'127.0.0.1'}];
 const connections=[{metadata:{sourcePort:'5000',sourceIP:'127.0.0.1',host:'api.anthropic.com'},chains:['美国静态家宽']}];
 for(const {name,probe,expected,matches} of ipComparison){
  assert.equal(assessClaude(matchClaudeConnections(rows,connections),probe,expected).status,matches?'ok':'warn',name);
 }
});

test('Windows chain benchmark compares parsed exit addresses',async t=>{
 const {EventEmitter}=require('node:events'),net=require('node:net'),vm=require('node:vm');
 const folder=await fs.mkdtemp(path.join(os.tmpdir(),'linkbox-ip-probe-'));
 t.after(()=>fs.rm(folder,{recursive:true,force:true}));
 const pid=123;
 const context=vm.createContext({module:{exports:{}},structuredClone,performance,AbortController,setInterval,clearInterval,
  setTimeout:fn=>queueMicrotask(fn),
  require(name){
   if(name==='node:child_process')return {...require(name),spawn:()=>{
    const child=new EventEmitter();
    child.pid=pid;
    child.exitCode=null;
    child.kill=()=>queueMicrotask(()=>{child.exitCode=0;child.emit('exit');});
    return child;
   }};
   if(name==='node:net')return {...net,connect(){
    const socket=new EventEmitter();
    socket.setTimeout=()=>{};
    socket.destroy=()=>{};
    queueMicrotask(()=>socket.emit('connect'));
    return socket;
   }};
   return require(name.startsWith('./')?'../'+name.slice(2):name);
  },
 });
 vm.runInContext(await fs.readFile(require.resolve('../backend.cjs'),'utf8'),context);
 const b=fakeBackend(folder, context.module.exports.Backend);
 b.freePort=async()=>12345;
 b.powershell=async()=>String(pid);
 for(const {name,expected,probe,matches} of ipComparison){
  b.textRequest=async()=>`ip=${probe}`;
  const result=await b.testNode({}, {}, {name:'fixture'}, 'mock.exe', 'chain', new AbortController().signal,{expectedIP:expected});
  assert.equal(result.status,matches?'done':'failed',name);
  if(matches)assert.equal(result.samples[0].ip,probe,name);
 }
 await t.test('a first wrong exit stops chain requests',async()=>{
  const replies=['203.0.113.11',EXPECTED,EXPECTED];
  let requests=0;
  b.textRequest=async (_url,_port,{accept})=>{
   if(accept?.includes(204))return '';
   return `ip=${replies[requests++]}`;
  };
  const result=await b.testNode({}, {}, {name:'fixture'}, 'mock.exe', 'chain',
   new AbortController().signal,{expectedIP:EXPECTED});
  assert.equal(requests,1);
  assert.equal(result.status,'failed');
  assert.match(result.error,/出口不符：203\.0\.113\.11/);
 });
 await t.test('settings changed during probe setup apply to the next benchmark',async()=>{
  const nextIP='203.0.113.11';
  await fs.writeFile(path.join(folder,'node-policy.json'),JSON.stringify({selected_nodes:{fixture:['relay']}}));
  await b.init();
  b.settings={expectedIP:EXPECTED};
  mockConfig(b, {proxies:[{name:'美国静态家宽',server:EXPECTED,'dialer-proxy':'中转入口'}],
   'proxy-providers':{fixture:{payload:[{name:'relay'}]}}});
  b.clash.relayState=async()=>({mode:'global',entry:'relay',exit:'美国静态家宽',dialer:'中转入口',live:['relay']});
  b.controller=async()=>({});
  b.clash.corePath=async()=>'mock.exe';
  const started=Promise.withResolvers(),ready=Promise.withResolvers();
  b.network=async()=>{started.resolve();return ready.promise;};
  b.textRequest=async()=>`ip=${EXPECTED}`;

  const pending=b.benchmark();
  await Promise.race([started.promise,pending]);
  b.settings={expectedIP:nextIP};
  ready.resolve({name:'fixture'});
  const first=await pending;
  assert.equal(first.results.relay.status,'done');
  assert.equal(first.results.relay.samples.length,3);

  b.textRequest=async()=>`ip=${nextIP}`;
  const second=await b.benchmark();
  assert.equal(second.results.relay.status,'done');
  assert.equal(second.results.relay.samples.length,3);
 });
});

test('saved Windows exit addresses load verbatim and survive a settings save', async t=>{
 const folder=await fs.mkdtemp(path.join(os.tmpdir(),'linkbox-exit-settings-'));
 t.after(()=>fs.rm(folder,{recursive:true,force:true}));
 const file=path.join(folder,'settings.json');
 for(const expectedIP of [ipComparison[1].expected,'example.invalid']){
  await fs.writeFile(file,JSON.stringify({expectedIP}));
  const b=await fakeBackend(folder).init();
  mockConfig(b, {proxies:[{name:'美国静态家宽',server:'203.0.113.10','dialer-proxy':'中转入口'}]});
  b.clash.relayState=async()=>({live:[]});
  b.controller=async()=>({});
  assert.equal((await b.state()).expectedIP,expectedIP);
  await b.saveSettings({hourly:false});
  assert.equal(JSON.parse(await fs.readFile(file,'utf8')).expectedIP,expectedIP);
 }
});

test('a stale saved connection path fails at the configured path',async t=>{
 const folder=await fs.mkdtemp(path.join(os.tmpdir(),'linkbox-stale-path-'));
 t.after(()=>fs.rm(folder,{recursive:true,force:true}));
 const missing=path.join(folder,'missing');
 await fs.writeFile(path.join(folder,'settings.json'),JSON.stringify({configDir:missing,corePath:missing}));
 const b=await fakeBackend(folder).init();
 await assert.rejects(b.clash.config(),/未找到 Clash Verge 配置/);
 await assert.rejects(b.clash.corePath(),{code:'ENOENT',path:missing});
});

test('an unrelated settings save preserves saved connection paths',async t=>{
 const folder=await fs.mkdtemp(path.join(os.tmpdir(),'linkbox-saved-path-'));
 t.after(()=>fs.rm(folder,{recursive:true,force:true}));
 const file=path.join(folder,'settings.json');
 await fs.writeFile(file,JSON.stringify({configDir:{invalid:true},corePath:42}));
 const b=await fakeBackend(folder).init();
 const defaultConfig=process.platform==='win32'?folder:path.join(folder,'Library/Application Support');
 if(process.platform==='win32'){
  const appData=process.env.APPDATA;
  process.env.APPDATA=folder;
  t.after(()=>{if(appData===undefined)delete process.env.APPDATA;else process.env.APPDATA=appData;});
 }else t.mock.method(os,'homedir',()=>folder);
 const root=path.join(defaultConfig,'io.github.clash-verge-rev.clash-verge-rev');
 await fs.mkdir(root,{recursive:true});
 await fs.writeFile(path.join(root,'config.yaml'),'proxies: []');
 assert.deepEqual(await b.clash.config(),{root,file:path.join(root,'config.yaml'),config:{proxies:[]}});
 const autoCore=path.join(folder,'mock-core.exe');
 await fs.writeFile(autoCore,'test');
 b.powershell=async()=>JSON.stringify(autoCore);
 assert.equal(await b.clash.corePath(),process.platform==='darwin'?'/Applications/Clash Verge.app/Contents/MacOS/verge-mihomo':autoCore);
 await b.saveSettings({hourly:false});
 const saved=JSON.parse(await fs.readFile(file,'utf8'));
 assert.deepEqual(saved.configDir,{invalid:true});
 assert.equal(saved.corePath,42);
});
test('isolated configuration never enables live control, TUN or mutates inputs',()=>{const a={name:'入口',type:'ss',server:'example.invalid',port:1},b={name:'美国静态家宽',server:EXPECTED,'dialer-proxy':'中转入口'};const before=JSON.stringify([a,b]);for(const kind of ['chain','entrance']){const c=isolatedConfig(a,b,12345,'Wi-Fi',kind);assert.equal(c.tun.enable,false);assert.equal(c['allow-lan'],false);assert.equal(c['external-controller'],'');assert.equal(c['interface-name'],'Wi-Fi');assert.equal(c.proxies[0]['interface-name'],'Wi-Fi');assert.equal(c.profile['store-selected'],false);assert.equal(c.proxies.length,kind==='chain'?2:1);}assert.equal(JSON.stringify([a,b]),before);assert.throws(()=>isolatedConfig({...a,'dialer-proxy':'other'},b,1,'Wi-Fi'));});
test('IPv6 incomplete probes must never pass',()=>{assert.equal(ipv6Assessment([],[{connected:false},{connected:false}]).status,'ok');assert.equal(ipv6Assessment([],[{},{}]).status,'warn');assert.equal(ipv6Assessment([],[{connected:true},{connected:false}]).status,'warn');assert.equal(ipv6Assessment(['2001:db8::1'],[{connected:false},{connected:false}]).status,'warn');});
test('Claude connections require exact endpoint evidence and verified proxy exit',()=>{
 const rows=[{LocalPort:5000,LocalAddress:'127.0.0.1',OwningProcess:123}];
 const connection={metadata:{sourcePort:'5000',sourceIP:'127.0.0.1',host:'example.com'},chains:['美国静态家宽','GLOBAL']};
 const status=(rows,connections,probe=EXPECTED)=>assessClaude(matchClaudeConnections(rows,connections),probe,EXPECTED).status;
 assert.equal(status(rows,[connection]),'ok');
 assert.equal(status(rows,[connection],'203.0.113.11'),'warn');
 assert.equal(status([],[]),'warn');
 assert.equal(status(rows,[connection,connection]),'warn');
 assert.equal(status(rows,[{...connection,metadata:{...connection.metadata,sourceIP:'203.0.113.44'}}]),'warn');
 assert.equal(status(rows,[{...connection,chains:['DIRECT']}]),'bad');
});
test('switch validates stale state before writes and writes only entrance',async()=>{
 const b=fakeBackend('/tmp');
 const state={mode:'global',tun:true,entry:'a',exit:EXIT,dialer:ENTRY,live:['a','b'],
  switchable:['a','b'],entryOwners:{a:'a',b:'a'}};
 const wrote=[];
 b.state=async()=>state;
 b.controller=async(method,route,body)=>{wrote.push([method,route,body]);state.entry=body.name;};
 await assert.rejects(b.switchNode('b','stale'));
 assert.deepEqual(wrote,[]);
 await b.switchNode('b','a');
 assert.deepEqual(wrote,[['PUT','/proxies/'+encodeURIComponent(ENTRY),{name:'b'}]]);
});
test('failed benchmark start preserves display history and invalidates ranking', async t => {
 const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'linkbox-history-'));
 t.after(() => fs.rm(folder, {recursive:true, force:true}));
 const b = await fakeBackend(folder).init();
 const results = {relay:{owner:'a', chainDelay:10}}, finishedAt = '2026-11-20T00:00:00Z';
 mockConfig(b);
 b.state = async () => {throw Error('controller read failed');};
 for (const kind of ['chain', 'entrance']) {
  b.history = {results, finishedAt, latestResults:results};
  await assert.rejects(b.benchmark(kind), /controller read failed/);
  const reopened = await fakeBackend(folder).init();
  assert.deepEqual(reopened.history, {results, finishedAt, latestResults:{}});
 }
});
test('parallel benchmark is bounded and leaves live API read-only',async()=>{const dir=await fs.mkdtemp(path.join(os.tmpdir(),'linkbox-pool-'));try{const b=await fakeBackend(dir).init();mockConfig(b);const s={mode:'global',tun:true,entry:'a',exit:'美国静态家宽',dialer:'中转入口',nodes:Array.from({length:8},(_,i)=>({name:String(i)}))};b.state=async()=>s;b.network=async()=>({name:'Wi-Fi',addresses:['192.0.2.2']});b.loadNodes=async()=>({nodes:new Map(s.nodes.map(n=>[n.name,n])),exit:{}});b.clash.corePath=async()=>'mock.exe';b.controller=async()=>{throw Error('unexpected mutation')};let active=0,peak=0;b.testNode=async()=>{peak=Math.max(peak,++active);await new Promise(r=>setTimeout(r,10));active--;return {delay:100,status:'done',kind:'chain'}};const result=await b.benchmark();assert.equal(Object.keys(result.results).length,8);assert.equal(peak,5);assert.equal(active,0);assert.equal(s.entry,'a');assert.equal(b.busy,false)}finally{await fs.rm(dir,{recursive:true,force:true})}});
test('network changes discard results and do not switch nodes',async()=>{const dir=await fs.mkdtemp(path.join(os.tmpdir(),'linkbox-change-'));try{const b=await fakeBackend(dir).init();mockConfig(b);let changed=false;const s={mode:'global',entry:'a',exit:'美国静态家宽',dialer:'中转入口',nodes:[{name:'a'}]};b.state=async()=>s;b.network=async()=>({name:changed?'Ethernet':'Wi-Fi'});b.loadNodes=async()=>({nodes:new Map([['a',{}]]),exit:{}});b.clash.corePath=async()=>'mock';b.testNode=async()=>{changed=true;return {delay:123}};const r=await b.benchmark();assert.equal(Object.keys(r.results).length,0);assert.match(r.reason,/变化/);assert.equal(s.entry,'a')}finally{await fs.rm(dir,{recursive:true,force:true})}});
test('a cancelled benchmark never runs remaining nodes',async()=>{const dir=await fs.mkdtemp(path.join(os.tmpdir(),'linkbox-cancel-'));try{const b=await fakeBackend(dir).init();mockConfig(b);const s={mode:'global',entry:'a',exit:'美国静态家宽',dialer:'中转入口',nodes:Array.from({length:8},(_,i)=>({name:String(i)}))};b.state=async()=>s;b.network=async()=>({name:'Wi-Fi'});b.loadNodes=async()=>({nodes:new Map(s.nodes.map(n=>[n.name,n])),exit:{}});b.clash.corePath=async()=>'mock';let calls=0;b.testNode=async()=>{calls++;b.cancel();return {delay:123}};const r=await b.benchmark();assert.equal(Object.keys(r.results).length,0);assert.ok(calls<=5);assert.equal(b.busy,false);assert.equal(b.progress.running,false)}finally{await fs.rm(dir,{recursive:true,force:true})}});
test('network report uses the diagnostic deadline and records changes without mutations',async t=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'linkbox-check-'));
 t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 t.mock.method(os,'networkInterfaces',()=>({}));
 const b=fakeBackend(dir);
 let calls=0;
 b.state=async timeout=>{
  assert.equal(timeout,6000);
  return {mode:'global',tun:true,entry:++calls===1?'WiFi relay':'Ethernet relay',exit:EXIT,dialer:ENTRY,mixedPort:7897,expectedIP:EXPECTED};
 };
 b.trace=async()=>({ip:EXPECTED});
 b.ipv6Probe=async()=>({connected:false});
 b.powershell=async()=>JSON.stringify({connections:[]});
 b.controller=async (method,route,body,timeout)=>{
  assert.deepEqual([method,route,body,timeout],['GET','/connections',undefined,6000]);
  return {connections:[]};
 };
 const report=await b.networkCheck();
 assert.equal(report.stable,false);
 assert.equal(report.proxy.ip,EXPECTED);
 const {cards,nativeAssessments}=networkVerdict({native:report,browser:{},finishedAt:'fixture time'});
 assert.equal(cards[0].title,'检查期间网络变化');
 assert.equal(nativeAssessments.claude.status,'warn');
 assert.deepEqual(await fs.readdir(dir),[]);
});
test('network report uses the expected IP from before its probes',async t=>{
 const folder=await fs.mkdtemp(path.join(os.tmpdir(),'linkbox-check-exit-'));
 t.after(()=>fs.rm(folder,{recursive:true,force:true}));
 t.mock.method(os,'networkInterfaces',()=>({}));
 const b=await fakeBackend(folder).init(),nextIP='203.0.113.11';
 b.settings={expectedIP:EXPECTED};
 mockConfig(b, {proxies:[]});
 b.clash.relayState=async()=>({mode:'global',entry:'relay',live:['relay'],mixedPort:7897});
 b.ipv6Probe=async()=>({connected:false});
 b.controller=async method=>{assert.equal(method,'GET');return {connections:[]};};
 b.powershell=async()=>JSON.stringify({connections:[]});
 const started=Promise.withResolvers(),probe=Promise.withResolvers();
 b.trace=async()=>{started.resolve();return probe.promise;};

 const pending=b.networkCheck();
 await Promise.race([started.promise,pending]);
 b.settings={expectedIP:nextIP};
 probe.resolve({ip:EXPECTED});
 const first=await pending;
 assert.equal(first.stable,true);
 assert.equal(first.expected,EXPECTED);
 assert.equal(first.proxy.ip,first.expected);
 assert.equal(first.tun.ip,first.expected);

 b.trace=async()=>({ip:nextIP});
 const second=await b.networkCheck();
 assert.equal(second.stable,true);
 assert.equal(second.expected,nextIP);
});
test('isolated probes retain provider DNS and never enable TUN',()=>{const policy={'+.example.invalid':['https://dns.example.invalid/dns-query']};const c=isolatedConfig({name:'a'},{name:'b'},12345,'Wi-Fi','chain',policy);assert.deepEqual(c.dns['proxy-server-nameserver-policy'],policy);assert.equal(c.tun.enable,false)});

test('dynamic benchmark limits concurrency and only an opted-in scheduled run changes the relay',async t=>{
 const folder=await fs.mkdtemp(path.join(os.tmpdir(),'linkbox-auto-'));t.after(()=>fs.rm(folder,{recursive:true,force:true}));
 const b=await fakeBackend(folder).init(),names=['current','entrance','chain','failed'];let entry='current',active=0,peak=0,writes=[];
 const profiles=path.join(folder,'profiles.yaml');
 await fs.writeFile(path.join(folder,'clash-verge.yaml'),'proxies: []');
 const originalProfiles='current: active\nitems: [{uid: active}]';
 await fs.writeFile(profiles,originalProfiles);
 b.settings.configDir=folder;
 b.state=async()=>({mode:'global',tun:true,entry,exit:'美国静态家宽',dialer:'中转入口',nodes:names.map(name=>({name,providerId:'a'})),live:names,switchable:names,entryOwners:Object.fromEntries(names.map(name=>[name,'a']))});
 b.network=async()=>({interface:'Wi-Fi'});b.loadNodes=async()=>({nodes:new Map(names.map(name=>[name,{name}])),exit:{}});b.clash.corePath=async()=>'/mock';
 b.controller=async(method,route,body)=>{writes.push([method,route,body.name]);entry=body.name};
 b.testNode=async node=>{active++;peak=Math.max(peak,active);await new Promise(resolve=>setTimeout(resolve,8));active--;
  const [entranceDelay,delay]={current:[200,400],entrance:[80,260],chain:[90,190],failed:[5,null]}[node.name];return {delay,entranceDelay,status:delay?'done':'failed',kind:'chain'};};
 await Promise.all([b.saveSettings({interval:15,concurrency:2}),b.saveSettings({autoRelay:true,metric:'entrance'})]);
 const restarted=await fakeBackend(folder).init();assert.deepEqual(restarted.settings,{configDir:folder,interval:15,concurrency:2,autoRelay:true,metric:'entrance'});
 await b.benchmark();assert.equal(peak,2);assert.equal(writes.length,0);
 await b.benchmark('chain',()=>false);assert.equal(writes.length,0);
 const run=await b.benchmark('chain',()=>true);assert.equal(run.switchedTo,'entrance');assert.deepEqual(writes,[['PUT','/proxies/'+encodeURIComponent('中转入口'),'entrance']]);
 await b.saveSettings({metric:'chain'});const next=await b.benchmark('chain',()=>true);assert.equal(next.switchedTo,'chain');
 entry='current';const scheduled=b.benchmark('chain',()=>true);await b.saveSettings({autoRelay:false});
 await assert.rejects(fs.access(path.join(folder,'backups')), {code:'ENOENT'});
 assert.equal(await fs.readFile(profiles,'utf8'),originalProfiles);
 assert.equal((await scheduled).switchedTo,undefined);assert.equal(writes.length,2);
 await b.saveSettings({autoRelay:true});const testNode=b.testNode;b.testNode=async(...args)=>{b.cancel();return testNode(...args)};
 assert.equal((await b.benchmark('chain',()=>true)).switchedTo,undefined);assert.equal(writes.length,2);
});

test('automatic relay checks settings commits and fresh subscription definitions before writing',async t=>{
 const folder=await fs.mkdtemp(path.join(os.tmpdir(),'linkbox-auto-race-'));t.after(()=>fs.rm(folder,{recursive:true,force:true}));
 const b=await fakeBackend(folder).init(),names=['current','candidate'];let endpoint='tested.invalid',loaded=0,writes=0;
 b.state=async()=>({mode:'global',tun:true,entry:'current',exit:'美国静态家宽',dialer:'中转入口',nodes:names.map(name=>({name,providerId:'a'})),live:names,switchable:names,entryOwners:Object.fromEntries(names.map(name=>[name,'a']))});
 mockConfig(b);
 b.network=async()=>({name:'Wi-Fi'});b.loadNodes=async()=>{loaded++;return {nodes:new Map(names.map(name=>[name,{name,server:endpoint}])),exit:{}}};b.clash.corePath=async()=>'/mock';
 b.controller=async()=>{writes++;};const result=node=>({delay:node.name==='current'?200:50,entranceDelay:50,kind:'chain'});
 await b.saveSettings({autoRelay:true});
 b.testNode=async node=>{endpoint='replacement.invalid';return result(node);};
 assert.equal((await b.benchmark('chain',()=>true)).switchedTo,undefined);assert.equal(loaded,2);assert.equal(writes,0);
 let releaseSave,beginSave,releaseTests,beginTests;
 const saveGate=new Promise(resolve=>releaseSave=resolve),saveStarted=new Promise(resolve=>beginSave=resolve);
 const testsGate=new Promise(resolve=>releaseTests=resolve),testsStarted=new Promise(resolve=>beginTests=resolve);
 const rename=fs.rename;const stub=t.mock.method(fs,'rename',async(from,to)=>{if(to===path.join(folder,'settings.json')){beginSave();await saveGate;}return rename(from,to);});
 b.testNode=async node=>{beginTests();await testsGate;return result(node);};
 const saving=b.saveSettings({autoRelay:false});await saveStarted;
 const running=b.benchmark('chain',()=>true);await testsStarted;releaseSave();await saving;releaseTests();
 assert.equal((await running).switchedTo,undefined);assert.equal(b.settings.autoRelay,false);assert.equal(writes,0);stub.mock.restore();
});

test('automatic benchmark keeps worker and pre-switch reads in order',async t=>{
 const folder=await fs.mkdtemp(path.join(os.tmpdir(),'linkbox-auto-order-'));
 t.after(()=>fs.rm(folder,{recursive:true,force:true}));
 const b=await fakeBackend(folder).init(),names=['current','fast'],calls=[];
 let entry='current';
 b.settings={autoRelay:true,concurrency:1};
 b.clash.corePath=async()=>'/mock';
 b.state=async()=>{
  calls.push('state');
  return {mode:'global',tun:true,entry,exit:EXIT,dialer:ENTRY,live:names,switchable:names,
   nodes:names.map(name=>({name,providerId:'fixture'})),entryOwners:{current:'fixture',fast:'fixture'}};
 };
 b.network=async()=>{calls.push('network');return {name:'fixture'};};
 b.loadNodes=async()=>{calls.push('routing');return {nodes:new Map(names.map(name=>[name,{name}])),exit:{}};};
 b.testNode=async node=>{calls.push(node.name);return {delay:node.name==='current'?200:80};};
 b.controller=async(method,route,body)=>{
  assert.equal(method,'PUT');assert.equal(route,'/proxies/'+encodeURIComponent(ENTRY));
  calls.push('switch');entry=body.name;
 };
 const result=await b.benchmark('chain',()=>{calls.push('authorize');return true;});
 assert.equal(result.switchedTo,'fast');
 assert.deepEqual(calls,['state','network','routing','current','state','network','fast','state','network',
  'authorize','network','state','authorize','routing','authorize','switch','state']);
});

test('automatic benchmark does not switch after Clash changes to rule mode',async t=>{
 const folder=await fs.mkdtemp(path.join(os.tmpdir(),'linkbox-auto-mode-'));
 t.after(()=>fs.rm(folder,{recursive:true,force:true}));
 const b=await fakeBackend(folder).init();
 const names=['current','fast'];
 const nodes=names.map(name=>({name,providerId:'fixture'}));
 let mode='global';
 b.settings={autoRelay:true,concurrency:2};
 b.state=async()=>({mode,tun:true,entry:'current',exit:EXIT,dialer:ENTRY,live:names,
  switchable:names,nodes,entryOwners:{current:'fixture',fast:'fixture'}});
 b.network=async()=>({name:'fixture'});
 b.loadNodes=async()=>({nodes:new Map(nodes.map(node=>[node.name,node])),exit:{}});
 b.clash.corePath=async()=>'/mock';
 b.testNode=async node=>({delay:node.name==='current'?200:80});
 b.controller=async(method,route)=>assert.fail(`Unexpected controller request: ${method} ${route}`);

 const result=await b.benchmark('chain',()=>{
  assert.deepEqual(b.progress.active,[]);
  assert.equal(b.progress.completed,names.length);
  mode='rule';
  return true;
 });
 assert.equal(mode,'rule');
 assert.equal(result.reason,'');
 assert.equal(result.latestResults.current.chainDelay,200);
 assert.equal(result.latestResults.fast.chainDelay,80);
 assert.equal(result.switchedTo,undefined);
});

test('benchmark waits for a deferred worker after another post-probe read rejects', async t => {
 const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'linkbox-worker-'));
 t.after(()=>fs.rm(folder,{recursive:true,force:true}));
 const b = await fakeBackend(folder).init(), names = ['current', 'deferred', 'queued'];
 b.settings.concurrency = 2;
 const state = {mode:'global',tun:true,entry:'current',exit:'美国静态家宽',dialer:'中转入口',nodes:names.map(name=>({name}))};
 let reads = 0;
 mockConfig(b);
 b.state = async () => {
  if(++reads === 1) return state;
  throw Error('post-probe state unavailable');
 };
 b.network = async () => ({name:'Wi-Fi'});
 b.loadNodes = async () => ({nodes:new Map(names.map(name=>[name,{name}])),exit:{}});
 b.clash.corePath = async () => '/mock';
 const deferred = Promise.withResolvers(), aborted = Promise.withResolvers(), started = Promise.withResolvers();
 const calls = [];
 b.testNode = async (node, _exit, _network, _core, _kind, signal) => {
  calls.push(node.name);
  if(node.name === 'deferred'){
   signal.addEventListener('abort', aborted.resolve, {once:true});
   started.resolve();
   await deferred.promise;
  }else{
   await started.promise;
  }
  return {delay:100};
 };
 const run = b.benchmark();
 const rejected = assert.rejects(run, /post-probe state unavailable/);
 try{
  await aborted.promise;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(b.busy,true);
  assert.equal(b.progress.running,true);
  assert.deepEqual(b.progress.active,['deferred']);
  await assert.rejects(b.benchmark(), /已有操作/);
 }finally{
  deferred.resolve();
 }
 await rejected;
 assert.deepEqual(calls,['current','deferred']);
 assert.equal(b.busy,false);
 assert.equal(b.progress.running,false);
});

test('benchmark loads duplicate credentials only from the selected owner and includes the current baseline', async t => {
 const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'linkbox-owner-'));
 t.after(()=>fs.rm(folder,{recursive:true,force:true}));
 const b = await fakeBackend(folder).init(), ENTRY = '中转入口', EXIT = '美国静态家宽';
 const node = server => ({name:'same',server});
 const providers = {};
 await fs.mkdir(path.join(folder,'providers/linkbox'), {recursive:true});
 for (const owner of ['a','b']) {
  const cache = `providers/linkbox/${owner}.yaml`;
  providers[owner] = {path:cache};
  await fs.writeFile(path.join(folder,cache), JSON.stringify({proxies:[node(owner+'.example.invalid')]}));
 }
 const config = {proxies:[node('local.example.invalid'),{name:EXIT,server:'203.0.113.10','dialer-proxy':ENTRY}],
  'proxy-providers':providers,
  'proxy-groups':[{name:ENTRY,use:['a','b']}]};
 mockConfig(b, config);
 b.controller = async (method,route) => {
  assert.equal(method,'GET');
  if(route==='/configs')return {mode:'global'};
  if(route==='/proxies')return {proxies:{
   GLOBAL:{now:EXIT},[ENTRY]:{now:'same',all:['same','outside']},[EXIT]:{'dialer-proxy':ENTRY},
  }};
  return {providers:{a:{proxies:[node('a.example.invalid')]},b:{proxies:[node('b.example.invalid')]}}};
 };
 for(const owner of ['a','b']){
  await fs.writeFile(path.join(folder,'node-policy.json'),JSON.stringify({selected_nodes:{[owner]:['same','selected']}}));
  const {nodes} = await b.loadNodes();
  assert.equal(nodes.get('same').server, owner+'.example.invalid');
  const state = await b.state();
  assert.deepEqual(state.nodes.map(n=>[n.name,n.providerId]),[['same',owner],['selected',owner]]);
  assert.deepEqual(state.switchable,['same']);
  assert.equal(state.entryOwners.same,owner);
 }
});

test('benchmark handles a malformed provider cache per relay', async t => {
 const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'linkbox-malformed-cache-'));
 t.after(()=>fs.rm(folder,{recursive:true,force:true}));
 const {ENTRY, EXIT} = require('../backend.cjs');
 const b = await fakeBackend(folder).init();
 b.settings.configDir = folder;
 await fs.mkdir(path.join(folder,'providers/linkbox'), {recursive:true});
 await fs.writeFile(path.join(folder,'clash-verge.yaml'),JSON.stringify({
  proxies:[{name:EXIT,server:'203.0.113.10','dialer-proxy':ENTRY}],
  'proxy-providers':{a:{path:'providers/linkbox/a.yaml'},b:{path:'providers/linkbox/b.yaml'}},
  'proxy-groups':[{name:ENTRY,use:['a']},{name:'secondary',use:['b']}],
 }));
 await fs.writeFile(path.join(folder,'providers/linkbox/a.yaml'),'proxies: [{name: healthy, server: example.invalid}]');
 await fs.writeFile(path.join(folder,'providers/linkbox/b.yaml'),'proxies: [');
 b.clash.relayState = async () => ({mode:'global',exit:EXIT,dialer:ENTRY,entry:'healthy',live:['healthy']});
 b.controller = async () => ({});
 b.network = async () => ({name:'fixture'});
 b.clash.corePath = async () => 'fixture';
 const probes = [];
 b.testNode = async node => {probes.push(node.name);return {delay:100,status:'done'};};
 for (const selection of [{a:['healthy']},{a:['healthy'],b:['broken']}]) {
  await fs.writeFile(path.join(folder,'node-policy.json'),JSON.stringify({selected_nodes:selection}));
  const {results} = await b.benchmark();
  assert.equal(results.healthy.delay,100);
  if (selection.b) {
   assert.equal(results.broken.status,'failed');
   assert.match(results.broken.error,/订阅缓存缺少该节点/);
  } else assert.deepEqual(Object.keys(results),['healthy']);
 }
 assert.deepEqual(probes,['healthy','healthy']);
});

for (const automatic of [false, true]) for (const changedAfterPut of [false, true]) {
 test(`${automatic ? 'automatic' : 'manual'} switch checks that the selected target is live ${changedAfterPut ? 'after' : 'before'} PUT`, async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'linkbox-switch-owner-'));
  t.after(() => fs.rm(folder, {recursive:true, force:true}));
  const {ENTRY, EXIT} = require('../backend.cjs');
  const b = await fakeBackend(folder).init();
  b.settings.autoRelay = true;
  await fs.writeFile(path.join(folder, 'node-policy.json'), JSON.stringify({selected_nodes:{a:['current','same']}}));
  const current = {name:'current',server:'current.invalid'}, same = {name:'same',server:'a.invalid'};
  const exit = {name:EXIT,server:'203.0.113.10','dialer-proxy':ENTRY};
  mockConfig(b, {proxies:[exit], 'proxy-providers':{a:{payload:[current,same]}},
   'proxy-groups':[{name:ENTRY,use:['a']}]});
  b.network = async () => ({interface:'Wi-Fi'});
  b.clash.corePath = async () => '/mock';
  b.testNode = async node => ({delay: node.name === 'current' ? 400 : 100});
  let entry = 'current';
  let live = changedAfterPut ? ['current','same'] : ['current','external'];
  const writes = [];
  b.controller = async (method, route, body) => {
   if(method === 'PUT'){
    writes.push(body.name);entry = body.name;live = ['current','external'];return;
   }
   if(route === '/configs') return {mode:'global'};
   if(route === '/proxies') return {proxies:{
    GLOBAL:{now:EXIT}, [ENTRY]:{now:entry,all:live}, [EXIT]:{'dialer-proxy':ENTRY},
    secondary:{all:['same'],now:'same'},
   }};
   return {providers:{a:{proxies:[current,same]}}};
  };
  const run = automatic ? () => b.benchmark('chain', () => true) : () => b.switchNode('same','current');
  if (automatic && !changedAfterPut) assert.equal((await run()).switchedTo,undefined);
  else await assert.rejects(run, changedAfterPut ? /待核对/ : /节点状态已变化/);
  assert.deepEqual(writes, changedAfterPut ? ['same'] : []);
 });
}

for (const automatic of [false, true]) for (const wrongGroup of [false, true]) test(
 `${automatic ? 'automatic' : 'manual'} switch ${wrongGroup ? 'accepts identical ENTRY names from another live provider' : 'ignores a duplicate loaded by another group'}`, async t => {
 const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'linkbox-switch-group-'));
 t.after(() => fs.rm(folder, {recursive:true, force:true}));
 const {ENTRY, EXIT} = require('../backend.cjs');
 const b = await fakeBackend(folder).init();
 b.settings.autoRelay = true;
 await fs.writeFile(path.join(folder, 'node-policy.json'), JSON.stringify({selected_nodes:{a:['current','same']}}));
 const current = {name:'current',server:'current.invalid'}, same = {name:'same',server:'a.invalid'};
 const exit = {name:EXIT,server:'203.0.113.10','dialer-proxy':ENTRY};
 const config = {proxies:[exit], 'proxy-providers':{a:{payload:[current,same]}},
  'proxy-groups':[{name:ENTRY,use:['a']},{name:'secondary',use:[wrongGroup?'a':'b']}]};
 mockConfig(b, config);
 b.network = async () => ({interface:'fixture'});
 b.clash.corePath = async () => '/mock';
 b.testNode = async node => ({delay:node.name === 'current' ? 400 : 100});
 let entry = 'current', live = ['same','current','unrelated'];
 b.controller = async (method, route, body) => {
  if (method === 'PUT') {entry = body.name;live = ['current','same','different'];return;}
  if (route === '/configs') return {mode:'global'};
  if (route === '/proxies') return {proxies:{
   GLOBAL:{now:EXIT},[ENTRY]:{now:entry,all:live},[EXIT]:{'dialer-proxy':ENTRY},
   secondary:{now:'same',all:['same']},
  }};
  return {providers:{a:{proxies:[current,same]},b:{
   proxies:[...(wrongGroup?[current]:[]),{name:'same',server:'b.invalid'}]}}};
 };
 if (automatic) assert.equal((await b.benchmark('chain', () => true)).switchedTo, 'same');
 else assert.equal((await b.switchNode('same','current')).entry, 'same');
 assert.equal(entry, 'same');
});
