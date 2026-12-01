const test=require('node:test'),assert=require('node:assert/strict');
const {normalizeNode}=require('../proxy-node.cjs');

test('optional null scalars are omitted without changing credentials, required fields or input',()=>{
 const raw={name:'relay',type:'hysteria2',server:null,port:443,password:'fixture',up:null,down:null,sni:null,
  'skip-cert-verify':false,custom:null};
 const normalized=normalizeNode(raw);
 assert.deepEqual(normalized,{name:'relay',type:'hysteria2',server:null,port:443,password:'fixture',
  'skip-cert-verify':false,custom:null});
 assert.equal(raw.up,null);
 assert.deepEqual(normalizeNode(normalized),normalized);
 for(const value of [0,false,'',200,'100 Mbps']){
  assert.deepEqual(normalizeNode({up:value,down:value,sni:value}),{up:value,down:value,sni:value});
 }
});
