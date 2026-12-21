import { readFile, writeFile } from 'node:fs/promises'

// Compact public definitions only. The client never has to fetch a definition per record.
export const buildIndexes = async (read, manifest, items, perks) => {
  const paths = manifest.jsonWorldComponentContentPaths.en
  const get = (type) => read(`Destiny${type}Definition`, paths[`Destiny${type}Definition`])

  const [nodes, records, collectibles, objectives, sets, seasons] = await Promise.all(
    ['PresentationNode', 'Record', 'Collectible', 'Objective', 'EquipableItemSet', 'Season'].map(get),
  )

  const name = (d) => d?.displayProperties?.name?.trim()
  const available = (d) => d && !d.redacted && !d.blacklisted && name(d)

  const data = {
    version: manifest.version,
    records: {},
    collections: {},
    titles: {},
    sets: {},
    fragments: {},
    mods: {},
    quests: {},
    statSockets: {},
  }

  const seasonal = new Set()
  const walked = new Set()

  const walk = (hash) => {
    const node = nodes[hash]

    if (!node || walked.has(hash)) return
    walked.add(hash)
    for (const r of node.children.records) seasonal.add(r.recordHash)
    for (const child of node.children.presentationNodes) walk(child.presentationNodeHash)
  }

  for (const s of Object.values(seasons)) walk(s.seasonalChallengesPresentationNodeHash)

  for (const n of Object.values(nodes)) {
    if (n.isSeasonal || name(n) === 'Seasonal Challenges') walk(n.hash)
    if (!available(n) || !n.completionRecordHash || !n.parentNodeHashes?.some((h) => name(nodes[h]) === 'Titles')) continue
    const r = records[n.completionRecordHash]

    if (!r?.titleInfo?.hasTitle) continue
    const children = n.children.records.map((c) => c.recordHash).filter((h) => !records[h]?.forTitleGilding)

    data.titles[n.hash] = [
      r.titleInfo.titlesByGender?.Male || name(n),
      r.hash,
      children,
      objectives[r.objectiveHashes?.[0]]?.completionValue || 0,
      name(n),
    ]
  }

  const requirements = new Set(Object.values(data.titles).flatMap((title) => title[2]))

  for (const [hash, r] of Object.entries(records)) {
    if (!available(r) || r.titleInfo?.hasTitle) continue

    const kind =
      seasonal.has(r.hash) || /Seasonal Challenge/i.test(r.recordTypeName)
        ? 'seasonal'
        : r.recordTypeName === 'Exotic Catalysts'
          ? 'catalyst'
          : r.recordTypeName === 'Weapon Pattern'
            ? 'pattern'
            : /Triumph/.test(r.recordTypeName)
              ? 'triumph'
              : requirements.has(r.hash)
                ? 'requirement'
                : null

    if (!kind) continue
    data.records[hash] = [
      name(r),
      kind,
      r.displayProperties.description || '',
      r.scope,
      r.expirationInfo?.description || '',
      kind === 'catalyst' ? r.stateInfo?.obscuredDescription || '' : '',
      name(nodes[r.parentNodeHashes?.[0]]) || '',
    ]
  }

  for (const [hash, c] of Object.entries(collectibles)) {
    if (!available(c)) continue
    const item = items[c.itemHash]

    data.collections[hash] = [
      name(c),
      c.itemHash,
      c.sourceString || '',
      c.scope,
      item?.itemTypeDisplayName || '',
      item?.inventory?.tierTypeName || '',
      name(nodes[c.parentNodeHashes?.[0]]) || '',
    ]
  }

  for (const set of Object.values(sets)) {
    if (!available(set)) continue
    data.sets[set.hash] = [
      name(set),
      set.setItems,
      set.setPerks.map((p) => [p.requiredSetCount, name(perks[p.sandboxPerkHash]) || String(p.sandboxPerkHash)]),
    ]
  }

  const stats = {
    144602215: 'Super',
    392767087: 'Health',
    1735777505: 'Grenade',
    1943323491: 'Class',
    2996146975: 'Weapons',
    4244567218: 'Melee',
  }

  for (const d of Object.values(items)) {
    if (available(d) && d.setData?.questLineName && d.setData.itemList?.length) {
      const hashes = d.setData.itemList.map((step) => step.itemHash)

      data.quests[hashes[0]] = [d.setData.questLineName, hashes]
    }

    if (d.itemType === 2)
      for (const [i, socket] of (d.sockets?.socketEntries || []).entries()) {
        const initial = items[socket.singleInitialItemHash]

        if (!socket.reusablePlugSetHash || initial?.plug?.plugCategoryIdentifier !== 'enhancements.v2_general') continue

        const key = `${i}:${socket.reusablePlugSetHash}`

        ;(data.statSockets[key] ??= []).push(d.hash)
      }

    const cat = d.plug?.plugCategoryIdentifier

    if (!cat || !available(d)) continue

    const bonuses = (d.investmentStats || [])
      .filter((s) => stats[s.statTypeHash] && s.value)
      .map((s) => [stats[s.statTypeHash], s.value, !!s.isConditionallyActive])

    if (cat.endsWith('.fragments') && bonuses.length) data.fragments[d.hash] = bonuses
    if (cat === 'enhancements.v2_general' && bonuses.length === 1 && !bonuses[0][2]) data.mods[d.hash] = bonuses[0].slice(0, 2)
  }

  if (!Object.keys(data.titles).length || !Object.keys(data.collections).length) throw Error('Missing progression index')
  await writeFile('src/domain/progression/indexes.json', `${JSON.stringify(data).replaceAll('],"', '],\n"')}\n`)
}

