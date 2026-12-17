import test from 'node:test';
import assert from 'node:assert/strict';
import { previewBatch, stepBatch } from '../src/application/queue/batch.ts';
import { account, member, buckets } from './support/account.mjs';
import { energyReport } from '../src/application/planning/energy.ts';
import { simulator } from './support/bungie.mjs';

function fakeTime(t) {
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-10T00:00:00Z')});
  const tick=ms=>t.mock.timers.tick(ms);
  t.mock.method(globalThis,'setTimeout',(fn,ms)=>{ tick(ms); fn(); });
  return tick;
}

function scenario(tick, data, seed, options) {
  const sim=simulator(data,seed,tick,options);
  const db=new Map();
  let serial=0;
  const store={
    getPlan:async id=>structuredClone(db.get(id)),
    storePlan:async(id,v)=>db.set(id,structuredClone(v)),
    recentPlans:async()=>structuredClone([...db.values()]),
  };
  async function run(first,count,afterApproval) {
    const builds=Array.from({length:count},(_,i)=>data.build(i+first));
    let {batch}=await previewBatch(sim.connect(),member,'1',builds,1,store,[],{now:Date.now,id:()=>String(++serial)});
    batch.status='running';
    batch.vaultApproved=true;
    afterApproval?.(sim);
    for (let step=0;step<100*count && batch.status==='running';step++) {
      tick(Math.max(1,batch.next-Date.now()));
      await stepBatch(batch,sim.connect(),store);
      batch=structuredClone(batch);
    }
    if (afterApproval) return batch;
    assert.equal(batch.status,'completed',JSON.stringify({reason:batch.reason,index:batch.index,events:sim.events,
      actions:sim.commits.slice(-8).map(c=>c.action)}));
    for (const {slot,itemIds,sockets} of builds) {
      const saved=data.state.slots['1'][slot-1].items;
      assert.equal(saved.length,9);
      for (const id of itemIds) assert.ok(saved.some(i=>i.itemInstanceId===id),'Wrong copy saved in slot '+slot);
      for (const s of sockets) assert.equal(saved.find(i=>i.itemInstanceId===s.itemId).plugItemHashes[s.socketIndex],s.plugHash);
      assert.equal(sim.commits.filter(c=>c.action==='SnapshotLoadout' && c.body.loadoutIndex===slot-1).length,1);
    }
    sim.checkFaults();
    return batch;
  }
  return {run,sim,store};
}

const seeds=Number(process.env.SCREEB_SEEDS??32), start=Number(process.env.SCREEB_SEED??1);
assert.ok(Number.isSafeInteger(seeds) && seeds>0 && Number.isSafeInteger(start) && start>0);
test('seeded queue restarts, lag and dropped acknowledgements ('+seeds+' scenarios)',async t=>{
  const tick=fakeTime(t);
  for (let seed=start;seed<start+seeds;seed++) {
    const faults=['TransferItem','EquipItems','InsertSocketPlugFree','SnapshotLoadout',''][seed%5];
    const events=[...(faults?['lost:'+faults]:[]),...(seed%2?['throttle']:[]),
      ...(seed%3?['read-error']:[]),...(seed%4?['regress']:[]),...(seed%3===0 && faults!=='EquipItems'?['partial']:[])];
    try {
      const {run,sim}=scenario(tick,account(),seed,{faults:events});
      await run(1,1);
      for (const action of ['TransferItem','InsertSocketPlugFree','EquipItems'])
        assert.equal(sim.commits.filter(c=>c.action===action).length,action==='EquipItems' && events.includes('partial')?2:1,action);
      if (events.includes('partial')) assert.equal(sim.commits.filter(c=>c.action==='EquipItems')[1].body.itemIds.length,1);
    } catch(e) {
      throw Error('SCREEB_SEED='+seed+' SCREEB_SEEDS=1 '+e.message,{cause:e});
    }
  }
});

