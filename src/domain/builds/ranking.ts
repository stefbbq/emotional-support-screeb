import library from './library.json' with {type:'json'};
export type Strategy=typeof library.rows[number];
export type Preferences={
  explosivePve?:boolean; exoticWeapons?:boolean; variety?:boolean; grid?:boolean;
  prefer?:string[]; avoid?:string[]; pvp?:string[]; pve?:string[];
};
export const normalize=(s?:string)=>s?.replaceAll('’',"'").trim().toLowerCase()??'';
export function strategies(cls:number,element:string){
  return library.rows.filter(r=>r.className===['Titan','Hunter','Warlock'][cls] && r.element===element);
}
export function roleFit(strategy:Strategy,aim:string,pvp:boolean){
  const role=strategy.role;
  if(pvp) return role==='pvp'?80:0;
  if(role==='pvp') return -25;
  const wantsDamage=/boss|raid|dps|damage|burst/i.test(aim);
  const solo=/solo|alone/i.test(aim);
  if(role==='support' && solo) return -20;
  if(role==='support' && /support|heal allies/i.test(aim)) return 60;
  if(role==='support' && /well of radiance|teammate heals/i.test(aim)) return -10;
  if(wantsDamage && /boss|burst/.test(role)) return 50;
  if(role==='survival' && (solo || /surviv|grandmaster|nightfall|safe/i.test(aim))) return 54;
  if(role==='control' && /control|grandmaster|champion|crowd/i.test(aim)) return 42;
  if(role==='clear' && /explos|clear|fun|ability/i.test(aim)) return 38;
  return aim.toLowerCase().includes(role)?28:4;
}

type Ranked={score:number;models:number[];strategy?:Strategy;transfers:number;changes:number};
// Keep competing partial grids so a flexible early slot can make way for a later lock.
export function coordinate<T extends Ranked>(lists:T[][],variety:boolean){
  let beam:{score:number;chosen:T[];used:Set<number>;loops:Set<string>}[]=[
    {score:0,chosen:[],used:new Set(),loops:new Set()}];
  for(const options of lists){
    if(!options.length) continue;
    beam=beam.flatMap(path=>options.map(o=>{
      const loop=o.strategy?.key;
      const penalty=(loop && path.loops.has(loop)?46:0)+
        (variety?o.models.filter(h=>path.used.has(h)).length*15:0);
      return {chosen:[...path.chosen,o],used:new Set([...path.used,...o.models]),
        loops:loop?new Set([...path.loops,loop]):path.loops,
        score:path.score+o.score-penalty-o.transfers*.2-o.changes*.03};
    })).sort((a,b)=>b.score-a.score).slice(0,24);
  }
  return beam[0].chosen;
}
