const { Plugin, Notice, MarkdownView } = require('obsidian');
const { commitSnapshot, skipUnchangedWrites } = require('./commit.cjs');

module.exports = class BlogPublisher extends Plugin {
  onload() {
    this.addCommand({ id: 'publish-current', name: 'Publish current article or moment', callback: () => this.run() });
    this.addCommand({ id: 'publish-all', name: 'Publish all marked articles and moments', callback: () => this.run(true) });
    // Redirect the old shortcut/command too; do not leave a second unsafe path.
    const redirects = new Map();
    const installRedirects = () => {
      for (const id of ['share-one', 'publish-all', 'upload-new', 'upload-all-edited-new', 'upload-edited']) {
        const command = this.app.commands.commands[`obsidian-mkdocs-publisher:${id}`];
        if (!command || command.checkCallback === redirects.get(command)?.replacement) continue;
        const original = { callback: command.callback, checkCallback: command.checkCallback };
        const replacement = checking => {
          const valid = id !== 'share-one' || this.isPublishable(this.app.workspace.getActiveFile());
          if (!checking && valid) this.run(id === 'upload-new' ? 'new' : id === 'upload-edited' ? 'existing' : id !== 'share-one');
          return valid;
        };
        redirects.set(command, { ...original, replacement });
        delete command.callback;
        command.checkCallback = replacement;
      }
    };
    this.app.workspace.onLayoutReady(installRedirects);
    this.registerInterval(setInterval(installRedirects, 3000));
    this.register(() => {
      for (const [command, saved] of redirects) if (command.checkCallback === saved.replacement) {
        command.callback = saved.callback;
        command.checkCallback = saved.checkCallback;
      }
    });
    this.registerEvent(this.app.workspace.on('file-menu', (menu, file) => {
      if (this.isPublishable(file)) menu.addItem(item => item.setTitle('Publish to blog').setIcon('send').onClick(() => this.run(false, file)));
    }));
  }
  isPublishable(file) {
    return file?.extension === 'md' && /^Writing\/(Blog|Moments)\//.test(file.path) && this.app.metadataCache.getFileCache(file)?.frontmatter?.publish === true;
  }
  async run(all = false, explicitFile) {
    if (this.busy) return new Notice('正在发布，请等待本次完成。');
    this.busy = true;
    let publisher, plugin, previousBranch, stage, settings, succeeded = false;
    try {
      const target = explicitFile ?? this.app.workspace.getActiveFile();
      const view = this.app.workspace.getActiveViewOfType(MarkdownView);
      if (view?.file && view.editor) {
        const viewFile = view.file;
        const text = view.editor.getValue();
        if (await this.app.vault.read(viewFile) !== text) await this.app.vault.modify(viewFile, text);
      }
      let files = all ? this.app.vault.getMarkdownFiles().filter(file => this.isPublishable(file)) : [target];
      if (!files.length || files.some(file => !this.isPublishable(file))) throw new Error('请打开 Writing/Blog 或 Writing/Moments 中已勾选 publish 的笔记。');
      plugin = this.app.plugins.getPlugin('obsidian-mkdocs-publisher');
      if (plugin?.manifest.version !== '7.8.2') throw new Error('需要 Enveloppe 7.8.2；版本变更后请先核验转换接口。');
      settings = plugin.settings.github;
      if (settings.dryRun.enable) throw new Error('请先关闭 Enveloppe dry run。');
      if (settings.user !== 'Axolyz' || settings.repo !== 'axolyz.github.io' || settings.branch !== 'main') throw new Error('发布仓库配置与本博客不匹配，已停止。');
      publisher = await plugin.reloadOctokit();
      const rawRequest = publisher.octokit.request.bind(publisher.octokit);
      // Electron fetch otherwise caches mutable refs and file SHA responses.
      // A cached main head can cause false non-fast-forward failures on retry.
      const request = skipUnchangedWrites((route, payload) => rawRequest(route, {
        ...payload, request: { fetch: (url, init) => globalThis.fetch(url, { ...init, cache: 'no-store' }) },
      }));
      publisher.octokit.request = request;
      const common = { owner: settings.user, repo: settings.repo };
      const base = (await request('GET /repos/{owner}/{repo}/git/ref/{ref}', { ...common, ref: 'heads/main' })).data.object.sha;
      if (all === 'new' || all === 'existing') {
        const tree = (await request('GET /repos/{owner}/{repo}/git/trees/{tree_sha}', { ...common, tree_sha: base, recursive: '1' })).data;
        if (tree.truncated) throw new Error('远端文件列表不完整，已停止筛选。');
        const paths = new Set(tree.tree.filter(item => item.type === 'blob').map(item => item.path));
        files = files.filter(file => {
          const path = file.path.replace(/^Writing\/Blog\//, 'src/content/posts/').replace(/^Writing\/Moments\//, 'src/content/moments/');
          return paths.has(path) === (all === 'existing');
        });
        if (!files.length) return new Notice('没有符合条件的待发布笔记。');
      }
      stage = `blog-publish-${Date.now()}-${globalThis.crypto.randomUUID()}`;
      await request('POST /repos/{owner}/{repo}/git/refs', { ...common, ref: `refs/heads/${stage}`, sha: base });
      previousBranch = plugin.branchName;
      plugin.branchName = stage;
      publisher.branchName = stage;
      const prop = { path: { type: plugin.settings.upload.behavior, defaultName: plugin.settings.upload.defaultName, rootFolder: plugin.settings.upload.rootFolder, category: { key: plugin.settings.upload.yamlFolderKey }, smartkey: 'default', attachment: { send: plugin.settings.embed.attachments, folder: plugin.settings.embed.folder } }, ...common, branch: 'main', autoclean: false, workflowName: '', commitMsg: '[PUBLISHER] Publish', automaticallyMergePR: false, verifiedRepo: true, rateLimit: 1, dryRun: { enable: false, autoclean: false } };
      new Notice(`正在发布 ${files.length} 篇笔记…`);
      for (const file of files) {
        const frontmatter = structuredClone(this.app.metadataCache.getFileCache(file)?.frontmatter);
        if (frontmatter?.repo || frontmatter?.multipleRepo || frontmatter?.shortRepo) throw new Error('本发布入口只支持当前博客，不接受笔记覆盖仓库。');
        const result = await publisher.publish(file, false, { frontmatter: prop, repository: null }, [], true, frontmatter);
        if (!result || result.error?.length) throw new Error(`转换或上传失败：${file.basename}`);
      }
      const head = (await request('GET /repos/{owner}/{repo}/git/ref/{ref}', { ...common, ref: `heads/${stage}` })).data.object.sha;
      const comparison = (await request('GET /repos/{owner}/{repo}/compare/{basehead}', { ...common, basehead: `${base}...${head}` })).data;
      if ((comparison.files?.length ?? 0) >= 300) throw new Error('本次文件过多，请分批发布。');
      const result = await commitSnapshot(request, { ...common, branch: 'main', base, files: comparison.files ?? [], message: `[PUBLISHER] Publish ${files.length === 1 ? files[0].basename : `${files.length} notes`}` });
      succeeded = true;
      new Notice(result.changed ? '提交成功，网站正在自动构建。' : '内容已是最新版，无需重复提交。');
    } catch (error) {
      console.error('[Blog Publisher]', error.message);
      new Notice(`发布未完成：${error.message}${stage ? `\n待发内容保留在 ${stage}；可直接重新发布。` : ''}`, 15000);
    } finally {
      if (plugin && previousBranch !== undefined) plugin.branchName = previousBranch;
      if (publisher && stage && succeeded) {
        try { await publisher.octokit.request('DELETE /repos/{owner}/{repo}/git/refs/{ref}', { owner: settings.user, repo: settings.repo, ref: `heads/${stage}` }); }
        catch { new Notice('内容已提交；临时分支清理失败不影响上线。'); }
      }
      this.busy = false;
    }
  }
};
