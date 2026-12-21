type Alarms = Pick<DurableObjectStorage, 'getAlarm' | 'setAlarm'>

// One alarm serves the queue and every expiry. Callers only ever move it earlier.
// The alarm handler sets the next deadline itself once all of them are known.
export const wake = async (storage: Alarms, at: number) => {
  const alarm = await storage.getAlarm()

  if (alarm === null || at < alarm) await storage.setAlarm(at)
}
