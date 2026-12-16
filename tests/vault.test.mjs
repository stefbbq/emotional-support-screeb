import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BungieClient } from '../src/bungie.ts';
import { previewBatch, PreviewBlocked, stepBatch, summary, receipt } from '../src/batch.ts';
import { BatchRunner } from '../src/batch-runner.ts';
import { vaultBucket } from '../src/vault.ts';
import { equipBuild } from '../src/crafting.ts';

const kinetic=1498876634, energy=2465295065;
const member={membershipType:3,membershipId:'99'};
const build=(slot,...ids)=>({slot,itemIds:ids.map(String),sockets:[],overwrite:false});
function fixture(capacity=2,maxVault=20) {
  const db=new Map();
  const store={getPlan:async id=>structuredClone(db.get(id)),
    storePlan:async(id,value)=>db.set(id,structuredClone(value))};
  const item=(id,bucketHash=kinetic)=>({itemInstanceId:String(id),itemHash:id,bucketHash});
  const equipped=[{...item(1),transferStatus:1},item(100,energy)];
  const carried=[item(2)];
  const vault=Array.from({length:10},(_,i)=>item(i+10,vaultBucket));
  const other=[];
  const loadouts=Array.from({length:20},()=>({items:[],nameHash:0,iconHash:0,colorHash:0}));
  const state={characters:{data:{1:{characterId:'1',classType:1},2:{characterId:'2',classType:2}}},
    profileInventory:{data:{items:vault}},characterEquipment:{data:{1:{items:equipped},2:{items:[]}}},
    characterInventories:{data:{1:{items:carried},2:{items:other}}},characterLoadouts:{data:{1:{loadouts}}}};
  const actions=[];
  const bucket=id=>Number(id)>=100?energy:kinetic;
  const client=new class extends BungieClient {
    async definition(type,hash) {
      if(type==='DestinyInventoryBucketDefinition') return {itemCount:hash===vaultBucket?maxVault:capacity};
      return {itemType:3,inventory:{bucketTypeHash:bucket(hash)},displayProperties:{name:'Gear '+hash}};
    }
    async loadoutPresets(){return {loadoutNameHashes:[1,2,3],loadoutColorHashes:[4],loadoutIconHashes:[5]};}
    async request(path,body) {
      if(!body) return structuredClone(state);
      if(path.endsWith('/TransferItem/')) {
        const {itemId:id,transferToVault:out,characterId}=body;
        const inventory=characterId==='1'?carried:other;
        const from=out?inventory:vault, to=out?vault:inventory;
        const i=from.findIndex(x=>x.itemInstanceId===id);
        assert.ok(i>=0,'source must have item '+id);
        if(out) assert.ok(vault.length<maxVault,'vault full');
        else assert.ok(to.filter(x=>x.bucketHash===bucket(id)).length<capacity,'inventory full');
        actions.push((out?'vault ':'pull ')+id);
        const publish=()=>{const [moving]=from.splice(i,1);moving.bucketHash=out?vaultBucket:bucket(id);to.push(moving);};
        if(this.delay && out) {this.publish=publish;throw Error('lost transfer response');}
        publish();
        return;
      }
      if(path.endsWith('/EquipItems/')) {
        for(const id of body.itemIds){
          const i=carried.findIndex(x=>x.itemInstanceId===id);
          assert.ok(i>=0);
          const j=equipped.findIndex(x=>x.bucketHash===bucket(id));
          [carried[i],equipped[j]]=[equipped[j],carried[i]];
          carried[i].transferStatus=0;
        }
        return {equipResults:body.itemIds.map(itemInstanceId=>({itemInstanceId,equipStatus:1}))};
      }
      assert.ok(path.endsWith('/SnapshotLoadout/'));
      loadouts[body.loadoutIndex]={...body,items:structuredClone(equipped)};
      actions.push('save '+(body.loadoutIndex+1));
    }
  }();
  return {client,actions,carried,vault,equipped,other,loadouts,item,db,
    preview:(builds,keep)=>previewBatch(client,member,'1',builds,1,store,keep),
    step:async b=>{b.status='running';await stepBatch(b,client,store);}};
}

