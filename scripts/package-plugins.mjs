import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateRawSync } from 'node:zlib';

const root = new URL('../', import.meta.url);
const read = path => readFileSync(new URL(path, root));
const skill = 'skills/destiny-loadouts/SKILL.md';

// Both packages share one skill, one icon and one server. The ChatGPT manifest is the source for the listing fields.
export function packages() {
  const manifest = JSON.parse(read('plugins/chatgpt/plugin.json'));
  const connection = JSON.parse(read('plugins/chatgpt/mcp.json'));
  const listing = manifest.extensions['com.openai'].interface;
  const icon = listing.logo.replace(/^\.\//, '');
  if (!/^assets\/[a-z0-9-]+\.svg$/.test(icon) || listing.composerIcon !== listing.logo) throw Error('Invalid plugin logo path');
  const claude = {
    name: manifest.name,
    displayName: listing.displayName,
    version: manifest.version,
    description: manifest.description,
    author: manifest.author,
    homepage: manifest.homepage,
    license: 'LicenseRef-Proprietary',
    icon: listing.logo,
    supportUrl: listing.supportURL,
    privacyPolicyUrl: listing.privacyPolicyURL,
    termsOfServiceUrl: listing.termsOfServiceURL,
    mcpServers: { screeb: { type: 'http', url: connection.mcpServers.screeb.url } },
  };
  // The packaged icon is the mark the site serves, so the two cannot drift.
  const shared = { [icon]: read('public/' + icon), [skill]: read('plugins/shared/' + skill) };
  return {
    claude: {
      '.claude-plugin/plugin.json': Buffer.from(JSON.stringify(claude, null, 2) + '\n'),
      'README.md': read('plugins/claude/README.md'),
      ...shared,
    },
    chatgpt: {
      'plugin.json': read('plugins/chatgpt/plugin.json'),
      'mcp.json': read('plugins/chatgpt/mcp.json'),
      ...shared,
    },
  };
}

// Entries are sorted and carry a fixed date, so the same sources always produce the same archive.
export function zip(files) {
  const records = [], directory = [];
  let offset = 0;
  for (const [name, data] of Object.entries(files).sort(([a], [b]) => a < b ? -1 : 1)) {
    const path = Buffer.from(name), body = deflateRawSync(data, { level: 9 });
    const fields = Buffer.alloc(26);
    fields.writeUInt16LE(20, 0);
    fields.writeUInt16LE(0x0800, 2);
    fields.writeUInt16LE(8, 4);
    fields.writeUInt16LE(0x21, 8);
    fields.writeUInt32LE(crc32(data), 10);
    fields.writeUInt32LE(body.length, 14);
    fields.writeUInt32LE(data.length, 18);
    fields.writeUInt16LE(path.length, 22);
    const local = Buffer.alloc(4);
    local.writeUInt32LE(0x04034b50);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50);
    entry.writeUInt16LE(20, 4);
    fields.copy(entry, 6);
    entry.writeUInt32LE(offset, 42);
    records.push(local, fields, path, body);
    directory.push(entry, path);
    offset += 30 + path.length + body.length;
  }
  const size = directory.reduce((sum, part) => sum + part.length, 0), count = directory.length / 2;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(count, 8);
  end.writeUInt16LE(count, 10);
  end.writeUInt32LE(size, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...records, ...directory, end]);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = new URL('dist/plugins/', root);
  mkdirSync(out, { recursive: true });
  for (const [platform, files] of Object.entries(packages()))
    writeFileSync(new URL(`emotional-support-screeb-${platform}.zip`, out), zip(files));
  // The directory portals accept the same transparent 512px mark.
  writeFileSync(new URL('screeb-512.png', out), read('public/favicon.png'));
  console.log('Wrote plugin packages to dist/plugins/');
}
