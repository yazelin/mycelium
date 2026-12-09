import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanFiles, lineKey } from '../../scripts/check-public-content.mjs';
import { mkTmp } from './helpers/tmp.mjs';

const SCRIPT = fileURLToPath(new URL('../../scripts/check-public-content.mjs', import.meta.url));

test('私人詞出現在任何檔案都擋下；沒給清單就不檢查這一條', () => {
  const files = [{ path: 'docs/a.md', text: '這裡提到 虛構詞甲乙 的設定' }];
  assert.equal(scanFiles(files, { privateTerms: ['虛構詞甲乙'] })[0].rule, 'private-term');
  assert.deepEqual(scanFiles(files), []);
});

test('測試檔裡的長段中文敘述擋下；夾具目錄與白名單放行', () => {
  const prose = '甲'.repeat(80);
  assert.equal(scanFiles([{ path: 'tests/core/x.test.mjs', text: `const s = '${prose}';` }])[0].rule, 'long-prose');
  assert.deepEqual(scanFiles([{ path: 'tests/core/fixtures/story-demo.jsonl', text: prose }]), []);
  assert.deepEqual(scanFiles([{ path: 'docs/superpowers/specs/x.md', text: prose }]), []);
});

test('長段敘述：79 個放行、80 個擋下；全形標點算在內，半形字元會打斷', () => {
  for (const dir of ['core/', 'scripts/', 'tests/', 'bin/']) {
    assert.deepEqual(scanFiles([{ path: `${dir}a.mjs`, text: '乙'.repeat(79) }]), [], dir);
    assert.equal(scanFiles([{ path: `${dir}a.mjs`, text: '乙'.repeat(80) }]).length, 1, dir);
  }
  const withPunct = '丙'.repeat(40) + '，「' + '丁'.repeat(38) + '」';
  assert.equal(scanFiles([{ path: 'core/a.mjs', text: withPunct }]).length, 1);
  const broken = '丙'.repeat(40) + ' ' + '丁'.repeat(40);
  assert.deepEqual(scanFiles([{ path: 'core/a.mjs', text: broken }]), []);
});

test('日文長音符「ー」算在連續字數內：79 個放行、80 個擋下', () => {
  const s80 = 'カレー'.repeat(26) + 'カレ';
  const s79 = 'カレー'.repeat(26) + 'カ';
  assert.equal([...s80].length, 80);
  assert.equal(scanFiles([{ path: 'core/a.mjs', text: s80 }]).length, 1);
  assert.deepEqual(scanFiles([{ path: 'core/a.mjs', text: s79 }]), []);
});

test('全形英數不算全形標點：不計入、會打斷連續字數', () => {
  for (const s of ['Ａ'.repeat(80), '１'.repeat(80), 'ａ'.repeat(80), '甲'.repeat(40) + 'Ａ'.repeat(40), '甲'.repeat(40) + '１' + '乙'.repeat(40)]) {
    assert.deepEqual(scanFiles([{ path: 'core/a.mjs', text: s }]), [], s.slice(0, 3));
  }
  const punct = '甲'.repeat(40) + '！？（）：；～' + '乙'.repeat(33);
  assert.equal(scanFiles([{ path: 'core/a.mjs', text: punct }]).length, 1);
});

test('回報行號、摘錄最多 20 個字', () => {
  const text = ['第一行', `// ${'甲'.repeat(90)}`, '第三行'].join('\n');
  const [hit] = scanFiles([{ path: 'core/a.mjs', text }]);
  assert.equal(hit.path, 'core/a.mjs');
  assert.equal(hit.line, 2);
  assert.ok([...hit.excerpt].length <= 20, hit.excerpt);
  const [p] = scanFiles([{ path: 'docs/a.md', text: `x\n${'乙'.repeat(30)}虛構詞丙丁${'乙'.repeat(30)}` }], { privateTerms: ['虛構詞丙丁'] });
  assert.equal(p.line, 2);
  assert.ok([...p.excerpt].length <= 20, p.excerpt);
});

test('白名單以「路徑:該行正規化後的 sha256 前 16 字」比對，換路徑或改內容就不算', () => {
  const line = `  const s = '${'甲'.repeat(80)}';  `;
  const key = lineKey('tests/core/x.test.mjs', line);
  const expect = createHash('sha256').update(line.trim()).digest('hex').slice(0, 16);
  assert.equal(key, `tests/core/x.test.mjs:${expect}`);
  const allow = new Set([key]);
  assert.deepEqual(scanFiles([{ path: 'tests/core/x.test.mjs', text: line.trim() }], { allow }), []);
  assert.equal(scanFiles([{ path: 'tests/core/y.test.mjs', text: line }], { allow }).length, 1);
  assert.equal(scanFiles([{ path: 'tests/core/x.test.mjs', text: line + '乙' }], { allow }).length, 1);
});

test('私人詞不分大小寫；同一行多個詞各記一筆', () => {
  const hits = scanFiles([{ path: 'a.txt', text: 'see FakeNameX and 虛構詞戊' }], { privateTerms: ['fakenamex', '虛構詞戊'] });
  assert.equal(hits.length, 2);
});

function mkRepo(files) {
  const dir = mkTmp('myc-content-');
  execFileSync('git', ['init', '-q'], { cwd: dir });
  for (const [p, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    fs.writeFileSync(path.join(dir, p), text);
  }
  execFileSync('git', ['add', '.'], { cwd: dir });
  return dir;
}
const runCli = (cwd, env = {}) => {
  const e = { ...process.env, ...env };
  if (!('MYCELIUM_PRIVATE_TERMS' in env)) delete e.MYCELIUM_PRIVATE_TERMS;
  return spawnSync(process.execPath, [SCRIPT], { cwd, env: e, encoding: 'utf8' });
};

test('命令列：只掃 git 追蹤的檔案、讀白名單、沒設私人詞清單就跳過該規則', () => {
  const longLine = `const s = '${'甲'.repeat(80)}';`;
  const dir = mkRepo({ 'tests/a.test.mjs': `${longLine}\n`, 'docs/b.md': '虛構詞己庚\n', 'scripts/content-allowlist.txt': '# 註解\n' });
  fs.mkdirSync(path.join(dir, 'core'));
  fs.writeFileSync(path.join(dir, 'core/untracked.mjs'), '乙'.repeat(90));
  let r = runCli(dir);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /tests\/a\.test\.mjs:1/);
  assert.match(r.stdout, /long-prose/);
  assert.doesNotMatch(r.stdout, /untracked/);
  assert.match(r.stdout + r.stderr, /跳過/);

  fs.writeFileSync(path.join(dir, 'scripts/content-allowlist.txt'), `# 註解\n${lineKey('tests/a.test.mjs', longLine)}\n`);
  r = runCli(dir);
  assert.equal(r.status, 0, r.stdout + r.stderr);

  const terms = path.join(mkTmp('myc-terms-'), 'terms.txt');
  fs.writeFileSync(terms, '# 註解行\n\n虛構詞己庚\n');
  r = runCli(dir, { MYCELIUM_PRIVATE_TERMS: terms });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /docs\/b\.md:1.*private-term/);
});

test('命令列：MYCELIUM_PRIVATE_TERMS 指向不存在的檔案就報錯，不默默跳過', () => {
  const dir = mkRepo({ 'docs/b.md': 'x\n' });
  const r = runCli(dir, { MYCELIUM_PRIVATE_TERMS: path.join(dir, 'no-such-file.txt') });
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /MYCELIUM_PRIVATE_TERMS/);
});
