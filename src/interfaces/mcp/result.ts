import { PendingProfile, BungieThrottle, BungieRejection } from '../../domain/game.ts';

export type Result={value:unknown}|{error:string;code:string};

// Keep application values intact. Only the public MCP boundary serializes JSON.
export async function toolResult<T>(run:()=>Promise<T>):Promise<Result>{
  try{return {value:await run()};}
  catch(error){
    if(error instanceof PendingProfile || error instanceof BungieThrottle)
      return {value:{status:'waiting',reason:error.message,
        freshness:error instanceof PendingProfile?error.details:undefined,
        retryAfterMs:error instanceof BungieThrottle?error.retryAfterMs:2000}};
    const message=error instanceof Error?error.message:'The Destiny request failed.';
    const code=error instanceof BungieRejection?'BUNGIE_'+error.code:
      /expired|superseded/.test(message)?'STALE_REVISION':
      /occupied|reserved/.test(message)?'SLOT_UNAVAILABLE':
      /permission/i.test(message)?'PERMISSION_REQUIRED':'ACTION_FAILED';
    return {error:message,code};
  }
}
