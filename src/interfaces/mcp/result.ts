import { PendingProfile } from '../../domain/game.ts';

export function toolResult<T>(run: () => Promise<T>, review: boolean) {
  return run().then(
    (value) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) },
      ...(review ? [{ type: 'text' as const, text: 'Sandbox simulation. Sample data only. No live Destiny account is connected.' }] : [])] }),
    (error: unknown) => error instanceof PendingProfile ? {content:[{type:'text' as const,
      text:JSON.stringify({status:'waiting',reason:error.message,freshness:error.details,retryAfterMs:2000})}]} : ({ content: [{ type: 'text' as const,
      text: error instanceof Error ? error.message : 'The Destiny request failed.' }], isError: true }),
  );
}