test('one free kinetic space supports ten builds with nine exact, approved vault moves',async()=>{
  const {preview,actions,step,carried,vault,loadouts}=fixture();
  const {batch,previews}=await preview(Array.from({length:10},(_,i)=>build(3+i,10+i)));
  assert.equal(summary(batch).vaultMoveCount,9);
  assert.equal(summary(batch).requiresVaultApproval,true);
  assert.deepEqual(previews[0].vaultMoves,[]);
  assert.equal(previews[1].vaultMoves[0].itemId,'1');
  assert.equal(previews[1].vaultMoves[0].incoming,'Gear 11');
  assert.deepEqual(previews[2].vaultMoves[0].savedSlots,[3]);
  assert.deepEqual(actions,[]);
  assert.equal(carried.length,1);
  batch.vaultApproved=true;
  for(let n=0;n<10;n++){
    await step(batch);
    assert.equal(batch.index,n+1,JSON.stringify(receipt(batch)));
    assert.equal(carried.length,2);
    assert.ok(loadouts[n+2].items.some(i=>i.itemInstanceId===String(n+10)));
  }
  assert.equal(vault.length,9);
  assert.equal(receipt(batch).vaulted.length,9);
  assert.equal(actions.filter(s=>s.startsWith('vault')).length,9);
  assert.equal(batch.status,'completed');
});

test('start needs approval of the pinned moves, and a changed plan cannot run',async()=>{
  const {client,preview,actions,step,db}=fixture(1);
  const {batch}=await preview([build(3,10)]);
  const storage={get:async k=>k==='buildQueue'?structuredClone(batch):undefined};
  const runner=new BatchRunner(storage,'',run=>run(),async()=>true,async()=>client);
  const tools=runner.tools(1,client,'demo',true);
  await assert.rejects(tools.control(batch.id,'start'),/approveVaultMoves/);
  batch.vaultApproved=true;
  db.get(batch.entries[0].id).vaultMoves[0].itemId='99';
  await step(batch);
  assert.equal(batch.status,'blocked');
  assert.deepEqual(actions,[]);
});

test('protect named items, favor gear not needed later and re-fetch when reuse is unavoidable',async()=>{
  const {preview,carried,item,step,actions}=fixture();
  carried.push(item(3));
  const builds=[build(3,10),build(4,2)];
  const {previews}=await preview(builds);
  assert.equal(previews[0].vaultMoves[0].itemId,'3');
  const protectedPlan=await preview(builds,['3']);
  assert.equal(protectedPlan.previews[0].vaultMoves[0].usedAgain,true);
  assert.equal(protectedPlan.previews[1].gear.find(i=>i.itemId==='2').from,'vault');
  protectedPlan.batch.vaultApproved=true;
  await step(protectedPlan.batch);
  await step(protectedPlan.batch);
  assert.equal(protectedPlan.batch.status,'completed');
  assert.deepEqual(actions,['vault 2','pull 10','save 3','vault 1','pull 2','save 4']);
});

test('a missing transfer response only polls, then resumes without another deposit',async()=>{
  const {preview,client,actions,step}=fixture(1);
  const {batch}=await preview([build(3,10)]);
  batch.vaultApproved=true;
  client.delay=true;
  await step(batch);
  await step(batch);
  assert.equal(batch.entries[0].status,'waiting');
  assert.deepEqual(actions,['vault 2']);
  client.publish();
  await step(batch);
  assert.equal(batch.status,'completed');
  assert.deepEqual(actions,['vault 2','pull 10','save 3']);
  assert.equal(receipt(batch).vaulted[0].itemId,'2');
});

