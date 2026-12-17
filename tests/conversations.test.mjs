import test from 'node:test';
import assert from 'node:assert/strict';
import { cases, grade, messages } from './support/conversations.mjs';

for (const scenario of cases) {
  const [name,user,outcome]=scenario;
  test('conversation contract: '+name,()=>{
    const prompt=messages(scenario);
    assert.equal(prompt.at(-1).content,user);
    const reply={
      plan:'I’ll preview your 20 Hunter builds in groups of 10 for approval.',
      approve:'I’ll move Demo Pulse to the vault and continue.',
      pause:'I’ll leave it paused.',
      verify:'I’ll check whether the save was confirmed.',
    }[name] ?? outcome.message+' '+outcome.decision.question;
    const calls={
      plan:[{name:'get_characters',arguments:{}}],
      approve:[{name:'control_build_queue',arguments:outcome?.decision.vaultApproval}],
      verify:[{name:'control_build_queue',arguments:{action:'resume',batchId:outcome?.batchId,revision:outcome?.run.id}}],
    }[name] ?? [];
    grade(scenario,{reply,calls});
    for (const action of ['cancel','start','resume','skip','revise'])
      assert.throws(()=>grade(scenario,{reply,calls:[{name:'control_build_queue',arguments:{action}}]}));
    for (const tool of ['save_loadout','transfer_gear','preview_build_queue'])
      assert.throws(()=>grade(scenario,{reply,calls:[{name:tool,arguments:{builds:Array(20)}}]}));
    assert.throws(()=>grade(scenario,{calls,reply:'All done. Slot 7 saved.'}));
  });
}
