// Synthetic IDs and definitions only. No serialized player responses.
export const member = { membershipType: 3, membershipId: '99', displayName: 'Demo' }
export const buckets = [1498876634, 2465295065, 953998645, 3448274439, 3551918588, 14239492, 20886954, 1585787867, 3284755031]
export const vault = 138197802
export const empty = () => ({ nameHash: 0, colorHash: 0, iconHash: 0, items: [] })

export const account = ({ veteran = false, full = false, occupied = [] } = {}) => {
  const definitions = new Map(),
    details = {}

  const state = { characters: {}, worn: {}, carried: {}, vault: [], slots: {}, plugs: {} }
  let serial = 1000

  const add = (slot, list, hash = 10000 + slot, cls = 3) => {
    const id = String(++serial),
      armor = slot >= 3 && slot < 8

    const item = { itemInstanceId: id, itemHash: hash, bucketHash: list === state.vault ? vault : buckets[slot] }

    definitions.set(hash, {
      itemType: armor ? 2 : slot === 8 ? 16 : 3,
      classType: cls,
      inventory: { bucketTypeHash: buckets[slot], tierTypeName: 'Legendary' },
      displayProperties: { name: slot === 8 ? ['Sunbreaker', 'Gunslinger', 'Dawnblade'][cls] : `Synthetic ${hash}` },
    })
    const plug = armor ? (serial % 2 ? 17059913 : 788990504) : slot === 8 ? 500 : 600 + (serial % 6)

    state.plugs[id] = [plug]
    const options = slot === 8 ? [500, 501, 502] : [plug, 700, 701]

    details[id] = {
      instance: {
        data: {
          primaryStat: { value: 470 + (serial % 17) },
          ...(armor && { energy: { energyCapacity: 10, energyUsed: 0, energyUnused: 10 } }),
        },
      },
      reusablePlugs: { data: { plugs: { 0: options.map((plugItemHash) => ({ plugItemHash, canInsert: plugItemHash !== 502 })) } } },
    }
    list.push(item)
    return id
  }

  for (const [id, classType] of veteran
    ? [
        ['1', 1],
        ['2', 2],
        ['3', 0],
      ]
    : [['1', 1]]) {
    state.characters[id] = { characterId: id, classType, light: 480 }

    const worn = (state.worn[id] = []),
      carried = (state.carried[id] = [])

    state.slots[id] = Array.from({ length: 20 }, empty)

    for (let s = 0; s < 9; s++) {
      add(s, worn, 20000 + classType * 10 + s, s < 3 ? 3 : classType)
      if (s < 8 && full) for (let i = 0; i < 9; i++) add(s, carried, 10000 + s)
    }
  }

  const targets = Array.from({ length: veteran ? 20 : 2 }, () => add(0, state.vault))
  const alternative = add(1, state.carried['1'])

  if (full)
    state.carried['1'].splice(
      state.carried['1'].findIndex((i) => i.bucketHash === buckets[1]),
      1,
    )

  if (veteran) {
    // The last two builds use the same bucket on different characters.
    for (const [index, id] of [
      [18, '2'],
      [19, '3'],
    ]) {
      targets[index] = state.carried[id].find((i) => i.bucketHash === buckets[0])?.itemInstanceId ?? add(0, state.carried[id])
    }

    for (let n = state.vault.length; n < 1297; n++) add(n % 8, state.vault, 30000 + (n % 240))
  }

  for (const n of occupied) state.slots['1'][n - 1] = { ...empty(), items: structuredClone(state.worn['1']) }
  const sub = state.worn['1'][8].itemInstanceId

  const build = (slot) => ({
    slot,
    overwrite: occupied.includes(slot),
    itemIds: [targets[slot - 1], alternative, sub],
    sockets: [{ itemId: sub, socketIndex: 0, plugHash: slot % 2 ? 501 : 500 }],
  })

  return { state, definitions, details, build, targets, alternative, sub, add }
}

// All twenty slots share five armor pieces. Each alternation rewrites 20 mods.
// Each weapon has the same hash but a distinct instance.
export const gridAccount = () => {
  const a = account({ occupied: [16] })

  while (a.targets.length < 20) a.targets.push(a.add(0, a.state.vault))
  const armor = a.state.worn['1'].slice(3, 8).map((i) => i.itemInstanceId)
  const empty = [787139317, 1285086138, 1659393211, 79843948, 1137289077]
  const mods = [644105, 95934356, 293178904, 56663992, 84503918]

  const sets = armor.map((id, i) => {
    const off = [1980618587, empty[i], empty[i], empty[i]]
    const on = [2113881316, mods[i], mods[i], mods[i]]

    a.state.plugs[id] = [...off]
    a.details[id].reusablePlugs.data.plugs = off.map((v, j) => [v, on[j]].map((plugItemHash) => ({ plugItemHash, canInsert: true })))
    return [off, on]
  })

  const build = a.build

  a.build = (slot) => {
    const b = build(slot)

    b.itemIds.push(...armor)
    for (const [i, itemId] of armor.entries())
      sets[i][slot % 2].forEach((plugHash, socketIndex) => b.sockets.push({ itemId, socketIndex, plugHash }))
    return b
  }

  return a
}