const revision = '517a2050d7c385ad41e99bcd285ea09059bbba13'

const wishlist = async () => {
  const url = `https://raw.githubusercontent.com/48klocs/dim-wish-list-sources/${revision}/voltron.txt`
  let text

  if (process.argv.includes('--offline')) text = await readFile('.local/voltron.txt', 'utf8')
  else {
    const response = await fetch(url, { redirect: 'error' })

    if (!response.ok) throw Error('Wishlist download failed')
    text = await response.text()
  }

  // Retain numeric combinations and explicit mode tags only. Never feed free-form notes to a model.
  const items = new Map()
  let notes = ''

  for (const line of text.split(/\r?\n/)) {
    if (/^title:/i.test(line)) notes = ''
    if (/^\/\/notes:/i.test(line)) notes = line
    const row = line.match(/^dimwishlist:item=(\d+)&perks=([\d,]+)/)

    if (!row) continue
    const hashes = [...new Set(row[2].split(',').map(Number).filter(Boolean))].sort((a, b) => a - b)

    if (hashes.length < 2) continue
    const label = (line.split('#notes:')[1] ?? notes).match(/(?:#?tags:|\()([^)]*)/i)?.[1] || ''
    const mode = (/pve/i.test(label) ? 1 : 0) | (/pvp/i.test(label) ? 2 : 0)

    if (!items.has(row[1])) items.set(row[1], { codes: new Map(), rolls: new Map() })
    const { codes, rolls } = items.get(row[1])

    const key = hashes
      .map((h) => {
        if (!codes.has(h)) codes.set(h, String.fromCharCode(65 + codes.size))
        return codes.get(h)
      })
      .join('')

    rolls.set(key, (rolls.get(key) || 0) | mode)
  }

  const rows = {}

  for (const [id, { codes, rolls }] of items) rows[id] = [[...codes.keys()].join(','), [...rolls].map(([key, m]) => m + key).join('.')]
  if (items.size < 500) throw Error('Incomplete wishlist')
  await writeFile('src/domain/loot/wishlist.json', `${JSON.stringify({ revision, rows }).replaceAll('],"', '],\n"')}\n`)
}

if (process.argv.includes('--wishlist')) await wishlist()
