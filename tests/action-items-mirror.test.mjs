import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs/promises';
const manager=await fs.readFile(new URL('../components/lock-manager.tsx',import.meta.url),'utf8');
const panel=await fs.readFile(new URL('../components/operations-panel.tsx',import.meta.url),'utf8');
test('manager Action Items are mounted behind the server gate',()=>{
 assert.match(manager,/<OperationsPanel/);
 assert.match(panel,/setEnabled\(data.enabled===true\)/);
 assert.match(panel,/if\(!enabled\)return null/);
 assert.match(manager,/<Walkthrough/);
});
