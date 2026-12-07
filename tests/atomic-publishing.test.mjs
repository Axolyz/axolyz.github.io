import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { test } from 'node:test';
const { commitSnapshot, skipUnchangedWrites } = createRequire(import.meta.url)('../integrations/obsidian-publisher/commit.cjs');
const note = 'src/content/moments/example.md';
function github({ race, fail } = {}) {
  let head = 'base', counter = 0, raced = false;
  const trees = new Map([['base', { [note]: 'old', 'src/styles/theme.css': 'original-style' }]]);
  const commits = new Map([['base', 'base']]);
  const error = status => Object.assign(new Error(`HTTP ${status}`), { status });
  const request = async (route, p) => {
    if (route.includes('/contents/')) {
      const sha = trees.get(commits.get(p.ref))?.[p.path];
      if (!sha) throw error(404);
      return { data: { type: 'file', sha } };
    }
    if (route.startsWith('GET') && route.includes('/git/ref/')) return { data: { object: { sha: head } } };
    if (route.startsWith('GET') && route.includes('/git/commits/')) return { data: { tree: { sha: commits.get(p.commit_sha) } } };
    if (route.startsWith('POST') && route.endsWith('/git/trees')) {
      const sha = `tree${++counter}`;
      trees.set(sha, { ...trees.get(p.base_tree), ...Object.fromEntries(p.tree.map(x => [x.path, x.sha])) });
      return { data: { sha } };
    }
    if (route.startsWith('POST') && route.endsWith('/git/commits')) {
      const sha = `commit${++counter}`;
      commits.set(sha, p.tree);
      return { data: { sha } };
    }
    if (route.startsWith('PATCH')) {
      assert.equal(p.force, false);
      if (fail) throw error(fail);
      if (race && !raced) {
        raced = true;
        const current = { ...trees.get(commits.get(head)), [race === 'same' ? note : 'src/styles/theme.css']: 'remote-edit' };
        trees.set('raced', current); commits.set('raced', 'raced'); head = 'raced';
        throw error(422);
      }
      head = p.sha;
      return { data: {} };
    }
    throw new Error(`Unexpected route ${route}`);
  };
  return { request, current: () => trees.get(commits.get(head)), head: () => head };
}
const options = { owner: 'owner', repo: 'repo', branch: 'main', base: 'base', files: [{ filename: note, sha: 'new', status: 'modified' }], message: 'Publish' };
test('publishes the whole snapshot atomically while preserving unrelated files', async () => {
  const g = github();
  assert.equal((await commitSnapshot(g.request, options)).changed, true);
  assert.deepEqual(g.current(), { [note]: 'new', 'src/styles/theme.css': 'original-style' });
});
test('advancing main retries on the latest tree without losing website code', async () => {
  const g = github({ race: 'other' });
  await commitSnapshot(g.request, options);
  assert.deepEqual(g.current(), { [note]: 'new', 'src/styles/theme.css': 'remote-edit' });
});
test('real concurrent edits to the same note stop instead of overwriting', async () => {
  const g = github({ race: 'same' });
  await assert.rejects(commitSnapshot(g.request, options), /远端同时修改/);
  assert.equal(g.current()[note], 'remote-edit');
});
test('repeated publication is idempotent', async () => {
  const g = github();
  await commitSnapshot(g.request, options);
  const head = g.head();
  assert.equal((await commitSnapshot(g.request, options)).changed, false);
  assert.equal(g.head(), head);
});
test('a failed reference update does not partially publish a multi-file snapshot', async () => {
  const g = github({ fail: 403 });
  await assert.rejects(commitSnapshot(g.request, { ...options, files: [...options.files, { filename: 'public/blog-media/photo.png', sha: 'image', status: 'added' }] }));
  assert.equal(g.head(), 'base');
  assert.equal(g.current()['public/blog-media/photo.png'], undefined);
});
test('rejects deletions and changes outside the writing export', async () => {
  const g = github();
  for (const file of [{ filename: '.github/workflows/deploy.yml', sha: 'bad' }, { filename: note, status: 'removed' }]) {
    await assert.rejects(commitSnapshot(g.request, { ...options, files: [file] }), /范围外文件或删除/);
  }
  assert.equal(g.head(), 'base');
});

test('Obsidian bridge supplies the Enveloppe path contract and never lends out cached metadata', async () => {
  const { readFileSync } = await import('node:fs');
  const vm = await import('node:vm');
  const frontmatter = { publish: true, pubDatetime: '2026-12-04T05:31:39-06:00' };
  const file = { path: 'Writing/Moments/example.md', extension: 'md', basename: 'example' };
  let exported = false, cleaned = false;
  const manager = { octokit: { request: async (route, parameters) => {
    if (route.includes('/compare/')) return { data: { files: [] } };
    if (route.startsWith('DELETE')) { cleaned = true; return { data: {} }; }
    return { data: { object: { sha: 'base' } } };
  } }, publish: async (_file, _clean, properties, _history, _deep, source) => {
    assert.equal(properties.frontmatter.path.type, 'obsidian');
    assert.equal(properties.frontmatter.path.attachment.folder, 'public/blog-media');
    delete source.publish; // Enveloppe 7.8.2 intentionally mutates this argument.
    exported = true;
    return { uploaded: [file], error: [] };
  } };
  const enveloppe = { manifest: { version: '7.8.2' }, branchName: 'legacy', settings: {
    github: { user: 'Axolyz', repo: 'axolyz.github.io', branch: 'main', dryRun: { enable: false } },
    upload: { behavior: 'obsidian', defaultName: '', rootFolder: '', yamlFolderKey: '' },
    embed: { attachments: true, folder: 'public/blog-media' },
  }, reloadOctokit: async () => manager };
  const sandbox = { module: { exports: {} }, structuredClone, console, crypto: globalThis.crypto, require: name => {
    if (name === 'obsidian') return { Plugin: class {}, Notice: class {}, MarkdownView: class {} };
    if (name === './commit.cjs') return { commitSnapshot, skipUnchangedWrites };
    throw new Error(name);
  } };
  vm.runInNewContext(readFileSync(new URL('../integrations/obsidian-publisher/main.js', import.meta.url), 'utf8'), sandbox);
  const plugin = new sandbox.module.exports();
  plugin.app = { workspace: { getActiveViewOfType: () => null, getActiveFile: () => file }, vault: {}, metadataCache: { getFileCache: () => ({ frontmatter }) }, plugins: { getPlugin: () => enveloppe } };
  await plugin.run();
  assert.equal(exported, true);
  assert.equal(frontmatter.publish, true);
  assert.equal(enveloppe.branchName, 'legacy');
  assert.equal(plugin.busy, false);
  assert.equal(cleaned, true);
});

test('unchanged text and image blobs skip staging writes using Git blob identity', async () => {
  const { createHash } = await import('node:crypto');
  let writes = 0;
  const transport = skipUnchangedWrites(async () => { writes++; return {}; });
  for (const bytes of [Buffer.from('中文・日本語 text'), Buffer.from([0, 255, 128, 10, 13])]) {
    const sha = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    await transport('PUT /repos/{owner}/{repo}/contents/{+path}', { sha, content: bytes.toString('base64') });
  }
  assert.equal(writes, 0);
  await transport('PUT /repos/{owner}/{repo}/contents/{+path}', { sha: 'different', content: 'YWJj' });
  assert.equal(writes, 1);
});