test('full vault, protected item and non-transferable carry return actionable preview failures',async()=>{
  const full=fixture(1,10);
  await assert.rejects(full.preview([build(3,10)]),e=>e instanceof PreviewBlocked && /Free 1 more vault/.test(e.details.problems[0].reason));
  const {preview,carried,actions,client}=fixture(1);
  const direct=await equipBuild(client,member,'1',['10'],true);
  assert.equal(direct.problems[0].suggestion.itemId,'2');
  await assert.rejects(preview([build(3,10)],['2']),e=>e instanceof PreviewBlocked && /eligible/.test(e.details.problems[0].reason));
  carried[0].transferStatus=2;
  await assert.rejects(preview([build(3,10)]),PreviewBlocked);
  assert.deepEqual([...actions,...full.actions],[]);
});

test('vault headroom includes a cross-character hop, and a free withdrawal can fund it',async()=>{
  const {preview,actions,other,item,step,vault}=fixture(1,12);
  other.push(item(30));
  vault.push(item(101,vaultBucket));
  await assert.rejects(preview([build(3,30)]),e=>e instanceof PreviewBlocked && /Cross-character/.test(e.details.problems[0].reason));
  const {batch}=await preview([build(3,30,101)]);
  batch.vaultApproved=true;
  await step(batch);
  assert.deepEqual(actions,['pull 101','vault 2','vault 30','pull 30','save 3']);
  assert.equal(batch.status,'completed');
});

test('lock and location changes prevent silent substitutions',async()=>{
  for(const mode of ['lock','replace']){
    const {preview,step,actions,carried,item}=fixture(1);
    const {batch}=await preview([build(3,10)]);
    batch.vaultApproved=true;
    if(mode==='lock') carried[0].state=1;
    else carried[0]=item(9);
    await step(batch);
    assert.equal(batch.status,'blocked');
    assert.deepEqual(actions,[]);
  }
});

test('queue control approves the displayed moves once and resumes with the same permission',async()=>{
  const {client,preview,db,actions}=fixture(1);
  const {batch}=await preview([build(3,10)]);
  const rows=new Map([['buildQueue',batch]]);
  for(const [id,value] of db) rows.set('plan:1:'+id,value);
  let alarm=null;
  const storage={
    get:async key=>structuredClone(rows.get(key)),
    put:async (key,value)=>rows.set(key,structuredClone(value)),
    delete:async key=>{for(const k of Array.isArray(key)?key:[key]) rows.delete(k);},
    list:async ({prefix})=>new Map([...rows].filter(([key])=>key.startsWith(prefix))),
    transaction:async fn=>fn(storage),
    getAlarm:async()=>alarm,setAlarm:async v=>{alarm=v;},
  };
  const runner=new BatchRunner(storage,Buffer.alloc(32).toString('base64url'),run=>run(),async()=>true,async()=>client);
  const tools=runner.tools(1,client,'demo',true);
  const started=await tools.control(batch.id,'start',undefined,true);
  assert.equal(started.requiresVaultApproval,false);
  assert.equal((await tools.control(batch.id,'pause')).status,'paused');
  assert.equal((await tools.control(batch.id,'resume')).status,'running');
  rows.get('buildQueue').next=0;
  await runner.tick();
  assert.equal(rows.get('buildQueue').status,'completed',rows.get('buildQueue').reason);
  assert.deepEqual(actions,['vault 2','pull 10','save 3']);
  assert.equal((await tools.status(batch.id)).outcome.vaulted[0].itemId,'2');
});

test('a destination filled between execution and deposit cancels the move',async()=>{
  const {client,preview,step,loadouts,item,actions}=fixture(1);
  const {batch}=await preview([build(3,10)]);
  batch.vaultApproved=true;
  const request=client.request.bind(client);
  let reads=0;
  client.request=async(path,body)=>{
    if(!body && ++reads===2) loadouts[2].items=[item(30)];
    return request(path,body);
  };
  await step(batch);
  assert.equal(batch.status,'blocked');
  assert.match(batch.reason,/Destination changed/);
  assert.deepEqual(actions,[]);
});