test('external inventory fill after approval requires a new decision before any write',async t=>{
  const tick=fakeTime(t), data=account();
  const {run,sim}=scenario(tick,data,101,{});
  const b=await run(1,1,s=>{
    s.external(x=>{for(let i=0;i<9;i++) data.add(0,x.carried['1']);});
    tick(10000);
  });
  assert.equal(b.status,'blocked');
  assert.equal(sim.commits.length,0);
  assert.ok(b.entries[0].proposedMoves?.length);
});

test('veteran with a partial grid, duplicate rolls, full bags and near-full vault saves two ten-build collections',async t=>{
  const tick=fakeTime(t), data=account({veteran:true,full:true,occupied:[1,2,16]});
  assert.equal(data.state.vault.length,1297);
  assert.equal(data.state.carried['1'].filter(i=>i.bucketHash===buckets[0]).length,9);
  assert.ok(new Set(data.targets.map(id=>data.state.plugs[id][0])).size>1);
  const armor=data.state.carried['1'].filter(i=>i.bucketHash===buckets[3]);
  const generations=new Set();
  for (const {itemInstanceId:id} of armor) {
    const info=energyReport(data.details[id].instance.data.energy,[{plugHash:data.state.plugs[id][0]}],[{cost:11,delta:11}]);
    assert.equal(info.shortBy,1);
    generations.add(info.generation);
  }
  assert.deepEqual(generations,new Set(['Armor 2.0','Armor 3.0']));
  const {run,sim}=scenario(tick,data,421,{faults:['partial','regress','throttle','lost:SnapshotLoadout']});
  await run(1,10);
  const saved=structuredClone(data.state.slots['1'].slice(0,10));
  tick(10000);
  await run(11,10);
  assert.deepEqual(data.state.slots['1'].slice(0,10),saved);
  assert.equal(sim.commits.filter(c=>c.action==='SnapshotLoadout').length,20);
});

test('a locked subclass choice is rejected during preview without mutating equipment',async t=>{
  const tick=fakeTime(t), data=account(), {sim}=scenario(tick,data,9,{});
  const build=data.build(1);
  build.sockets[0].plugHash=502;
  await assert.rejects(previewBatch(sim.connect(),member,'1',[build],1,{recentPlans:async()=>[]}),
    e=>/locked|unavailable|insert|disabled|selectable|unlocked/i.test(e.message+JSON.stringify(e)));
  assert.equal(sim.commits.length,0);
});

test('extended save replica lag pauses, then reconciles on resume without repeating the save',async t=>{
  const tick=fakeTime(t), data=account();
  const {run,sim,store}=scenario(tick,data,3001,{maxLag:0});
  // All complete readback views lag, including the equipment cross-checks.
  for(const key of ['200,206','200,206,205','200,206,205,300','200,206,205,305'])
    sim.replicas.set('profile:'+key,360000);
  const batch=await run(1,1,()=>{});
  assert.equal(batch.status,'paused');
  assert.ok(batch.entries[0].writes.save);
  assert.equal(batch.index,0);
  tick(370000);
  batch.status='running';
  const op=await store.getPlan(batch.entries[0].id);
  op.reconcileDirect=true;
  await store.storePlan(batch.entries[0].id,op);
  await stepBatch(batch,sim.connect(),store);
  assert.equal(batch.status,'completed');
  assert.equal(sim.commits.filter(c=>c.action==='SnapshotLoadout').length,1);
});

test('a 140-second old readback recovers automatically without repeating the snapshot',async t=>{
  const tick=fakeTime(t), data=account();
  const {run,sim}=scenario(tick,data,3001,{maxLag:0});
  for(const key of ['200,206','200,206,205','200,206,205,300','200,206,205,305'])
    sim.replicas.set('profile:'+key,140000);
  const batch=await run(1,1,()=>{});
  assert.equal(batch.status,'completed',batch.reason);
  assert.equal(batch.index,1);
  assert.equal(sim.commits.filter(c=>c.action==='SnapshotLoadout').length,1);
});
