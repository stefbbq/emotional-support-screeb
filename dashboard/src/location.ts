import { createSignal, onCleanup, onMount } from 'solid-js'

import { defaultRange, reportRanges } from '../../src/application/ops/contracts.ts'

export type Place = { view: 'queue' | 'usage'; days: number; sample: boolean }
const start: Place = { view: 'queue', days: defaultRange, sample: false }

export const parsePlace = (search: string): Place => {
  const query = new URLSearchParams(search),
    days = Number(query.get('days'))

  return {
    view: query.get('view') === 'usage' ? 'usage' : 'queue',
    days: reportRanges.some((range) => range === days) ? days : start.days,
    sample: query.get('sample') === '1',
  }
}

export const formatPlace = (place: Place) => {
  const query = new URLSearchParams()

  if (place.view !== start.view) query.set('view', place.view)
  if (place.days !== start.days) query.set('days', String(place.days))
  if (place.sample) query.set('sample', '1')
  return query.size ? `?${query}` : ''
}

// The report, range and sample mode live in the address, so a view can be linked, reloaded and left with Back.
// The prerendered page has no address yet. It starts from the defaults and reads the address once mounted.
export const createPlace = () => {
  const [place, setPlace] = createSignal(start)

  onMount(() => {
    const read = () => setPlace(parsePlace(location.search))

    read()
    addEventListener('popstate', read)
    onCleanup(() => removeEventListener('popstate', read))
  })

  const go = (change: Partial<Place>) => {
    const next = { ...place(), ...change },
      search = formatPlace(next)

    if (search !== location.search) history.pushState(null, '', location.pathname + search)
    setPlace(next)
  }

  return [place, go] as const
}
