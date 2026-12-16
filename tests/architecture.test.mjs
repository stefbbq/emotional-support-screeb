import {test} from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import ts from 'typescript';
import { join, dirname, relative, resolve } from 'node:path';

test('core modules depend inward and keep Cloudflare and the MCP SDK at the boundary',()=>{
  const root = resolve('src');
  for (const file of readdirSync(root,{recursive:true}).filter(f=>f.endsWith('.ts'))) {
    const layer=file.split(/[\\/]/)[0];
    const allowed={shared:['shared'],domain:['shared','domain'],application:['shared','domain','application']}[layer];
    if (!allowed) continue;
    const body=readFileSync(join(root,file),'utf8');
    assert.doesNotMatch(body,/\b(?:fetch\s*\(|(?:DurableObjectStorage|DurableObjectTransaction|McpServer)\b)/);
    const imports = ts.preProcessFile(body,true,true).importedFiles;
    for (const {fileName:name} of imports){
      assert.ok(name.startsWith('.'),file+' imports '+name);
      const dependency=relative(root,resolve(root,dirname(file),name)).split(/[\\/]/)[0];
      assert.ok(allowed.includes(dependency),file+' imports '+name);
    }
  }
});
