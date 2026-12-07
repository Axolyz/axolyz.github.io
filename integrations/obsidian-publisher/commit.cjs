/** Apply the exported snapshot atomically, without squash/PR ancestry. */
async function commitSnapshot(request, { owner, repo, branch, base, files, message }) {
  if (!files.length) return { changed: false };
  if (files.some(f => !/^(src\/content\/(posts|moments)\/|public\/blog-media\/)/.test(f.filename) || f.status === 'removed')) {
    throw new Error('发布包含范围外文件或删除操作，已停止。');
  }
  const common = { owner, repo };
  async function blob(path, ref) {
    try {
      const result = await request('GET /repos/{owner}/{repo}/contents/{+path}', { ...common, path, ref });
      if (result.data.type !== 'file') throw new Error(`不是文件：${path}`);
      return result.data.sha;
    } catch (error) {
      if (error.status === 404) return null;
      throw error;
    }
  }
  const originals = new Map(await Promise.all(files.map(async f => [f.filename, await blob(f.filename, base)])));
  for (let attempt = 0; attempt < 4; attempt++) {
    const head = (await request('GET /repos/{owner}/{repo}/git/ref/{ref}', { ...common, ref: `heads/${branch}` })).data.object.sha;
    const changes = [];
    for (const file of files) {
      const current = await blob(file.filename, head);
      if (current === file.sha) continue;
      if (current !== originals.get(file.filename)) throw new Error(`远端同时修改了 ${file.filename}，已停止，未覆盖远端。请重新发布。`);
      changes.push({ path: file.filename, mode: '100644', type: 'blob', sha: file.sha });
    }
    if (!changes.length) return { changed: false, sha: head };
    const parent = (await request('GET /repos/{owner}/{repo}/git/commits/{commit_sha}', { ...common, commit_sha: head })).data;
    const tree = (await request('POST /repos/{owner}/{repo}/git/trees', { ...common, base_tree: parent.tree.sha, tree: changes })).data.sha;
    const commit = (await request('POST /repos/{owner}/{repo}/git/commits', { ...common, message, tree, parents: [head] })).data.sha;
    try {
      await request('PATCH /repos/{owner}/{repo}/git/refs/{ref}', { ...common, ref: `heads/${branch}`, sha: commit, force: false });
      return { changed: true, sha: commit };
    } catch (error) {
      if (![409, 422].includes(error.status)) throw error;
      const latest = (await request('GET /repos/{owner}/{repo}/git/ref/{ref}', { ...common, ref: `heads/${branch}` })).data.object.sha;
      if (latest === head) throw new Error(`GitHub 拒绝提交：${error.response?.data?.message ?? error.message}`);
      // Another publisher advanced main. Re-read and replay only our snapshot.
    }
  }
  throw new Error('远端正在连续更新，本次未覆盖任何文件；请稍后重试发布。');
}
/** Enveloppe otherwise writes a new staging commit even for identical blobs. */
function skipUnchangedWrites(request) {
  return async (route, payload) => {
    if (route === 'PUT /repos/{owner}/{repo}/contents/{+path}' && payload.sha && typeof payload.content === 'string') {
      const bytes = Uint8Array.from(atob(payload.content), c => c.charCodeAt(0));
      const prefix = new TextEncoder().encode(`blob ${bytes.length}\0`);
      const blob = new Uint8Array(prefix.length + bytes.length);
      blob.set(prefix); blob.set(bytes, prefix.length);
      const digest = await globalThis.crypto.subtle.digest('SHA-1', blob);
      const sha = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
      if (sha === payload.sha) return { status: 200, data: { content: { sha } } };
    }
    return request(route, payload);
  };
}
module.exports = { commitSnapshot, skipUnchangedWrites };
