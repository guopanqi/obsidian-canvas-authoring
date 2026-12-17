const { Plugin, Component, Notice, Menu, Modal, Setting, PluginSettingTab, setIcon, setTooltip, MarkdownRenderer, htmlToMarkdown } = require('obsidian');

const DEFAULT_SETTINGS = {
  claudeCanvasTheme: true,
  claudeCanvasGridDots: true,
  flowLineStyle: 'native',
  mindMapHandles: true,
  connectionHandleMode: 'hover'
};
const FLOW_LINE_STYLES = {native: 'Obsidian curve', mermaid: 'Mermaid-style'};
const BRANCH_PLACEMENT = { spacing: 1.45, cornerClearance: 0.8, allowedOverlap: 0.4 };

function branchPlacement(length, diameter) {
  const {spacing, cornerClearance, allowedOverlap} = BRANCH_PLACEMENT;
  const center = Math.min(diameter * spacing, length / 2 - diameter * cornerClearance);
  return {center, outside: center < diameter * (1 - allowedOverlap)};
}

function getTextColor(data) {
  return data.textColor ?? data.fontColor;
}

function withCurrentTextColor(data) {
  if (!Object.hasOwn(data, 'fontColor')) return data;
  const {fontColor, ...node} = data;
  if (node.textColor == null && fontColor != null) node.textColor = fontColor;
  return node;
}

// Canvas's runtime API is internal; keep access to it in this small adapter.
module.exports = class CanvasAuthoring extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    delete this.settings.connectionLineStyle;
    if (!Object.hasOwn(FLOW_LINE_STYLES, this.settings.flowLineStyle)) {
      this.settings.flowLineStyle = DEFAULT_SETTINGS.flowLineStyle;
    }
    this.addSettingTab(new CanvasAuthoringSettingTab(this.app, this));
    this.updateThemeClass();
    this.patched = new Map();
    this.controls = new Map();
    this.selectionHandles = new Map();
    this.creationMenus = new Map();
    this.pasteHandlers = new Map();
    this.connectionUpdates = new Map();
    this.editorObservers = new Map();
    this.menuObservers = new Map();
    this.previousCardColors = new WeakMap();
    this.cardSurfaceTransitions = new WeakMap();
    this.editorFrames = new WeakSet();
    this.addCommand({id: 'copy-node-link', name: 'Copy node link', checkCallback: checking => {
      const canvas = this.canvas();
      const node = canvas?.selection.size === 1 ? [...canvas.selection][0] : null;
      if (!node || !canvas.nodes.has(node.id)) return false;
      if (!checking) this.copyNodeLink(canvas, node);
      return true;
    }});
    this.registerDomEvent(document, 'click', event => {
      if (event.button !== 0 || event.shiftKey || event.altKey) return;
      const link = event.target.closest?.('a.internal-link');
      const href = link?.getAttribute('data-href') || link?.getAttribute('href');
      if (!href || !/(?:^|\.canvas)#node=[^#]+$/.test(href)) return;
      event.preventDefault(); event.stopImmediatePropagation();
      let source = this.app.workspace.activeLeaf?.view?.file?.path;
      this.app.workspace.iterateAllLeaves(leaf => {
        if (leaf.view?.containerEl?.contains(link)) source = leaf.view.file?.path;
      });
      this.jumpToNode(href, source || '');
    }, true);
    this.addCommand({id: 'copy-content', name: 'Copy card content', checkCallback: checking => {
      const canvas = this.canvas();
      if (!this.canCopyContent(canvas)) return false;
      if (!checking) this.copyContent(canvas);
      return true;
    }});
    this.addCommand({id: 'copy-selection', name: 'Copy node data', checkCallback: checking => {
      const canvas = this.canvas();
      if (!this.canCopy(canvas)) return false;
      if (!checking) this.copySelection(canvas);
      return true;
    }});
    this.registerDomEvent(document, 'copy', event => {
      const canvas = this.canvas();
      if (!this.canCopyContent(canvas) || !event.clipboardData || document.activeElement !== canvas.wrapperEl) return;
      const data = this.selectionData(canvas);
      event.preventDefault(); event.stopImmediatePropagation();
      // Native Canvas data stays available for internal paste. External apps get content.
      if (!data.nodes.length) {
        event.clipboardData.setData('text/plain', this.selectedEdgeText(canvas));
        return;
      }
      const payload = this.nativeClipboardData(data);
      event.clipboardData.setData('obsidian/canvas', JSON.stringify(payload));
      const plain = this.simpleClipboardText(data);
      event.clipboardData.setData('text/plain', plain);
      // File bodies and image pixels require asynchronous vault reads.
      event.clipboardData.setData('text/html', this.clipboardHtml(payload, `<pre>${this.escapeHtml(plain)}</pre>`));
      this.copyContent(canvas, data);
    }, true);
    this.registerDomEvent(document, 'paste', event => {
      const canvas = this.canvas();
      if (!canvas || canvas.readonly || document.activeElement !== canvas.wrapperEl || event.defaultPrevented) return;
      if (event.clipboardData?.getData('obsidian/canvas')) return; // Let native paste handle it.
      const html = event.clipboardData?.getData('text/html') || '';
      const match = html.match(/<!--canvas-authoring:([A-Za-z0-9+/=]+)-->/);
      if (!match) return;
      event.preventDefault(); event.stopImmediatePropagation();
      try {
        const data = this.parseGroup(new TextDecoder().decode(Uint8Array.from(atob(match[1]), c => c.charCodeAt(0))));
        // Same behavior as native paste: preserve the selected fragment's layout at the viewport center.
        const box = canvas.getViewportBBox();
        const minX = Math.min(...data.nodes.map(n => n.x)), minY = Math.min(...data.nodes.map(n => n.y));
        const maxX = Math.max(...data.nodes.map(n => n.x + n.width)), maxY = Math.max(...data.nodes.map(n => n.y + n.height));
        const added = canvas.importData(canvas.cloneData(data, {
          x: (box.minX + box.maxX - minX - maxX) / 2,
          y: (box.minY + box.maxY - minY - maxY) / 2
        }), false);
        canvas.deselectAll(); for (const node of added) canvas.select(node);
        canvas.requestSave(); this.attach();
      } catch (error) { console.error('Canvas Authoring: node paste failed', error); new Notice(`Could not paste nodes: ${error.message}`); }
    }, true);
    this.addCommand({id: 'copy-group', name: 'Copy group data', checkCallback: checking => {
      const canvas = this.canvas(), group = this.selectedGroup(canvas);
      if (!group) return false;
      if (!checking) this.copyGroup(canvas, group);
      return true;
    }});
    this.addCommand({id: 'paste-group', name: 'Paste content from clipboard', checkCallback: checking => {
      const canvas = this.canvas();
      if (!canvas || canvas.readonly) return false;
      if (!checking) this.pasteGroup(canvas);
      return true;
    }});
    this.addCommand({id: 'convert-canvas-to-mermaid', name: 'Convert Canvas to Mermaid', callback: () => {
      this.openMermaidConverter();
    }});
    this.addCommand({id: 'import-mermaid', name: 'Import Mermaid diagram', checkCallback: checking => {
      const canvas = this.canvas();
      if (!canvas || canvas.readonly) return false;
      if (!checking) this.importMermaid(canvas);
      return true;
    }});
    this.addCommand({id: 'duplicate-selection', name: 'Duplicate selection',
      hotkeys: [{modifiers: ['Mod'], key: 'd'}],
      checkCallback: checking => {
        const canvas = this.canvas();
        if (!this.canDuplicate(canvas)) return false;
        if (!checking) this.duplicate(canvas);
        return true;
      }
    });
    this.addCommand({id: 'add-annotation', name: 'Add annotation', checkCallback: checking => {
      const canvas = this.canvas();
      if (!canvas || canvas.readonly) return false;
      if (!checking) this.addAnnotation(canvas);
      return true;
    }});
    for (const [id, name, kind] of [
      ['add-child', 'Add child node', 'child'],
      ['add-sibling', 'Add sibling node', 'sibling'],
      ['add-next', 'Add follow-up node', 'next']
    ]) this.addCommand({ id, name, checkCallback: checking => {
      const canvas = this.canvas();
      const node = this.selected(canvas);
      if (!node) return false;
      if (!checking) this.add(canvas, node, kind);
      return true;
    }});
    this.registerDomEvent(document, 'keydown', event => {
      if (event.isComposing || event.target.closest?.('.canvas-authoring-font-palette, .canvas-authoring-arrange-panel, .canvas-authoring-card-surface')) return;
      if (event.target.closest?.('input, textarea, [contenteditable="true"], .cm-editor')) return;
      // Canvas has its own keyboard scope. Handle duplication before that scope
      // consumes the event; keep the command as a discoverable menu entry.
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'd') {
        const canvas = this.canvas();
        if (!this.canDuplicate(canvas)) return;
        event.preventDefault(); event.stopImmediatePropagation();
        this.duplicate(canvas);
        return;
      }
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
      const canvas = this.canvas(), node = this.selected(canvas);
      if (!node || !['Tab', 'Enter'].includes(event.key)) return;
      if (event.key === 'Enter' && !this.parent(canvas, node)) return;
      event.preventDefault(); event.stopImmediatePropagation();
      if (event.key === 'Tab') this.add(canvas, node, 'child', this.branchDirection(canvas, node));
      else this.add(canvas, node, 'sibling');
    }, true);
    this.registerEvent(this.app.workspace.on('canvas:selection-menu', (menu, canvas) => {
      if (this.canCopy(canvas)) menu.addItem(item => item.setTitle('Copy as Canvas JSON').setIcon('braces').setSection('clipboard')
        .onClick(() => this.copySelection(canvas)));
      const selection = this.flowchartSelection(canvas);
      if (selection) menu.addItem(item => item.setTitle('Arrange as Flowchart').setIcon('workflow').setSection('action')
        .onClick(() => this.arrangeAsFlowchart(canvas, selection)));
      if (this.canDuplicate(canvas)) menu.addItem(item => item.setTitle('Duplicate').setIcon('copy-plus').setSection('action')
        .onClick(() => this.duplicate(canvas)));
    }));
    this.registerEvent(this.app.workspace.on('canvas:node-connection-drop-menu', (menu, source, edge) => {
      const canvas = source.canvas;
      if (canvas.readonly) return;
      const showAtMouseEvent = menu.showAtMouseEvent;
      menu.showAtMouseEvent = function(event, ...args) {
        this.showAtMouseEvent = showAtMouseEvent;
        // The native preview tracks pointer moves, while creation uses the release position.
        const {x, y} = canvas.posFromEvt(event);
        Object.assign(edge.to.node, {x, y});
        if (edge.path?.display && edge.path?.interaction) edge.updatePath();
        return showAtMouseEvent.call(this, event, ...args);
      };
      menu.addItem(item => item.setTitle('Add annotation').setSection('action').setIcon('sticky-note').onClick(() => {
        const {x, y} = edge.to.node;
        const node = this.addAnnotation(canvas, {x, y}, edge.to.side);
        // The native menu removes its unfinished edge on hide. Give the completed
        // connection a new ID so that cancellation cleanup cannot remove it.
        const connection = {...edge.getData(), id: crypto.randomUUID().replaceAll('-', '').slice(0, 16), toNode: node.id};
        canvas.removeEdge(edge);
        const data = canvas.getData();
        data.edges.push(connection);
        canvas.importData(data);
        canvas.requestSave();
        this.attach();
      }));
    }));
    this.registerEvent(this.app.workspace.on('canvas:node-menu', (menu, node) => {
      const canvas = node.canvas || this.canvas();
      const isGroup = node.getData().type === 'group';

      if (this.canDuplicate(canvas)) menu.addItem(item => item.setTitle('Duplicate').setIcon('copy-plus').setSection('action')
        .onClick(() => this.duplicate(canvas)));
      if (!isGroup && !canvas.readonly) {
        const branches = [
          ['Add child card (Tab)', 'child', 'git-branch'],
          ...(this.parent(canvas, node) ? [['Add sibling card (Enter)', 'sibling', 'git-fork']] : [])
        ];
        const addBranches = target => {
          for (const [title, kind, icon] of branches) {
            target.addItem(item => item.setTitle(title).setIcon(icon).setSection('action')
              .onClick(() => this.add(canvas, node, kind)));
          }
        };
        this.addSubmenu(menu, 'Mind map', 'git-branch', addBranches);
        menu.addItem(item => item.setTitle('Add follow-up card').setIcon('arrow-right').setSection('action')
          .onClick(() => this.add(canvas, node, 'next')));
      }

      if (isGroup) {
        const flowchart = this.flowchartSelection(canvas, [node]);
        if (flowchart) menu.addItem(item => item.setTitle('Arrange as Flowchart').setIcon('workflow').setSection('action')
          .onClick(() => this.arrangeAsFlowchart(canvas, flowchart)));
      }
      const selection = canvas.selection.has(node) ? canvas.selection : [node];
      menu.addItem(item => item.setTitle(isGroup ? 'Copy link to group' : 'Copy link to card').setIcon('link').setSection('clipboard')
        .onClick(() => this.copyNodeLink(canvas, node)));
      menu.addItem(item => item.setTitle('Copy as Canvas JSON').setIcon('braces').setSection('clipboard')
        .onClick(() => isGroup ? this.copyGroup(canvas, node) : this.copySelection(canvas, selection)));
    }));
    const syncSelectedHandles = event => {
      if (this.settings.connectionHandleMode !== 'selection') return;
      const canvas = this.canvas();
      if (canvas?.wrapperEl?.contains(event.target)) this.syncSelectionHandles(canvas);
    };
    this.registerDomEvent(document, 'click', syncSelectedHandles);
    this.registerDomEvent(document, 'keyup', syncSelectedHandles);
    this.registerInterval(window.setInterval(() => this.attach(), 250));
    this.attach();
  }
  addSubmenu(menu, title, icon, populate) {
    menu.addItem(item => {
      item.setTitle(title).setIcon(icon).setSection('action');
      const submenu = item.setSubmenu?.();
      if (submenu) populate(submenu);
      else item.onClick(event => {
        const fallback = new Menu();
        populate(fallback);
        fallback.showAtPosition({x: event.clientX, y: event.clientY});
      });
    });
  }
  nodeLink(canvas, node) {
    const file = canvas.view?.file;
    if (!file?.path) throw new Error('Save the canvas first.');
    const data = node.getData();
    const title = (data.label || data.text?.split('\n').find(line => line.trim()) || data.file || data.url || 'View node')
      .replace(/[#*|\[\]\r\n]/g, '').trim().slice(0, 60) || 'View node';
    return `[[${file.path}#node=${encodeURIComponent(node.id)}|${title}]]`;
  }
  async copyNodeLink(canvas, node) {
    try {
      await navigator.clipboard.writeText(this.nodeLink(canvas, node));
      new Notice('Node link copied. Paste it into a text card or note.');
    } catch (error) { new Notice(`Could not copy the node link: ${error.message}`); }
  }
  async jumpToNode(href, sourcePath) {
    try {
      const split = href.lastIndexOf('#node=');
      const path = href.slice(0, split), id = decodeURIComponent(href.slice(split + 6));
      const file = path ? this.app.metadataCache.getFirstLinkpathDest(path, sourcePath) : this.app.vault.getAbstractFileByPath(sourcePath);
      if (!file || file.extension !== 'canvas') throw new Error('The target canvas could not be found.');
      // Check before navigating so a deleted target does not move the user's view.
      let liveData;
      this.app.workspace.iterateAllLeaves(leaf => {
        if (leaf.view?.file?.path === file.path && leaf.view.canvas) liveData = leaf.view.canvas.getData();
      });
      const data = liveData || JSON.parse(await this.app.vault.cachedRead(file));
      if (!data.nodes?.some(n => n.id === id)) throw new Error('The linked node no longer exists.');
      const leaf = this.app.workspace.getLeaf(false);
      if (leaf.view?.file?.path !== file.path) await leaf.openFile(file);
      for (let attempt = 0; attempt < 40; attempt++) {
        if (leaf.view?.file?.path !== file.path) throw new Error('Navigation canceled because the active canvas changed.');
        const canvas = leaf.view?.canvas, node = canvas?.nodes.get(id);
        if (node) {
          canvas.deselectAll(); canvas.select(node);
          canvas.zoomToBbox(node.getBBox());
          canvas.wrapperEl?.focus();
          return;
        }
        await new Promise(resolve => window.setTimeout(resolve, 50));
      }
      throw new Error('The target canvas has not loaded. Try again.');
    } catch (error) { new Notice(`Could not open the linked node: ${error.message}`); }
  }
  canvas() { return this.app.workspace.activeLeaf?.view?.canvas; }
  selected(canvas) {
    if (!canvas || canvas.selection.size !== 1) return null;
    const node = [...canvas.selection][0];
    return node.getData?.().type === 'text' || node.getData?.().type === 'file' ? node : null;
  }
  selectedGroup(canvas) {
    if (!canvas || canvas.selection.size !== 1) return null;
    const node = [...canvas.selection][0];
    return node.getData?.().type === 'group' ? node : null;
  }
  canCopy(canvas) {
    if (!canvas || ![...canvas.selection].some(n => canvas.nodes.has(n.id))) return false;
    return !document.activeElement?.closest?.('input, textarea, [contenteditable="true"], .cm-editor');
  }
  selectedEdgeText(canvas) {
    return [...canvas.selection].filter(item => canvas.edges.has(item.id))
      .map(edge => edge.getData().label || '').filter(Boolean).join('\n\n');
  }
  canCopyContent(canvas) {
    if (this.canCopy(canvas)) return true;
    if (!canvas || document.activeElement?.closest?.('input, textarea, [contenteditable="true"], .cm-editor')) return false;
    return Boolean(this.selectedEdgeText(canvas));
  }
  selectionData(canvas, selected = canvas.selection) {
    const data = structuredClone(canvas.getData());
    const ids = new Set([...selected].filter(n => canvas.nodes.has(n.id)).map(n => n.id));
    const groups = data.nodes.filter(n => ids.has(n.id) && n.type === 'group');
    const nodes = data.nodes.filter(n => ids.has(n.id) || groups.some(g => n.x >= g.x && n.y >= g.y &&
      n.x + n.width <= g.x + g.width && n.y + n.height <= g.y + g.height));
    const included = new Set(nodes.map(n => n.id));
    return {nodes, edges: data.edges.filter(e => included.has(e.fromNode) && included.has(e.toNode))};
  }
  groupData(canvas, group) { return this.selectionData(canvas, [group]); }
  escapeHtml(text) {
    return String(text).replace(/[&<>"']/g, c => ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'}[c]));
  }
  nativeClipboardData(data) {
    if (!data.nodes.length) throw new Error('Select at least one node.');
    return {...data, center: {
      x: (Math.min(...data.nodes.map(n => n.x)) + Math.max(...data.nodes.map(n => n.x + n.width))) / 2,
      y: (Math.min(...data.nodes.map(n => n.y)) + Math.max(...data.nodes.map(n => n.y + n.height))) / 2
    }};
  }
  clipboardHtml(data, content) {
    // HTML carries the native fragment invisibly when the system image clipboard cannot carry
    // Obsidian's private MIME type. External plain text never contains JSON.
    const bytes = new TextEncoder().encode(JSON.stringify(data));
    let binary = ''; for (const byte of bytes) binary += String.fromCharCode(byte);
    return `<!--canvas-authoring:${btoa(binary)}--><div>${content}</div>`;
  }
  clipboardOrder(data) {
    const groups = data.nodes.filter(n => n.type === 'group');
    const parents = new Map();
    for (const node of data.nodes) {
      const parent = groups.filter(g => g.id !== node.id && g.width * g.height > node.width * node.height &&
        node.x >= g.x && node.y >= g.y && node.x + node.width <= g.x + g.width && node.y + node.height <= g.y + g.height)
        .sort((a,b) => a.width*a.height - b.width*b.height || a.id.localeCompare(b.id))[0];
      parents.set(node.id, parent?.id);
    }
    const result = [];
    const walk = (parent, depth) => {
      const children = data.nodes.filter(n => parents.get(n.id) === parent).sort((a,b) => a.y-b.y || a.x-b.x || a.id.localeCompare(b.id));
      for (const node of children) { result.push({node, depth}); if (node.type === 'group') walk(node.id, depth+1); }
    };
    walk(undefined, 0); return result;
  }
  fileLink(path, subpath = '') {
    return `obsidian://open?vault=${encodeURIComponent(this.app.vault.getName())}&file=${encodeURIComponent(path + subpath)}`;
  }
  simpleClipboardText(data) {
    return this.clipboardOrder(data).map(({node:n, depth}) => {
      if (n.type === 'group') return `${'#'.repeat(Math.min(depth+2,6))} ${n.label || 'Group'}`;
      if (n.type === 'text') return n.text;
      if (n.type === 'link') return n.url;
      return `[${n.file.split('/').pop()}](${this.fileLink(n.file, n.subpath)})`;
    }).filter(Boolean).join('\n\n');
  }
  async noteText(file, subpath) {
    const text = await this.app.vault.cachedRead(file);
    if (!subpath || subpath === '#') return text;
    const ref = decodeURIComponent(subpath.replace(/^#/, ''));
    const cache = this.app.metadataCache.getFileCache(file);
    if (ref.startsWith('^')) {
      const block = cache?.blocks?.[ref.slice(1)];
      if (!block) throw new Error(`Note block not found: ${subpath}`);
      return text.slice(block.position.start.offset, block.position.end.offset);
    }
    const headings = cache?.headings || [];
    const index = headings.findIndex(h => h.heading === ref);
    if (index < 0) throw new Error(`Note section not found: ${subpath}`);
    const start = headings[index];
    const end = headings.slice(index+1).find(h => h.level <= start.level);
    return text.slice(start.position.start.offset, end?.position.start.offset ?? text.length).trimEnd();
  }
  async imageData(file) {
    const mime = {png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',gif:'image/gif',webp:'image/webp',svg:'image/svg+xml',bmp:'image/bmp',avif:'image/avif'}[file.extension.toLowerCase()];
    if (!mime) throw new Error(`Unsupported image format: ${file.extension}`);
    const bytes = await this.app.vault.readBinary(file);
    const blob = new Blob([bytes], {type:mime});
    const url = await new Promise((resolve,reject) => {
      const reader = new FileReader(); reader.onload = () => resolve(reader.result); reader.onerror = () => reject(reader.error); reader.readAsDataURL(blob);
    });
    return {blob, url};
  }
  async pngBlob(blob) {
    if (blob.type === 'image/png') return blob;
    const url = URL.createObjectURL(blob);
    try {
      const image = new Image();
      await new Promise((resolve,reject) => { image.onload=resolve; image.onerror=()=>reject(new Error('Could not decode the image.')); image.src=url; });
      const surface = document.createElement('canvas'); surface.width=image.naturalWidth; surface.height=image.naturalHeight;
      surface.getContext('2d').drawImage(image,0,0);
      return await new Promise((resolve,reject) => surface.toBlob(b => b ? resolve(b) : reject(new Error('Could not encode the image.')), 'image/png'));
    } finally { URL.revokeObjectURL(url); }
  }
  async renderedMarkdown(text, source) {
    const element = document.createElement('div');
    await MarkdownRenderer.render(this.app, text, element, source, this);
    // Resource URLs are app-local; embed vault images for external rich-text paste.
    for (const image of element.querySelectorAll('img')) {
      const embed = image.closest('.internal-embed');
      const link = embed?.getAttribute('src') || image.getAttribute('data-href');
      if (link) {
        const file = this.app.metadataCache.getFirstLinkpathDest(link.split('#')[0], source);
        if (file && /^(png|jpe?g|gif|webp|svg|bmp|avif)$/i.test(file.extension)) image.src=(await this.imageData(file)).url;
      }
    }
    for (const a of element.querySelectorAll('a.internal-link')) {
      const link = a.getAttribute('data-href') || a.getAttribute('href');
      if (!link) continue;
      const [path,...fragment] = link.split('#');
      const file = path ? this.app.metadataCache.getFirstLinkpathDest(path,source) : this.app.vault.getAbstractFileByPath(source);
      if (file) a.href=this.fileLink(file.path,fragment.length ? '#'+fragment.join('#') : '');
    }
    return element.innerHTML;
  }
  async contentClipboard(data, source) {
    const plain=[],html=[];let image;
    for (const {node:n,depth} of this.clipboardOrder(data)) {
      if (n.type === 'group') {
        const level=Math.min(depth+2,6), title=n.label || 'Group';
        plain.push(`${'#'.repeat(level)} ${title}`);html.push(`<h${level}>${this.escapeHtml(title)}</h${level}>`);
      } else if (n.type === 'text') {
        plain.push(n.text);html.push(await this.renderedMarkdown(n.text,source));
      } else if (n.type === 'link') {
        plain.push(n.url);html.push(`<p><a href="${this.escapeHtml(n.url)}">${this.escapeHtml(n.url)}</a></p>`);
      } else if (n.type === 'file') {
        const file=this.app.vault.getAbstractFileByPath(n.file);
        if (!file) throw new Error(`File not found: ${n.file}`);
        if (/^(png|jpe?g|gif|webp|svg|bmp|avif)$/i.test(file.extension)) {
          const picture=await this.imageData(file);
          plain.push(`![${file.name}](${this.fileLink(file.path)})`);
          html.push(`<p><img src="${picture.url}" alt="${this.escapeHtml(file.name)}"></p>`);
          if (data.nodes.length===1) image=await this.pngBlob(picture.blob);
        } else if (file.extension.toLowerCase()==='md') {
          const text=await this.noteText(file,n.subpath);plain.push(text);html.push(await this.renderedMarkdown(text,file.path));
        } else {
          const url=this.fileLink(file.path,n.subpath);plain.push(`[${file.name}](${url})`);
          html.push(`<p><a href="${this.escapeHtml(url)}">${this.escapeHtml(file.name)}</a></p>`);
        }
      }
    }
    return {plain:plain.filter(Boolean).join('\n\n'),html:this.clipboardHtml(this.nativeClipboardData(data),html.join('\n')),image};
  }
  async copyContent(canvas, data = this.selectionData(canvas)) {
    try {
      if (!data.nodes.length) {
        const text=this.selectedEdgeText(canvas);
        if (text) await navigator.clipboard.writeText(text);
        return;
      }
      // Resolve the item lazily so clipboard permission is requested in the user gesture.
      const content=this.contentClipboard(data,canvas.view?.file?.path || '');
      const singleImage=data.nodes.length===1 && data.nodes[0].type==='file' && /\.(png|jpe?g|gif|webp|svg|bmp|avif)$/i.test(data.nodes[0].file);
      const formats={'text/html':content.then(c => new Blob([c.html],{type:'text/html'}))};
      if (singleImage) formats['image/png']=content.then(c => c.image);
      else formats['text/plain']=content.then(c => new Blob([c.plain],{type:'text/plain'}));
      await navigator.clipboard.write([new ClipboardItem(formats)]);
    } catch (error) { new Notice(`Could not copy content: ${error.message}`); }
  }
  async copySelection(canvas, selection) {
    try {
      const data = this.selectionData(canvas, selection);
      if (!data.nodes.length) throw new Error('Select at least one node.');
      await navigator.clipboard.writeText(JSON.stringify(data, null, 2));
      new Notice(`Copied ${data.nodes.length} ${data.nodes.length === 1 ? 'node' : 'nodes'} to the clipboard.`);
    } catch (error) { new Notice(`Could not copy: ${error.message}`); }
  }
  async copyGroup(canvas, group) {
    try {
      const data = this.groupData(canvas, group);
      await navigator.clipboard.writeText(JSON.stringify(data, null, 2));
      const references = data.nodes.filter(n => n.type === 'file').length;
      new Notice(`Copied the group and its contents${references ? ' (images and notes are file references)' : ''}`);
    } catch (error) {
      new Notice(`Could not copy the group: ${error.message}`);
    }
  }
  parseGroup(text) {
    const trimmed = text.trim();
    const fenced = trimmed.match(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i);
    const data = JSON.parse(fenced ? fenced[1] : trimmed);
    const fail = message => { throw new Error(message); };
    if (!data || !Array.isArray(data.nodes) || !Array.isArray(data.edges)) fail('Expected Canvas JSON with nodes and edges arrays.');
    const ids = new Set();
    for (const n of data.nodes) {
      if (!n || typeof n.id !== 'string' || !n.id || ids.has(n.id)) fail('Node ID is missing or duplicated.');
      ids.add(n.id);
      if (!['text', 'file', 'link', 'group'].includes(n.type)) fail('Unsupported node type.');
      if (![n.x, n.y, n.width, n.height].every(Number.isFinite) || n.width <= 0 || n.height <= 0) fail('Invalid node position or size.');
      const field = {text:'text', file:'file', link:'url', group:'label'}[n.type];
      if (n.type !== 'group' && typeof n[field] !== 'string') fail(`Node is missing ${field}`);
    }
    if (!data.nodes.length) fail('The clipboard contains no nodes.');
    const edgeIds = new Set();
    for (const e of data.edges) {
      if (!e || typeof e.id !== 'string' || edgeIds.has(e.id)) fail('Edge ID is missing or duplicated.');
      edgeIds.add(e.id);
      if (!ids.has(e.fromNode) || !ids.has(e.toNode)) fail('An edge references a node outside the selection or a missing node.');
      for (const key of ['fromSide', 'toSide']) if (e[key] !== undefined && !['top','right','bottom','left'].includes(e[key])) fail('Invalid edge side.');
      for (const key of ['fromEnd', 'toEnd']) if (e[key] !== undefined && !['none','arrow'].includes(e[key])) fail('Invalid arrow type.');
    }
    return {...data, nodes: data.nodes.map(withCurrentTextColor)};
  }
  insertGroup(canvas, data, position) {
    if (canvas.readonly) throw new Error('The canvas is read-only.');
    const current = canvas.getData();
    const minX = Math.min(...data.nodes.map(n => n.x)), minY = Math.min(...data.nodes.map(n => n.y));
    // With no mouse position (command palette), append beneath the board.
    const target = position || {x: minX, y: current.nodes.length ? Math.max(...current.nodes.map(n => n.y + n.height)) + 100 : 0};
    const dx = target.x - minX;
    let dy = target.y - minY;
    const width = Math.max(...data.nodes.map(n => n.x + n.width)) - minX;
    const height = Math.max(...data.nodes.map(n => n.y + n.height)) - minY;
    // Reserve the entire incoming frame, including whitespace, against existing groups.
    let hits;
    do {
      hits = current.nodes.filter(n => target.x < n.x + n.width + 24 && target.x + width + 24 > n.x &&
        minY + dy < n.y + n.height + 24 && minY + dy + height + 24 > n.y);
      if (hits.length) dy = Math.max(...hits.map(n => n.y + n.height + 24)) - minY;
    } while (hits.length);
    const freshId = () => crypto.randomUUID().replaceAll('-', '').slice(0, 16);
    const remap = new Map(data.nodes.map(n => [n.id, freshId()]));
    const nodes = data.nodes.map(n => ({...n, id: remap.get(n.id), x: n.x + dx, y: n.y + dy}));
    const edges = data.edges.map(e => ({...e, id: freshId(), fromNode: remap.get(e.fromNode), toNode: remap.get(e.toNode)}));
    const added = canvas.importData({nodes, edges}, false);
    canvas.deselectAll();
    for (const node of added) canvas.select(node);
    canvas.requestSave();
    this.attach();
    canvas.zoomToSelection?.();
  }
  async pasteGroup(canvas, position) {
    try {
      const data = this.parseGroup(await navigator.clipboard.readText());
      this.insertGroup(canvas, data, position);
      new Notice('Pasted as new content.');
    } catch (error) {
      new Notice(`Could not paste Canvas content: ${error.message}`);
    }
  }
  flowchartSelection(canvas, selected = canvas.selection) {
    if (canvas.readonly) return null;
    const data = this.selectionData(canvas, selected);
    const cards = new Set(data.nodes.filter(node => node.type !== 'group').map(node => node.id));
    return cards.size > 1 && data.edges.some(edge =>
      cards.has(edge.fromNode) && cards.has(edge.toNode) && !this.isConnection(edge)) ? data : null;
  }
  arrangeAsFlowchart(canvas, selection) {
    this.closeFlowchartAdjustments?.();
    const doc = canvas.wrapperEl.ownerDocument;
    const panel = doc.createElement('section');
    panel.className = 'canvas-authoring-arrange-panel';
    panel.setAttribute('aria-label', 'Adjust last flowchart arrangement');
    const header = panel.createDiv({cls: 'canvas-authoring-arrange-heading'});
    header.createSpan({text: 'Arrange as Flowchart'});
    const closeButton = header.createEl('button', {cls: 'clickable-icon', attr: {'aria-label': 'Close layout controls'}});
    setIcon(closeButton, 'x');
    const status = panel.createDiv({attr: {role: 'status', 'aria-live': 'polite'}});
    const alert = panel.createDiv({cls: 'canvas-authoring-mermaid-error', attr: {role: 'alert', hidden: ''}});
    const listeners = new doc.defaultView.AbortController();
    let revision = 0;
    let component;
    let host;
    let applied = false;
    let expected = structuredClone(canvas.getData());
    const canReplaceHistory = typeof canvas.overrideHistory === 'function' &&
      typeof canvas.requestPushHistory?.run === 'function';
    const close = () => {
      revision++;
      listeners.abort();
      clearRender();
      panel.remove();
      if (applied && !canReplaceHistory) {
        canvas.requestSave();
        canvas.requestPushHistory?.run?.();
      }
      if (this.closeFlowchartAdjustments === close) this.closeFlowchartAdjustments = undefined;
    };
    this.closeFlowchartAdjustments = close;
    closeButton.addEventListener('click', close);
    canvas.wrapperEl.appendChild(panel);
    for (const type of ['pointerdown', 'mousedown', 'click', 'dblclick', 'keydown', 'wheel']) {
      panel.addEventListener(type, event => event.stopPropagation());
    }
    const dismissOutside = event => {
      if (!panel.contains(event.target)) close();
    };
    doc.addEventListener('pointerdown', dismissOutside, {capture: true, signal: listeners.signal});
    doc.addEventListener('keydown', event => {
      if (event.key === 'Escape' || !['Shift', 'Control', 'Alt', 'Meta'].includes(event.key)) dismissOutside(event);
      if (event.key === 'Escape' && panel.contains(event.target)) close();
    }, {capture: true, signal: listeners.signal});
    const leafEvent = this.app.workspace.on('active-leaf-change', close);
    listeners.signal.addEventListener('abort', () => this.app.workspace.offref(leafEvent), {once: true});

    const groups = selection.nodes.filter(node => node.type === 'group');
    const cards = selection.nodes.filter(node => node.type !== 'group');
    const cardIds = new Set(cards.map(node => node.id));
    const cardEdges = selection.edges.filter(edge => cardIds.has(edge.fromNode) && cardIds.has(edge.toNode));
    const flowEdges = cardEdges.filter(edge => !this.isConnection(edge));
    const connectedIds = new Set(flowEdges.flatMap(edge => [edge.fromNode, edge.toNode]));
    const connected = cards.filter(node => connectedIds.has(node.id));
    const attached = new Map();
    const otherEdges = cardEdges.filter(edge => this.isConnection(edge));
    const outsideFlow = cards.filter(node => !connectedIds.has(node.id));
    for (const node of outsideFlow) {
      const links = otherEdges.filter(edge => edge.fromNode === node.id || edge.toNode === node.id);
      if (links.length !== 1) continue;
      const link = links[0];
      const anchorId = link.fromNode === node.id ? link.toNode : link.fromNode;
      if (connectedIds.has(anchorId)) attached.set(node.id, anchorId);
    }
    const stationary = outsideFlow.filter(node => !attached.has(node.id));
    let direction = detectFlowchartDirection({nodes: connected, edges: flowEdges});
    let mode = 'mermaid';
    let flowSpacing = 1;
    let branchSpacing = 1;
    const layouts = new Map();
    const clearRender = () => {
      if (component) this.removeChild(component);
      component = undefined;
      host?.remove();
      host = undefined;
    };
    const applyLayout = (nodes, edges) => {
      const live = canvas.getData();
      if (canvas.readonly || canvas.view?.canvas !== canvas || !sameFlowchartGeometry(expected, live, nodes, edges)) {
        status.textContent = '';
        alert.textContent = 'The selected layout changed. Close these controls and run Arrange as Flowchart again.';
        alert.hidden = false;
        return false;
      }
      const positions = new Map(nodes.map(node => [node.id, node]));
      const connections = new Map(edges.map(edge => [edge.id, edge]));
      const next = {
        ...live,
        nodes: live.nodes.map(node => {
          const position = positions.get(node.id);
          return position ? {...node, x: position.x, y: position.y,
              ...(node.type === 'group' ? {width: position.width, height: position.height} : {})} : node;
        }),
        edges: live.edges.map(edge => {
          const layout = connections.get(edge.id);
          return layout ? {...edge, fromSide: layout.fromSide, toSide: layout.toSide} : edge;
        })
      };
      if (JSON.stringify(next) === JSON.stringify(live)) return true;
      if (!applied) canvas.requestPushHistory?.run?.();
      canvas.importData(next);
      if (canReplaceHistory && applied) canvas.overrideHistory();
      else {
        canvas.requestSave(canReplaceHistory);
        if (canReplaceHistory) canvas.requestPushHistory.run();
      }
      applied = true;
      expected = structuredClone(canvas.getData());
      this.attach();
      return true;
    };
    const update = async () => {
      const current = ++revision;
      clearRender();
      alert.hidden = true;
      status.textContent = 'Arranging selected cards…';
      try {
        if (mode === 'tidy') {
          const selectedIds = new Set(selection.nodes.map(node => node.id));
          const obstacles = canvas.getData().nodes.filter(node => node.type !== 'group' && !selectedIds.has(node.id));
          const nodes = tidyFlowchartCards(cards, obstacles);
          if (applyLayout([...nodes, ...resizeArrangedGroups(groups, cards, nodes)], selection.edges)) status.textContent = 'Current layout tidied';
          return;
        }
        let layout = layouts.get(direction);
        if (!layout) {
          host = panel.createDiv({cls: 'markdown-rendered canvas-authoring-mermaid-measure'});
          component = new Component();
          this.addChild(component);
          const markdown = canvasToMermaid({nodes: [...connected, ...groups], edges: flowEdges}, direction);
          layout = mermaidToCanvas(unwrapMermaid(markdown));
          await MarkdownRenderer.render(this.app, markdown, host, canvas.view.file?.path || '', component);
          if (revision !== current) return;
          const matched = await this.applyRenderedMermaidLayout(host, direction, layout);
          if (revision !== current) return;
          layout.usedMermaidPositions = matched;
          layouts.set(direction, layout);
          clearRender();
        }
        const positionCards = (main, branches) => {
          const flow = positionFlowchartCards(connected, layout.nodes, direction, main, branches);
          return [...flow, ...alignFlowchartAssociations(selection.nodes, flow, attached, stationary)];
        };
        const nodes = positionCards(flowSpacing, branchSpacing);
        const byId = new Map([...nodes, ...stationary].map(node => [node.id, node]));
        const edges = cardEdges.map(edge => {
          const from = byId.get(edge.fromNode);
          const to = byId.get(edge.toNode);
          const sides = this.isConnection(edge)
            ? nearbyAssociationSides(from, to, edge)
            : flowchartConnectionSides(from, to, direction);
          return {...edge, ...sides, fromEnd: edge.fromEnd ?? 'none', toEnd: edge.toEnd ?? 'arrow'};
        });
        if (applyLayout([...nodes, ...stationary, ...resizeArrangedGroups(groups, cards, nodes)], edges)) {
          status.textContent = `${nodes.length} cards arranged` +
            (layout.usedMermaidPositions ? '' : ' · Local layout used (Mermaid positions unavailable)');
        }
      } catch (error) {
        if (revision !== current) return;
        clearRender();
        status.textContent = '';
        alert.textContent = error.message;
        alert.hidden = false;
      }
    };
    new Setting(panel).setName('Layout').addDropdown(dropdown => dropdown
      .addOption('mermaid', 'Mermaid layout').addOption('tidy', 'Tidy current layout')
      .setValue(mode).onChange(value => {
        mode = value;
        mermaidControls.hidden = mode === 'tidy';
        update();
      }));
    const mermaidControls = panel.createDiv();
    new Setting(mermaidControls).setName('Direction').addDropdown(dropdown => dropdown
      .addOption('LR', 'Left to right').addOption('TD', 'Top to bottom')
      .setValue(direction).onChange(value => {
        direction = value;
        update();
      }));
    const addSpacingSlider = (name, setSpacing) => {
      const setting = new Setting(mermaidControls).setName(name);
      const valueLabel = setting.controlEl.createSpan({text: '1×'});
      setting.addSlider(slider => {
        slider.setLimits(50, 150, 25).setValue(100);
        slider.sliderEl.setAttribute('aria-label', name);
        slider.sliderEl.addEventListener('input', () => {
          const value = slider.sliderEl.valueAsNumber / 100;
          setSpacing(value);
          valueLabel.textContent = `${value}×`;
          if (layouts.has(direction)) update();
        });
      });
    };
    addSpacingSlider('Main flow spacing', value => { flowSpacing = value; });
    addSpacingSlider('Branch spacing', value => { branchSpacing = value; });
    update();
  }
  openMermaidConverter(canvas = this.canvas(), position) {
    const modal = new Modal(this.app);
    modal.setTitle('Convert Canvas to Mermaid');
    modal.modalEl.classList.add('canvas-authoring-mermaid-modal');
    modal.contentEl.createEl('p', {text: 'Paste Canvas JSON to preview the Mermaid flowchart.'});
    const columns = modal.contentEl.createDiv({cls: 'canvas-authoring-mermaid-columns'});
    const input = columns.createEl('textarea', {
      attr: {'aria-label': 'Canvas JSON', rows: '14', spellcheck: 'false'}
    });
    const preview = columns.createDiv({cls: 'canvas-authoring-mermaid-preview canvas-authoring-mermaid-export-preview',
      attr: {'aria-label': 'Mermaid preview', role: 'region'}});
    const status = modal.contentEl.createDiv({attr: {role: 'status', 'aria-live': 'polite'}});
    const alert = modal.contentEl.createDiv({cls: 'canvas-authoring-mermaid-error', attr: {role: 'alert', hidden: ''}});
    let revision = 0;
    let timer;
    let component;
    let source = '';
    let direction = 'LR';
    let manualDirection = false;
    let directionControl;
    let copy;
    let add;
    const clearPreview = () => {
      revision++;
      clearTimeout(timer);
      if (component) this.removeChild(component);
      component = undefined;
      preview.empty();
    };
    modal.onClose = clearPreview;
    const controls = modal.contentEl.createDiv();
    const actions = new Setting(modal.contentEl).addButton(button => {
      copy = button.setButtonText('Copy Mermaid').setDisabled(true).onClick(async () => {
        try {
          await navigator.clipboard.writeText(source);
          new Notice('Mermaid copied.');
        } catch (error) {
          new Notice(`Could not copy Mermaid: ${error.message}`);
        }
      });
    });
    actions.addButton(button => {
      add = button.setButtonText('Add to Canvas').setCta().setDisabled(true).onClick(() => {
        if (!source) return;
        try {
          if (!canvas || canvas.readonly || canvas.view?.canvas !== canvas) throw new Error('Open an editable Canvas first.');
          const box = preview.querySelector('.mermaid svg')?.viewBox?.baseVal;
          const ratio = box?.width > 0 && box.height > 0 ? box.width / box.height : direction === 'LR' ? 1.6 : 0.7;
          const width = Math.round(Math.max(320, Math.min(1120, (box?.width || 640) + 48)));
          const height = Math.round(Math.max(180, Math.min(900, (width - 48) / ratio + 48)));
          const viewport = canvas.getViewportBBox();
          const target = position ?? {x: (viewport.minX + viewport.maxX - width) / 2,
            y: (viewport.minY + viewport.maxY - height) / 2};
          this.insertGroup(canvas, {nodes: [{id: 'diagram', type: 'text', text: source, x: 0, y: 0, width, height}], edges: []}, target);
          modal.close();
        } catch (error) {
          alert.textContent = error.message;
          alert.hidden = false;
        }
      });
    });
    const update = () => {
      clearPreview();
      const current = revision;
      source = '';
      copy.setDisabled(true);
      add.setDisabled(true);
      alert.hidden = true;
      input.removeAttribute('aria-invalid');
      const json = input.value.trim();
      status.textContent = json ? 'Converting Canvas JSON…' : '';
      if (!json) return;
      timer = setTimeout(async () => {
        try {
          const data = this.parseGroup(json);
          if (!manualDirection) {
            direction = detectFlowchartDirection(data);
            directionControl.setValue(direction);
          }
          source = canvasToMermaid(data, direction);
          const renderedDirection = source.split('\n')[1].endsWith('LR') ? 'Left to right' : 'Top to bottom';
          status.textContent = `${renderedDirection} · ${data.nodes.length} cards · ${data.edges.length} links`;
          copy.setDisabled(false);
          const host = preview.createDiv({cls: 'markdown-rendered'});
          component = new Component();
          this.addChild(component);
          await MarkdownRenderer.render(this.app, source, host, canvas?.view?.file?.path || '', component);
          if (revision === current) add.setDisabled(!canvas || canvas.readonly);
        } catch (error) {
          if (revision !== current) return;
          status.textContent = '';
          alert.textContent = error.message;
          alert.hidden = false;
          if (!source) input.setAttribute('aria-invalid', 'true');
        }
      }, 300);
    };
    input.addEventListener('input', update);
    new Setting(controls).setName('Direction').addDropdown(dropdown => {
      directionControl = dropdown.addOption('LR', 'Left to right').addOption('TD', 'Top to bottom')
        .setValue(direction).onChange(value => {
          direction = value;
          manualDirection = true;
          update();
        });
    });
    modal.open();
    input.focus();
  }
  importMermaid(canvas, position) {
    const modal = new Modal(this.app);
    modal.setTitle('Import Mermaid diagram');
    modal.modalEl.classList.add('canvas-authoring-mermaid-modal');
    modal.contentEl.createEl('p', {text: 'Paste a flowchart or mind map, with or without Mermaid code fences.'});
    const columns = modal.contentEl.createDiv({cls: 'canvas-authoring-mermaid-columns'});
    const input = columns.createEl('textarea', {
      attr: {'aria-label': 'Mermaid source', rows: '14', spellcheck: 'false'}
    });
    const preview = columns.createDiv({
      cls: 'canvas-authoring-mermaid-preview',
      attr: {'aria-label': 'Mermaid preview', role: 'region'}
    });
    const message = modal.contentEl.createDiv({attr: {role: 'status', 'aria-live': 'polite'}});
    message.textContent = 'Paste Mermaid source to see a preview.';
    const alert = modal.contentEl.createDiv({
      cls: 'canvas-authoring-mermaid-error', attr: {role: 'alert', hidden: ''}
    });
    const errorTitle = alert.createEl('strong');
    const errorDetail = alert.createDiv();
    const showError = (title, detail) => {
      message.hidden = true;
      alert.hidden = false;
      errorTitle.textContent = title;
      errorDetail.textContent = detail;
    };
    let revision = 0;
    let timer;
    let component;
    let pending;
    let importButton;
    let directionOverride;
    let directionControl;
    modal.onClose = () => {
      revision++;
      clearTimeout(timer);
      if (component) this.removeChild(component);
      component = undefined;
    };
    const controls = modal.contentEl.createDiv();
    new Setting(modal.contentEl).addButton(button => {
      importButton = button.setButtonText('Import').setCta().setDisabled(true).onClick(() => {
        if (!pending) return;
        try {
          this.insertGroup(canvas, pending, position);
          modal.close();
          new Notice('Mermaid diagram imported.');
        } catch (error) {
          showError('Import failed', error.message);
        }
      });
    });

    const update = () => {
      const current = ++revision;
      clearTimeout(timer);
      pending = undefined;
      importButton.setDisabled(true);
      if (component) this.removeChild(component);
      component = undefined;
      preview.empty();
      alert.hidden = true;
      errorDetail.textContent = '';
      message.hidden = false;
      input.removeAttribute('aria-invalid');
      const source = input.value.trim();
      message.textContent = source ? 'Checking Mermaid source…' : 'Paste Mermaid source to see a preview.';
      directionControl.setDisabled(true);
      if (!source) return;
      timer = setTimeout(async () => {
        let kind = '';
        try {
          let body = unwrapMermaid(source);
          const header = /^(flowchart|graph)([ \t]+)(TB|TD|BT|LR|RL)\b/;
          const originalDirection = body.match(header)?.[3];
          const direction = originalDirection && (directionOverride ?? (['LR', 'RL'].includes(originalDirection) ? 'LR' : 'TD'));
          directionControl.setDisabled(!direction);
          if (direction) {
            directionControl.setValue(direction);
            body = body.replace(header, (_, kind, space) => kind + space + direction);
          }
          const mindMap = /^mindmap\b/.test(body);
          kind = mindMap ? 'Mind map' : direction ? `Flowchart (${direction})` : '';
          const data = mindMap ? mindMapToCanvas(body) : mermaidToCanvas(body);
          message.textContent = `${kind} · Rendering preview…`;
          let matched = false;
          if (!mindMap) {
            const host = preview.createDiv({cls: 'markdown-rendered canvas-authoring-mermaid-measure'});
            component = new Component();
            this.addChild(component);
            const fence = '`'.repeat(Math.max(3, ...[...body.matchAll(/`+/g)].map(match => match[0].length + 1)));
            await MarkdownRenderer.render(this.app, `${fence}mermaid\n${body}\n${fence}`, host, canvas.view.file?.path || '', component);
            if (current !== revision) return;
            matched = await this.applyRenderedMermaidLayout(host, direction, data);
            if (current !== revision) return;
            const svg = host.querySelector('.mermaid svg');
            const renderError = host.textContent.trim().slice(0, 240);
            this.removeChild(component);
            component = undefined;
            host.remove();
            if (!matched && !svg?.querySelector('g.pele-node, g.node')) {
              throw new Error(renderError || 'Could not render a Mermaid flowchart.');
            }
          }
          data.nodes = this.fitImportedMermaidCards(canvas, data.nodes, direction, matched);
          if (data.mermaidGroups) addMermaidGroups(data);
          const validated = this.parseGroup(JSON.stringify(data));
          renderCanvasImportPreview(preview, validated);
          pending = validated;
          message.textContent = `${kind} · ${data.nodes.filter(node => node.type !== 'group').length} cards · ${data.edges.length} links` +
            (!mindMap && !matched ? ' · Using automatic Canvas placement.' : '');
          importButton.setDisabled(false);
        } catch (error) {
          if (current !== revision) return;
          input.setAttribute('aria-invalid', 'true');
          showError(kind ? `${kind}: preview unavailable` : 'Mermaid input could not be read', error.message);
        }
      }, 300);
    };
    new Setting(controls).setName('Flowchart direction').addDropdown(dropdown => {
      directionControl = dropdown.addOption('TD', 'Top to bottom').addOption('LR', 'Left to right')
        .setDisabled(true).onChange(value => {
          directionOverride = value;
          update();
        });
    });
    input.addEventListener('input', () => {
      directionOverride = undefined;
      update();
    });
    modal.open();
    input.focus();
  }
  fitImportedMermaidCards(canvas, nodes, direction, matched) {
    const doc = canvas.wrapperEl.ownerDocument;
    const probe = doc.createElement('div');
    probe.className = 'canvas-authoring-text-measure';
    const styles = doc.defaultView.getComputedStyle(canvas.wrapperEl);
    const fontSize = parseFloat(styles.getPropertyValue('--font-text-size')) || 16;
    Object.assign(probe.style, {
      boxSizing: 'border-box', height: 'auto', padding: '14px 18px',
      fontFamily: styles.getPropertyValue('--font-text').trim() || 'sans-serif',
      fontSize: `${fontSize}px`, lineHeight: '1.6',
      whiteSpace: 'pre-wrap', overflowWrap: 'anywhere'
    });
    const measure = doc.createElement('canvas').getContext('2d');
    doc.body.appendChild(probe);
    try {
      if (measure) measure.font = `${fontSize}px ${probe.style.fontFamily}`;
      const cards = nodes.map(node => {
        const longest = node.text.split('\n').reduce((max, line) =>
          Math.max(max, measure?.measureText(line).width ?? line.length * fontSize), 0);
        // Keep the renderer's wrapping width when we have real diagram coordinates.
        const width = Math.ceil(matched ? Math.max(120, node.width) : Math.max(120, Math.min(360, longest + 48)));
        probe.style.width = `${width}px`;
        probe.textContent = node.text;
        const height = Math.max(56, Math.ceil(probe.scrollHeight + 12));
        return {...node, width, height};
      });
      const boxes = nodes.map((node, i) => ({...node, id: `N${i + 1}`}));
      return positionFlowchartCards(cards, boxes, direction, 1, 1, true);
    } finally {
      probe.remove();
    }
  }
  async applyRenderedMermaidLayout(host, direction, data) {
    const doc = host.ownerDocument;
    try {
      // Mermaid can finish after MarkdownRenderer resolves.
      for (let attempt = 0; attempt < 30 && host.isConnected; attempt++) {
        const svg = host.querySelector('.mermaid svg');
        const matrix = svg?.getScreenCTM?.();
        const boxes = new Map();
        if (matrix) {
          const inverse = matrix.inverse();
          const byId = new Map(data.nodes.map(node => [node.id, node]));
          // Pele uses data-id; older Mermaid renderers encode the ID in the element ID.
          for (const el of svg.querySelectorAll('g.pele-node[data-id], g.node')) {
            const id = el.getAttribute('data-id') || el.id.match(/^flowchart-(.+)-[0-9]+$/)?.[1];
            const transform = el.getScreenCTM?.();
            if (!byId.has(id) || !transform) continue;
            const box = el.getBBox();
            const coordinates = inverse.multiply(transform);
            const start = new doc.defaultView.DOMPoint(box.x, box.y).matrixTransform(coordinates);
            const end = new doc.defaultView.DOMPoint(box.x + box.width, box.y + box.height).matrixTransform(coordinates);
            const bounds = {x: start.x, y: start.y, width: end.x - start.x, height: end.y - start.y};
            if (Object.values(bounds).every(Number.isFinite) && bounds.width > 0 && bounds.height > 0) boxes.set(id, bounds);
          }
        }
        if (boxes.size === data.nodes.length) {
          // Scale the whole diagram together to leave room for Canvas card padding.
          const scale = Math.max(1, ...[...boxes.values()].map(box => Math.max(54 / box.height, 88 / box.width)));
          const centers = new Map();
          for (const node of data.nodes) {
            const box = boxes.get(node.id);
            for (const key of ['x', 'y', 'width', 'height']) node[key] = box[key] * scale;
            centers.set(node.id, {x: node.x + node.width / 2, y: node.y + node.height / 2});
          }
          const horizontal = direction === 'LR' || direction === 'RL';
          for (const edge of data.edges) {
            if (edge.fromNode === edge.toNode) continue;
            const from = centers.get(edge.fromNode);
            const to = centers.get(edge.toNode);
            if (!from || !to) continue;
            const dx = to.x - from.x;
            const dy = to.y - from.y;
            const across = horizontal ? Math.abs(dx) >= 1 : Math.abs(dy) < 1;
            [edge.fromSide, edge.toSide] = across
              ? (dx >= 0 ? ['right', 'left'] : ['left', 'right'])
              : (dy >= 0 ? ['bottom', 'top'] : ['top', 'bottom']);
          }
          return true;
        }
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    } catch (error) {
      console.warn('Canvas Authoring: Mermaid layout unavailable', error);
    }
    return false;
  }
  canDuplicate(canvas) {
    if (!canvas || canvas.readonly || !canvas.selection.size) return false;
    const active = document.activeElement;
    if (active?.closest?.('input, textarea, [contenteditable="true"], .cm-editor')) return false;
    return [...canvas.selection].some(item => canvas.nodes.has(item.id));
  }
  duplicate(canvas) {
    if (!this.canDuplicate(canvas)) return;
    const data = structuredClone(canvas.getData());
    const ids = new Set([...canvas.selection].filter(item => canvas.nodes.has(item.id)).map(item => item.id));
    // Groups are spatial frames in JSON Canvas. Include only fully enclosed nodes.
    const groups = data.nodes.filter(n => ids.has(n.id) && n.type === 'group');
    for (const n of data.nodes) {
      if (groups.some(g => n.x >= g.x && n.y >= g.y &&
          n.x + n.width <= g.x + g.width && n.y + n.height <= g.y + g.height)) ids.add(n.id);
    }
    const originals = data.nodes.filter(n => ids.has(n.id));
    // Duplicate in place with a small offset toward the viewport center.
    // Overlap is intentional: finding empty space can send large groups far offscreen.
    const viewport = canvas.getViewportBBox();
    const centerX = (Math.min(...originals.map(n => n.x)) + Math.max(...originals.map(n => n.x + n.width))) / 2;
    const centerY = (Math.min(...originals.map(n => n.y)) + Math.max(...originals.map(n => n.y + n.height))) / 2;
    let dx = centerX > (viewport.minX + viewport.maxX) / 2 ? -32 : 32;
    let dy = centerY > (viewport.minY + viewport.maxY) / 2 ? -32 : 32;
    const hasGroups = originals.some(n => n.type === 'group');
    if (hasGroups) {
      // A group captures nodes by position: its copied footprint must stay clear.
      const minX = Math.min(...originals.map(n => n.x)), minY = Math.min(...originals.map(n => n.y));
      const maxX = Math.max(...originals.map(n => n.x + n.width)), maxY = Math.max(...originals.map(n => n.y + n.height));
      const gap = 40;
      const candidates = data.nodes.flatMap(n => [
        {dx: n.x + n.width + gap - minX, dy: 0},
        {dx: n.x - gap - maxX, dy: 0},
        {dx: 0, dy: n.y + n.height + gap - minY},
        {dx: 0, dy: n.y - gap - maxY}
      ]).filter(offset => !data.nodes.some(n =>
        minX + offset.dx < n.x + n.width + gap && maxX + offset.dx + gap > n.x &&
        minY + offset.dy < n.y + n.height + gap && maxY + offset.dy + gap > n.y));
      candidates.sort((a, b) => a.dx * a.dx + a.dy * a.dy - b.dx * b.dx - b.dy * b.dy);
      if (!candidates.length) throw new Error('Could not find space for the group duplicate.');
      ({dx, dy} = candidates[0]);
    }
    const freshId = () => crypto.randomUUID().replaceAll('-', '').slice(0, 16);
    const remap = new Map(originals.map(n => [n.id, freshId()]));
    const copies = originals.map(n => ({...withCurrentTextColor(n), id: remap.get(n.id), x: n.x + dx, y: n.y + dy}));
    // Copy internal edges only, regardless of arrow type. Never graft onto an external flow.
    const edges = data.edges.filter(e => ids.has(e.fromNode) && ids.has(e.toNode))
      .map(e => ({...e, id: freshId(), fromNode: remap.get(e.fromNode), toNode: remap.get(e.toNode)}));
    data.nodes.push(...copies); data.edges.push(...edges);
    canvas.importData(data);
    canvas.deselectAll();
    for (const n of copies) {
      const node = canvas.nodes.get(n.id);
      if (node) canvas.select(node);
    }
    canvas.requestSave();
    if (hasGroups) canvas.panTo(centerX + dx, centerY + dy);
    this.attach();
  }
  isConnection(data) {
    // JSON Canvas defaults: fromEnd=none, toEnd=arrow.
    return (data.fromEnd ?? 'none') === 'none' && (data.toEnd ?? 'arrow') === 'none';
  }
  parent(canvas, node) {
    const incoming = [...canvas.edges.values()].filter(e => {
      const d = e.getData();
      return d.toNode === node.id && this.isConnection(d);
    });
    return incoming.length === 1 ? canvas.nodes.get(incoming[0].getData().fromNode) : null;
  }
  branchDirection(canvas, node) {
    const opposite = {top: 'bottom', right: 'left', bottom: 'top', left: 'right'};
    const incoming = [];
    const outgoing = new Set();
    for (const edge of canvas.edges.values()) {
      const data = edge.getData();
      if (!this.isConnection(data)) continue;
      if (data.toNode === node.id) incoming.push(data);
      if (data.fromNode === node.id && Object.hasOwn(opposite, data.fromSide)) outgoing.add(data.fromSide);
    }
    if (incoming.length === 1) return opposite[incoming[0].toSide] ?? 'right';
    if (incoming.length === 0 && outgoing.size === 1) return outgoing.values().next().value;
    return 'right';
  }
  add(canvas, source, kind, direction = 'right') {
    if (!canvas) return;
    if (kind === 'sibling') {
      const sibling = source;
      source = this.parent(canvas, sibling);
      if (source) {
        const edge = [...canvas.edges.values()].find(e => {
          const d = e.getData();
          return d.fromNode === source.id && d.toNode === sibling.id && this.isConnection(d);
        });
        direction = edge.getData().fromSide;
      }
      if (!source) { new Notice('Select a node with exactly one arrowless incoming connection to add a sibling.'); return; }
      kind = 'child';
    }
    const data = canvas.getData();
    const original = source.getData();
    const child = kind === 'child';
    const width = child ? Math.max(200, Math.min(260, original.width * .85)) : original.width;
    const height = child ? 80 : Math.max(100, original.height);
    const gap = child ? 80 : 100;
    const vertical = direction === 'top' || direction === 'bottom';
    let x = vertical ? original.x + (original.width - width) / 2 : direction === 'left' ? original.x - width - gap : original.x + original.width + gap;
    let y = !vertical ? original.y : direction === 'top' ? original.y - height - gap : original.y + original.height + gap;
    while (data.nodes.some(n => n.type !== 'group' && x < n.x + n.width + 24 && x + width + 24 > n.x && y < n.y + n.height + 24 && y + height + 24 > n.y)) {
      const obstacles = data.nodes.filter(n => n.type !== 'group' && x < n.x + n.width + 24 && x + width + 24 > n.x && y < n.y + n.height + 24 && y + height + 24 > n.y);
      if (vertical) x = Math.max(...obstacles.map(n => n.x + n.width + 24));
      else y = Math.max(...obstacles.map(n => n.y + n.height + 24));
    }
    const id = crypto.randomUUID().replaceAll('-', '').slice(0, 16);
    data.nodes.push({ id, type: 'text', text: '', x, y, width, height, ...(original.color ? {color: original.color} : {}) });
    data.edges.push({ id: crypto.randomUUID().replaceAll('-', '').slice(0,16), fromNode: source.id, fromSide: direction, toNode: id, toSide: {right:'left', left:'right', top:'bottom', bottom:'top'}[direction], fromEnd: 'none', toEnd: child ? 'none' : 'arrow' });
    // importData updates the live canvas, including its native undo/save pipeline.
    canvas.importData(data);
    canvas.requestSave();
    window.setTimeout(() => {
      const node = canvas.nodes.get(id);
      if (!node) return;
      canvas.deselectAll(); canvas.select(node);
      node.startEditing?.();
      this.attach();
    }, 0);
  }
  attach() {
    for (const [node, observer] of this.editorObservers) if (!node.canvas.nodes.has(node.id)) {
      observer.disconnect();
      this.editorObservers.delete(node);
    }
    this.releaseConnectionUpdates();
    this.app.workspace.iterateAllLeaves(leaf => {
      const canvas = leaf.view?.canvas;
      if (!canvas) return;
      for (const node of canvas.nodes.values()) this.paintNode(node);
      this.observeMenus(canvas, leaf.view);
      this.syncTransparentChoice(canvas, leaf.view);
      this.patchCreationMenu(canvas);
      this.patchTextPaste(canvas);
      this.syncStyleButton(canvas, leaf.view);
      this.syncControls(canvas);
      this.syncSelectionHandles(canvas);
      for (const edge of canvas.edges.values()) {
        if (this.patched.has(edge)) {
          this.draw(edge);
          continue;
        }
        const original = edge.updatePath;
        if (typeof original !== 'function') continue;
        const plugin = this;
        const wrapped = function(...args) {
          const result = original.apply(this, args);
          plugin.draw(this);
          return result;
        };
        edge.updatePath = wrapped;
        this.patched.set(edge, {original, wrapped});
        // Import creates edge objects before their SVG paths are mounted.
        // Native render will call the wrapped updatePath once the edge is ready.
        this.draw(edge);
      }
      for (const [edge, record] of this.patched) if (edge.canvas === canvas && !canvas.edges.has(edge.id)) {
        if (edge.updatePath === record.wrapped) edge.updatePath = record.original;
        this.patched.delete(edge);
      }
    });
  }
  patchTextPaste(canvas) {
    if (this.pasteHandlers.has(canvas) || typeof canvas.handlePaste !== 'function') return;
    const original = canvas.handlePaste;
    const plugin = this;
    const wrapped = function(event) {
      // Keep native clipboard decoding, attachment handling, URLs and undo behavior.
      // Only the native text branch calls createTextNode synchronously; convert its rich text here.
      if (event.defaultPrevented || this.readonly ||
          this.wrapperEl.ownerDocument.activeElement !== this.wrapperEl ||
          event.clipboardData?.getData('obsidian/canvas')) return original.call(this, event);
      const create = this.createTextNode;
      this.createTextNode = function(options) {
        const text = plugin.pastedText(event.clipboardData, options.text);
        const size = !options.size && text ? plugin.pastedTextSize(this, text) : options.size;
        const node = create.call(this, {...options, text, ...(size ? {size} : {})});
        if (!options.size && text) plugin.fitPastedMarkdown(this, node, text).catch(error => {
          console.error('Canvas Authoring: measuring pasted Markdown failed', error);
          new Notice('Content pasted. Could not measure the card height.');
        });
        return node;
      };
      try { return original.call(this, event); }
      finally { this.createTextNode = create; }
    };
    canvas.handlePaste = wrapped;
    this.pasteHandlers.set(canvas, {original, wrapped});
  }
  async fitPastedMarkdown(canvas, node, text) {
    const initial = node.getData();
    const child = node.child;
    if (!child?.previewMode?.renderer || typeof node.onResizeDblclick !== 'function') {
      throw new Error('This version of Obsidian does not support fitting the node height.');
    }
    const editing = Boolean(child.editMode);
    // Native edge fitting measures the live preview, not a separate Markdown copy.
    child.showPreview(true);
    node.setIsEditing(false);
    await new Promise(resolve => child.previewMode.renderer.onRendered(resolve));
    if (!canvas.nodes.has(node.id)) return;
    const current = node.getData();
    if (current.text !== text || current.width !== initial.width || current.height !== initial.height || child.editMode) return;
    node.onResizeDblclick({preventDefault() {}}, 'bottom');
    // Keep the existing automatic-paste bounds; manual edge fitting remains unrestricted.
    const height = Math.max(48, Math.min(600, node.getData().height));
    if (height !== node.getData().height) node.resize({width: initial.width, height});
    canvas.requestSave();
    if (editing && canvas.selection.size === 1 && canvas.selection.has(node)) node.startEditing();
  }
  pastedText(clipboard, plainText) {
    if (!clipboard) return plainText;
    const html = clipboard.getData('text/html');
    // Obsidian's editor marks its own source copies: the plain text already is Markdown.
    if (html.includes('<!-- obsidian -->') && clipboard.getData('text/plain')) return plainText;
    const markdown = clipboard.getData('text/markdown');
    if (markdown) return markdown;
    if (!html || this.app.vault.getConfig('autoConvertHtml') === false) return plainText;
    // Use the same public converter as Obsidian's editor, including its table rules.
    return htmlToMarkdown(html) || plainText;
  }
  pastedTextSize(canvas, text) {
    const doc = canvas.wrapperEl.ownerDocument;
    // Measure outside the zoomed canvas so zoom never changes the saved dimensions.
    // Use source text: it also leaves room for Markdown syntax while editing.
    const probe = doc.createElement('div');
    probe.className = 'canvas-authoring-text-measure';
    probe.textContent = text.replace(/\r\n?/g, '\n');
    doc.body.appendChild(probe);
    try {
      const style = doc.defaultView.getComputedStyle(probe);
      const fontSize = parseFloat(style.fontSize);
      const padding = 40;
      const measure = doc.createElement('canvas').getContext('2d');
      measure.font = style.font;
      const lines = probe.textContent.split('\n');
      const longest = lines.reduce((width, line) => Math.max(width, measure.measureText(line).width), 0);
      // Readable width tiers, expressed in the current font's full-width characters.
      const length = measure.measureText(probe.textContent.replace(/\s/g, '')).width / fontSize;
      const columns = length <= 60 ? 18 : length <= 400 ? 26 : 34;
      const width = Math.ceil(Math.max(200, Math.min(600, columns * fontSize + padding, longest + padding)));
      return {width, height: 48};
    } finally { probe.remove(); }
  }
  patchCreationMenu(canvas) {
    if (this.creationMenus.has(canvas)) return;
    const original = canvas.showCreationMenu;
    if (typeof original !== 'function') return;
    const plugin = this;
    const wrapped = function(menu, position, size) {
      const firstCreationIndex = Array.isArray(menu.items) ? menu.items.length : undefined;
      const result = original.call(this, menu, position, size);
      if (!this.readonly) {
        let annotation;
        menu.addItem(item => {
          annotation = item;
          item.setTitle('Add annotation').setSection('create').setIcon('sticky-note')
            .onClick(() => plugin.addAnnotation(this, position, undefined, size));
        });
        // Insert after the first native creation item (Add card), irrespective of locale.
        if (firstCreationIndex !== undefined && menu.items[firstCreationIndex]?.section === 'create') {
          const annotationIndex = menu.items.indexOf(annotation);
          if (annotationIndex > firstCreationIndex + 1) {
            menu.items.splice(annotationIndex, 1);
            menu.items.splice(firstCreationIndex + 1, 0, annotation);
          }
        }
        menu.addItem(item => item.setTitle('Convert Canvas to Mermaid…').setIcon('git-branch').setSection('clipboard')
          .onClick(() => plugin.openMermaidConverter(this, position)));
        menu.addItem(item => item.setTitle('Import Mermaid diagram…').setIcon('git-branch').setSection('clipboard')
          .onClick(() => plugin.importMermaid(this, position)));
        menu.addItem(item => item.setTitle('Paste Canvas JSON').setIcon('clipboard-paste').setSection('clipboard')
          .onClick(() => plugin.pasteGroup(this, position)));
      }
      return result;
    };
    canvas.showCreationMenu = wrapped;
    this.creationMenus.set(canvas, {original, wrapped});
  }
  addAnnotation(canvas, position, anchor, size) {
    const box = canvas.getViewportBBox();
    const node = canvas.createTextNode({
      pos: position || {x: (box.minX + box.maxX) / 2, y: (box.minY + box.maxY) / 2},
      size, position: position ? anchor : 'center', text: '', focus: true
    });
    node.setData({...node.getData(), color: 'transparent'});
    canvas.requestSave();
    this.attach();
    return node;
  }
  paintNode(node) {
    let data = node.getData();
    const el = node.nodeEl;
    if (!el) return;
    el.classList.toggle('canvas-authoring-transparent', data.color === 'transparent');
    const emptyTransparentText = data.type === 'text' && data.color === 'transparent' && !data.text?.trim();
    el.classList.toggle('canvas-authoring-empty-text', emptyTransparentText);
    let placeholder = node.containerEl?.querySelector(':scope > .canvas-authoring-empty-placeholder');
    if (emptyTransparentText && node.containerEl && !placeholder) {
      placeholder = el.ownerDocument.createElement('div');
      placeholder.className = 'canvas-authoring-empty-placeholder';
      placeholder.textContent = 'Double-click to enter text';
      placeholder.setAttribute('aria-hidden', 'true');
      node.containerEl.appendChild(placeholder);
    }
    if (!emptyTransparentText) placeholder?.remove();
    // Observe editor creation before the next paint, rather than waiting for attach's timer.
    if (!this.editorObservers.has(node) && node.containerEl) {
      const observer = new el.ownerDocument.defaultView.MutationObserver(records => {
        if (records.some(record => [...record.addedNodes].some(added => added.nodeType === 1 &&
            (added.matches('iframe.embed-iframe.is-controlled') || added.querySelector('iframe.embed-iframe.is-controlled'))))) {
          this.paintNode(node);
        }
      });
      observer.observe(node.containerEl, {childList: true, subtree: true});
      this.editorObservers.set(node, observer);
    }
    const textColor = getTextColor(data);
    el.classList.toggle('canvas-authoring-font-color', Boolean(textColor));
    if (textColor) el.style.setProperty('--authoring-font-color', /^[1-6]$/.test(textColor) ? `var(--canvas-color-${textColor})` : textColor);
    else el.style.removeProperty('--authoring-font-color');
    // Canvas editors live in same-origin iframes; outer snippet selectors cannot reach them.
    const themeSurface = el.ownerDocument.defaultView.getComputedStyle(el).getPropertyValue('--claude-note-surface').trim();
    el.classList.toggle('canvas-authoring-editor-surface', Boolean(themeSurface));
    for (const iframe of el.querySelectorAll('iframe.embed-iframe.is-controlled')) {
      if (!this.editorFrames.has(iframe)) {
        this.editorFrames.add(iframe);
        this.registerDomEvent(iframe, 'load', () => this.paintNode(node));
      }
      const doc = iframe.contentDocument;
      if (!doc?.head) continue;
      let style = doc.getElementById('canvas-authoring-editor-surface');
      if (!themeSurface) { style?.remove(); iframe.classList.remove('canvas-authoring-surface-ready'); continue; }
      if (!style) {
        style = doc.createElement('style');
        style.id = 'canvas-authoring-editor-surface';
        doc.head.appendChild(style);
      }
      const surface = data.color === 'transparent' ? 'transparent' :
        el.ownerDocument.defaultView.getComputedStyle(node.containerEl).backgroundColor;
      const outerStyle = el.ownerDocument.defaultView.getComputedStyle(node.contentEl || node.containerEl);
      // The embed container's inherited color can be muted; resolve the actual
      // text token explicitly instead of copying that container color.
      const inkProbe = el.ownerDocument.createElement('span');
      inkProbe.style.color = 'var(--text-normal)';
      (node.contentEl || node.containerEl).appendChild(inkProbe);
      const ink = el.ownerDocument.defaultView.getComputedStyle(inkProbe).color;
      inkProbe.remove();
      const muted = textColor ? ink : outerStyle.getPropertyValue('--text-muted').trim();
      const themeCss = `:root, body, .markdown-source-view, .cm-editor, .cm-content, .cm-line {
          color-scheme: light;
          --background-primary: ${surface} !important;
          --background-primary-alt: ${surface} !important;
          --text-normal: ${ink} !important;
          --text-muted: ${muted} !important;
          --text-faint: ${muted} !important;
          --h1-color: ${ink} !important; --h2-color: ${ink} !important;
          --h3-color: ${ink} !important; --h4-color: ${ink} !important;
          --h5-color: ${ink} !important; --h6-color: ${ink} !important;
          --bold-color: ${ink} !important; --italic-color: ${ink} !important;
        }
        html, body, .markdown-source-view, .cm-editor, .cm-scroller, .cm-gutters { background-color: transparent !important; }
        body, .markdown-source-view, .cm-content, .cm-line { color: ${ink} !important; }
        .cm-cursor { border-left-color: ${ink} !important; }`;
      if (style.textContent !== themeCss) style.textContent = themeCss;
      iframe.classList.add('canvas-authoring-surface-ready');
    }
  }
  setTextColor(canvas, node, color) {
    const data = {...node.getData()};
    delete data.fontColor;
    if (color) data.textColor = color;
    else delete data.textColor;
    node.setData(data);
    canvas.requestSave();
    this.paintNode(node);
  }
  setCardSurface(canvas, node, transparent) {
    const data = {...node.getData()};
    if ((data.color === 'transparent') === transparent) return;
    if (transparent) {
      this.previousCardColors.set(node, data.color);
      data.color = 'transparent';
    } else {
      const previous = this.previousCardColors.get(node);
      if (previous) data.color = previous;
      else delete data.color;
    }
    this.cardSurfaceTransitions.set(node, {transparent, started: Date.now()});
    node.setData(data);
    this.paintNode(node);
    canvas.requestSave();
  }
  toggleFontPalette(canvas, node, button, keyboard) {
    const wasOpen = this.fontPalette?.button === button;
    this.fontPalette?.close();
    if (wasOpen) return;

    const toolbar = button.parentElement;
    if (toolbar.querySelector('.canvas-submenu .canvas-color-picker-item')) {
      const nativeButton = [...toolbar.querySelectorAll(':scope > .clickable-icon.is-active')]
        .find(control => control !== button);
      nativeButton?.click();
    }

    const doc = button.ownerDocument;
    const palette = doc.createElement('div');
    palette.className = 'canvas-submenu canvas-authoring-font-palette';
    palette.setAttribute('role', 'group');
    palette.setAttribute('aria-label', 'Text colors');

    const listeners = new AbortController();
    const {signal} = listeners;
    const close = () => {
      listeners.abort();
      palette.remove();
      button.classList.remove('is-active');
      button.setAttribute('aria-expanded', 'false');
      this.fontPalette = undefined;
    };
    this.fontPalette = {canvas, node, button, close};
    button.classList.add('is-active');
    button.setAttribute('aria-expanded', 'true');

    const colors = [['Default', undefined], ['Red', '1'], ['Orange', '2'], ['Yellow', '3'], ['Green', '4'], ['Cyan', '5'], ['Purple', '6']];
    let selected;
    for (const [name, color] of colors) {
      const swatch = doc.createElement('div');
      const active = getTextColor(node.getData()) === color;
      swatch.className = 'canvas-color-picker-item canvas-authoring-font-swatch';
      const ink = color ? `var(--canvas-color-${color})` : 'var(--text-normal)';
      swatch.style.setProperty('--canvas-color', ink);
      swatch.style.backgroundColor = `color-mix(in srgb, ${ink} 22%, var(--background-primary))`;
      swatch.style.borderColor = `color-mix(in srgb, ${ink} 45%, transparent)`;
      if (active) swatch.classList.add('is-active');
      swatch.tabIndex = 0;
      swatch.setAttribute('role', 'button');
      swatch.setAttribute('aria-label', name);
      swatch.setAttribute('aria-pressed', String(active));
      if (typeof setTooltip === 'function') setTooltip(swatch, name, {placement: 'top'});
      if (active) selected = swatch;
      swatch.addEventListener('click', event => {
        event.stopPropagation();
        if (!canvas.readonly && this.selected(canvas) === node) this.setTextColor(canvas, node, color);
        close();
        if (event.detail === 0) button.focus({preventScroll: true});
      });
      swatch.addEventListener('keydown', event => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        event.stopPropagation();
        swatch.click();
      });
      palette.appendChild(swatch);
    }

    palette.addEventListener('pointerdown', event => event.stopPropagation());
    button.parentElement.appendChild(palette);
    const closeOutside = event => {
      if (!palette.contains(event.target) && !button.contains(event.target)) close();
    };
    doc.addEventListener('pointerdown', closeOutside, {capture: true, signal});
    doc.addEventListener('click', closeOutside, {capture: true, signal});
    doc.addEventListener('keydown', event => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      close();
      button.focus({preventScroll: true});
    }, {capture: true, signal});
    if (keyboard) (selected || palette.firstElementChild).focus({preventScroll: true});
  }
  observeMenus(canvas, view) {
    if (this.menuObservers.has(canvas)) return;
    const root = view.containerEl;
    const selector = '.canvas-menu, .canvas-card-menu, .canvas-color-picker';
    const relevant = element => element?.nodeType === 1 &&
      (element.matches(selector + ', .canvas-color-picker-item') || element.querySelector(selector + ', .canvas-color-picker-item'));
    const observer = new root.ownerDocument.defaultView.MutationObserver(records => {
      if (!records.some(record => record.target.closest?.(selector) ||
          [...record.addedNodes, ...record.removedNodes].some(relevant))) return;
      // Mutation callbacks run before rendering; don't observe our own button additions.
      observer.disconnect();
      try {
        this.syncTransparentChoice(canvas, view);
        this.syncStyleButton(canvas, view);
      } finally { observer.observe(root, {childList: true, subtree: true}); }
    });
    observer.observe(root, {childList: true, subtree: true});
    this.menuObservers.set(canvas, observer);
  }
  syncTransparentChoice(canvas, view) {
    const palettes = new Set([...view.containerEl.querySelectorAll('.canvas-color-picker-item')].map(el => el.parentElement));
    for (const palette of palettes) {
      if (palette.classList.contains('canvas-authoring-font-palette')) continue;
      const selected = [...canvas.selection];
      const transparent = selected.length > 0 && selected.every(node => node.getData().color === 'transparent');
      const existing = palette.querySelector('.canvas-authoring-transparent-choice');
      if (existing) {
        existing.classList.toggle('is-active', transparent);
        if (transparent) palette.querySelectorAll('.canvas-color-picker-item:not(.canvas-authoring-transparent-choice)').forEach(el => el.classList.remove('is-active'));
        continue;
      }
      // Native picker treats the unsupported transparent value as a custom black.
      // The extension owns its swatch and selection state instead.
      if (transparent) palette.querySelectorAll('.canvas-color-picker-item').forEach(el => el.classList.remove('is-active'));
      const option = document.createElement('div');
      option.className = 'canvas-color-picker-item canvas-authoring-transparent-choice';
      option.classList.toggle('is-active', transparent);
      option.setAttribute('role', 'button'); option.tabIndex = 0;
      option.title = 'Transparent background and border'; option.setAttribute('aria-label', 'Transparent background and border');
      const apply = () => {
        if (canvas.readonly) return;
        for (const node of canvas.selection) {
          if (!canvas.nodes.has(node.id)) continue;
          node.setData({...node.getData(), color: 'transparent'});
          this.paintNode(node);
        }
        canvas.requestSave();
        palette.querySelectorAll('.canvas-color-picker-item').forEach(el => el.classList.remove('is-active'));
        option.classList.add('is-active');
      };
      option.addEventListener('click', event => { event.stopPropagation(); apply(); });
      option.addEventListener('keydown', event => {
        if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); apply(); }
      });
      palette.appendChild(option);
    }
  }
  syncStyleButton(canvas, view) {
    const controls = canvas.cardMenuEl || view.containerEl.querySelector('.canvas-card-menu');
    if (controls && !canvas.readonly && !controls.querySelector('.canvas-authoring-new-note')) {
      const add = document.createElement('div');
      add.setAttribute('role', 'button');
      add.tabIndex = 0;
      add.className = 'canvas-card-menu-button canvas-authoring-new-note';
      add.setAttribute('aria-label', 'Add annotation');
      if (typeof setTooltip === 'function') {
        setTooltip(add, 'Add annotation', {placement: 'top'});
      } else {
        add.setAttribute('data-tooltip-position', 'top');
      }
      setIcon(add, 'type');
      add.addEventListener('click', event => { event.stopPropagation(); this.addAnnotation(canvas); });
      add.addEventListener('keydown', event => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault(); this.addAnnotation(canvas);
        }
      });
      controls.appendChild(add);
    }
    const toolbar = view.containerEl.querySelector('.canvas-menu');
    if (!toolbar) return;
    const node = this.selected(canvas);
    if (this.fontPalette?.canvas === canvas &&
        (this.fontPalette.node !== node || !this.fontPalette.button.isConnected || canvas.readonly)) {
      this.fontPalette.close();
    }
    let button = toolbar.querySelector('.canvas-authoring-style');
    let surface = toolbar.querySelector('.canvas-authoring-card-surface');
    const refreshPosition = () => {
      // Re-measure with the new controls while retaining the native menu contents.
      if (canvas.menu?.menuEl === toolbar) canvas.menu.render?.(false);
    };
    if (!node || node.getData().type !== 'text') {
      button?.remove();
      surface?.remove();
      if (button || surface) refreshPosition();
      return;
    }
    const controlsChanged = !button || !surface;
    if (!button) {
      button = document.createElement('button');
      button.className = 'clickable-icon canvas-authoring-style';
      button.type = 'button';
      setTooltip(button, 'Text color', {placement: 'top'});
      button.setAttribute('aria-expanded', 'false');
      setIcon(button, 'type');
      button.addEventListener('pointerdown', event => {
        if (event.button === 0) event.preventDefault();
        event.stopPropagation();
      });
      button.addEventListener('click', event => {
        event.stopPropagation();
        const current = this.selected(canvas);
        if (current?.getData().type === 'text' && !canvas.readonly) this.toggleFontPalette(canvas, current, button, event.detail === 0);
      });
      toolbar.appendChild(button);
    }
    if (!surface) {
      surface = toolbar.ownerDocument.createElement('div');
      surface.className = 'canvas-authoring-card-surface';
      surface.setAttribute('role', 'group');
      setTooltip(surface, 'Card style', {placement: 'top'});
      surface.createSpan({cls: 'canvas-authoring-card-surface-thumb', attr: {'aria-hidden': 'true'}});
      surface.addEventListener('pointerdown', event => event.stopPropagation());
      surface.addEventListener('keydown', event => event.stopPropagation());
      for (const [label, transparent] of [['Card', false], ['Text', true]]) {
        const option = surface.ownerDocument.createElement('button');
        option.type = 'button';
        option.textContent = label;
        option.addEventListener('click', event => {
          event.stopPropagation();
          const current = this.selected(canvas);
          if (!canvas.readonly && current?.getData().type === 'text') {
            this.setCardSurface(canvas, current, transparent);
            this.syncStyleButton(canvas, view);
          }
        });
        surface.appendChild(option);
      }
      toolbar.appendChild(surface);
    }
    if (controlsChanged) refreshPosition();
    const transparent = node.getData().color === 'transparent';
    surface.classList.toggle('is-transparent', transparent);
    const thumb = surface.querySelector('.canvas-authoring-card-surface-thumb');
    const transition = this.cardSurfaceTransitions.get(node);
    if (transition?.transparent === transparent && surface.lastSurfaceTransition !== transition &&
        Date.now() - transition.started < 220 &&
        !surface.ownerDocument.defaultView.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      surface.lastSurfaceTransition = transition;
      for (const animation of thumb.getAnimations()) animation.cancel();
      thumb.animate([
        {transform: transparent ? 'translateX(0)' : 'translateX(100%)'},
        {transform: transparent ? 'translateX(100%)' : 'translateX(0)'}
      ], {duration: 170, easing: 'ease-in-out'});
    }
    for (const [index, option] of [...surface.querySelectorAll('button')].entries()) {
      option.setAttribute('aria-pressed', String(transparent === Boolean(index)));
      option.disabled = canvas.readonly;
    }
  }
  // Reuse native hit testing, pan, cancellation and the empty-space creation menu.
  // Only this gesture's edge ends differ from the native flow connector.
  startConnection(event, canvas, node, direction, button) {
    if (canvas.readonly || !event.isPrimary || event.button !== 0) return;
    if (typeof node.onConnectionPointerdown !== 'function') {
      new Notice('This version of Obsidian does not support this connection action.'); return;
    }
    this.cancelConnectionStart?.();
    button.connectionDragged = false;
    const original = canvas.addEdge, plugin = this, win = button.ownerDocument.defaultView;
    const cleanup = () => {
      if (canvas.addEdge === wrapped) canvas.addEdge = original;
      win.removeEventListener('pointerup', release);
      win.removeEventListener('pointercancel', release);
      win.removeEventListener('blur', cleanup);
      win.removeEventListener('keydown', escape);
      if (plugin.cancelConnectionStart === cleanup) plugin.cancelConnectionStart = null;
    };
    const release = e => { if (e.pointerId === event.pointerId) cleanup(); };
    const escape = e => { if (e.key === 'Escape') cleanup(); };
    const wrapped = function(edge, ...args) {
      // Ignore unrelated additions while waiting for the native drag threshold.
      if (edge.from?.node !== node || edge.from?.side !== direction) return original.call(this, edge, ...args);
      cleanup();
      button.connectionDragged = true;
      const update = edge.update;
      const association = function(from, to) {
        const result = update.call(this, {...from, end: 'none'}, {...to, end: 'none'});
        plugin.draw(this);
        return result;
      };
      edge.update = association;
      plugin.connectionUpdates.set(edge, {original: update, wrapped: association});
      const result = original.call(this, edge, ...args);
      association.call(edge, edge.from, edge.to);
      plugin.draw(edge);
      return result;
    };
    canvas.addEdge = wrapped;
    this.cancelConnectionStart = cleanup;
    win.addEventListener('pointerup', release);
    win.addEventListener('pointercancel', release);
    win.addEventListener('blur', cleanup);
    win.addEventListener('keydown', escape);
    try { node.onConnectionPointerdown(event, direction); }
    catch (error) { cleanup(); throw error; }
  }
  releaseConnectionUpdates() {
    for (const [edge, record] of this.connectionUpdates) {
      const canvas = edge.canvas;
      if (canvas.edges.has(edge.id) && (canvas.isDragging || !canvas.nodes.has(edge.to?.node?.id))) continue;
      if (edge.update === record.wrapped) edge.update = record.original;
      this.connectionUpdates.delete(edge);
    }
  }
  syncSelectionHandles(canvas) {
    const enabled = this.settings.connectionHandleMode === 'selection';
    const showChild = this.settings.mindMapHandles;
    canvas.wrapperEl?.classList.toggle('canvas-authoring-selection-handles', enabled);
    for (const [owner, record] of this.selectionHandles) {
      if (owner.view?.containerEl?.isConnected) continue;
      record.events.abort();
      record.overlay.remove();
      this.selectionHandles.delete(owner);
    }
    const selected = enabled && !canvas.readonly && canvas.selection.size === 1
      ? canvas.selection.values().next().value : null;
    const node = selected && canvas.nodes.get(selected.id) === selected &&
      selected.nodeEl?.isConnected &&
      typeof selected.onConnectionPointerdown === 'function' ? selected : null;
    let record = this.selectionHandles.get(canvas);
    if (record && (record.node !== node || record.showChild !== showChild ||
        record.overlay.parentElement !== node?.nodeEl)) {
      record.events.abort();
      record.overlay.remove();
      this.selectionHandles.delete(canvas);
      record = null;
    }
    if (!node) return;
    if (!record) {
      const doc = node.nodeEl.ownerDocument, win = doc.defaultView;
      const overlay = doc.createElement('div');
      overlay.className = 'canvas-authoring-selected-points';
      const events = new win.AbortController();
      const isGroup = node.getData().type === 'group';
      for (const side of ['top', 'right', 'bottom', 'left']) {
        for (const kind of showChild ? ['next', 'child'] : ['next']) {
          const button = doc.createElement('button');
          button.className = 'canvas-node-connection-point canvas-authoring-selected-point';
          button.type = 'button';
          button.dataset.side = side;
          button.dataset.kind = kind;
          const label = isGroup
            ? (kind === 'child' ? 'Drag to connect without an arrow' : 'Drag to connect with an arrow')
            : (kind === 'child' ? 'Add child card' : 'Add follow-up card');
          button.setAttribute('aria-label', `${label} (${side})`);
          let moved = false;
          const isCurrent = () => canvas.selection.size === 1 && canvas.selection.has(node) && !canvas.readonly;
          button.addEventListener('pointerdown', event => {
            event.stopPropagation();
            if (!isCurrent() || event.button !== 0 || !event.isPrimary) return;
            moved = false;
            const {pointerId, clientX, clientY} = event;
            const track = new win.AbortController();
            const stop = () => track.abort();
            events.signal.addEventListener('abort', stop, {once: true, signal: track.signal});
            const options = {capture: true, signal: track.signal};
            const check = next => {
              if (next.pointerId !== pointerId) return;
              moved ||= Math.hypot(next.clientX - clientX, next.clientY - clientY) >= 4;
              if (next.type !== 'pointermove') stop();
            };
            for (const type of ['pointermove', 'pointerup', 'pointercancel']) win.addEventListener(type, check, options);
            win.addEventListener('blur', stop, options);
            if (kind === 'child') this.startConnection(event, canvas, node, side, button);
            else node.onConnectionPointerdown(event, side);
          });
          button.addEventListener('dblclick', event => event.stopPropagation());
          button.addEventListener('click', event => {
            event.preventDefault();
            event.stopPropagation();
            if (!isGroup && isCurrent() && (event.detail === 0 || (!moved && !button.connectionDragged))) {
              this.add(canvas, node, kind, side);
            }
          });
          overlay.appendChild(button);
        }
      }
      node.nodeEl.appendChild(overlay);
      record = {node, overlay, events, showChild};
      this.selectionHandles.set(canvas, record);
    }
    const width = node.nodeEl.offsetWidth;
    const zoom = width ? node.nodeEl.getBoundingClientRect().width / width : 1;
    if (zoom > 0) {
      const unit = `${1 / zoom}px`;
      if (record.overlay.style.getPropertyValue('--canvas-authoring-handle-unit') !== unit) {
        record.overlay.style.setProperty('--canvas-authoring-handle-unit', unit);
      }
      for (const button of record.overlay.querySelectorAll('[data-kind="child"]')) {
        const diameter = button.offsetWidth;
        const side = button.dataset.side;
        const length = side === 'left' || side === 'right' ? node.height : node.width;
        const {center} = branchPlacement(length, diameter);
        const offset = `${Math.max(diameter * (1 - BRANCH_PLACEMENT.allowedOverlap), center)}px`;
        if (button.style.getPropertyValue('--canvas-authoring-along-edge') !== offset) {
          button.style.setProperty('--canvas-authoring-along-edge', offset);
        }
      }
    }
  }
  syncControls(canvas) {
    const layer = canvas.nodeInteractionLayer;
    const interaction = layer?.interactionEl;
    if (!interaction) return;

    for (const [owner, record] of this.controls) {
      if (owner !== canvas && !owner.view?.containerEl?.isConnected ||
          owner === canvas && record.interaction !== interaction) {
        for (const button of record.buttons) button.remove();
        this.controls.delete(owner);
      }
    }
    const getTarget = () => {
      const node = layer.target;
      return this.settings.mindMapHandles && !canvas.readonly && typeof node?.onConnectionPointerdown === 'function' ? node : null;
    };
    let record = this.controls.get(canvas);
    if (!record) {
      const buttons = [];
      const labels = {top: 'above', right: 'to the right', bottom: 'below', left: 'to the left'};
      for (const [direction, label] of Object.entries(labels)) {
        const resizer = interaction.querySelector(`.canvas-node-resizer[data-resize="${direction}"]`);
        if (!resizer) continue;
        const button = interaction.ownerDocument.createElement('button');
        button.className = 'canvas-node-connection-point canvas-authoring-add';
        button.dataset.side = direction;
        button.type = 'button';
        button.setAttribute('aria-label', `Add a child node ${label}`);
        // The outside handle and its hover bridge sit beyond the native node hit area.
        button.addEventListener('pointermove', event => {
          if (button.classList.contains('is-outside') && event.buttons === 0) event.stopPropagation();
        });
        button.addEventListener('pointerdown', event => {
          event.stopPropagation();
          const node = getTarget();
          if (node) this.startConnection(event, canvas, node, direction, button);
        });
        button.addEventListener('dblclick', event => event.stopPropagation());
        button.addEventListener('click', event => {
          event.preventDefault();
          event.stopPropagation();
          const dragged = button.connectionDragged;
          button.connectionDragged = false;
          if (dragged && event.detail !== 0) return;
          const node = getTarget();
          if (node) this.add(canvas, node, 'child', direction);
        });
        resizer.appendChild(button);
        buttons.push(button);
      }
      record = {interaction, buttons};
      this.controls.set(canvas, record);
    }
    const node = getTarget();
    for (const button of record.buttons) {
      button.hidden = !node;
      if (!node || !interaction.isConnected) continue;
      const native = button.parentElement.querySelector('.canvas-node-connection-point:not(.canvas-authoring-add)');
      const diameter = native?.offsetWidth;
      if (!diameter) continue;
      const horizontal = button.dataset.side === 'top' || button.dataset.side === 'bottom';
      const length = horizontal ? node.width : node.height;
      const {center, outside} = branchPlacement(length, diameter);
      button.classList.toggle('is-outside', outside);
      button.style.setProperty('--branch-edge-offset', `${center - diameter / 2}px`);
    }
  }
  refreshFlowLines() {
    this.app.workspace.iterateAllLeaves(leaf => {
      const canvas = leaf.view?.canvas;
      if (!canvas) return;
      for (const edge of canvas.edges.values()) {
        // Obsidian initializes SVG paths lazily for edges outside the viewport.
        if (!edge.path?.display || !edge.path?.interaction ||
            !edge.from?.node || !edge.to?.node || this.isConnection(edge.getData())) continue;
        edge.updatePath();
        if (!this.patched.has(edge)) this.draw(edge);
      }
    });
  }
  draw(edge) {
    const data = edge.getData();
    const connection = this.isConnection(data);
    if (!connection && this.settings.flowLineStyle === 'native') return;
    const edgePath = edge.path;
    if (!edgePath || !edge.from?.node || !edge.to?.node) return;
    // Path elements may be mounted in separate steps while pasted edges import.
    // Cache the path object once and skip whichever SVG element is not ready yet.
    const endpoint = end => {
      const box = end.node.getBBox();
      const x = (box.minX + box.maxX) / 2, y = (box.minY + box.maxY) / 2;
      return {left:{x:box.minX,y}, right:{x:box.maxX,y}, top:{x,y:box.minY}, bottom:{x,y:box.maxY}}[end.side];
    };
    const a = endpoint(edge.from), b = endpoint(edge.to);
    if (!a || !b) return;
    const fromSide = edge.from.side, toSide = edge.to.side;
    const path = connection
      ? orthogonalCanvasPath(a, b, data.fromSide, data.toSide)
      // Native arrowheads are separate polygons. End the stroke inside their base.
      : mermaidFlowPath(
          edge.from.end === 'arrow' ? edge.bezier?.from : a,
          edge.to.end === 'arrow' ? edge.bezier?.to : b,
          fromSide, toSide);
    if (!path) return;
    for (const element of [edgePath.display, edgePath.interaction]) {
      if (element && element.getAttribute('d') !== path) element.setAttribute('d', path);
    }
  }
  updateThemeClass() {
    document.body.classList.toggle('canvas-authoring-claude-theme', this.settings.claudeCanvasTheme);
    document.body.classList.toggle('canvas-authoring-grid-dots',
      this.settings.claudeCanvasTheme && this.settings.claudeCanvasGridDots);
  }
  onunload() {
    this.closeFlowchartAdjustments?.();
    this.fontPalette?.close();
    document.body.classList.remove('canvas-authoring-claude-theme', 'canvas-authoring-grid-dots');
    document.querySelectorAll('.canvas-authoring-selection-handles').forEach(el =>
      el.classList.remove('canvas-authoring-selection-handles'));
    for (const {overlay, events} of this.selectionHandles.values()) {
      events.abort();
      overlay.remove();
    }
    this.selectionHandles.clear();
    for (const observer of this.menuObservers.values()) observer.disconnect();
    this.menuObservers.clear();
    for (const observer of this.editorObservers.values()) observer.disconnect();
    this.editorObservers.clear();
    document.querySelectorAll('.canvas-authoring-editor-surface').forEach(el => el.classList.remove('canvas-authoring-editor-surface'));
    this.cancelConnectionStart?.();
    this.app.workspace.iterateAllLeaves(leaf => {
      for (const iframe of leaf.view?.containerEl?.querySelectorAll('iframe.embed-iframe.is-controlled') || []) {
        iframe.contentDocument?.getElementById('canvas-authoring-editor-surface')?.remove();
        iframe.classList.remove('canvas-authoring-surface-ready');
      }
    });
    for (const [edge, record] of this.connectionUpdates) {
      if (edge.update === record.wrapped) edge.update = record.original;
    }
    this.connectionUpdates.clear();
    for (const [canvas, {original, wrapped}] of this.creationMenus) {
      if (canvas.showCreationMenu === wrapped) canvas.showCreationMenu = original;
    }
    this.creationMenus.clear();
    for (const [canvas, {original, wrapped}] of this.pasteHandlers) {
      if (canvas.handlePaste === wrapped) canvas.handlePaste = original;
    }
    this.pasteHandlers.clear();
    document.querySelectorAll('.canvas-authoring-style, .canvas-authoring-new-note, .canvas-authoring-card-surface').forEach(el => el.remove());
    document.querySelectorAll('.canvas-authoring-transparent-choice, .canvas-authoring-empty-placeholder').forEach(el => el.remove());
    document.querySelectorAll('.canvas-authoring-empty-text').forEach(el => el.classList.remove('canvas-authoring-empty-text'));
    document.querySelectorAll('.canvas-authoring-transparent, .canvas-authoring-font-color').forEach(el => {
      el.classList.remove('canvas-authoring-transparent', 'canvas-authoring-font-color');
      el.style.removeProperty('--authoring-font-color');
    });
    for (const {buttons} of this.controls.values()) for (const button of buttons) button.remove();
    this.controls.clear();
    for (const [edge, {original, wrapped}] of this.patched) {
      if (edge.updatePath === wrapped) edge.updatePath = original;
      if (edge.path?.interaction && edge.path?.display) edge.updatePath();
    }
    this.patched.clear();
  }
};

class CanvasAuthoringSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();
    let gridToggle;
    new Setting(containerEl)
      .setName('Claude Canvas theme')
      .addToggle(toggle => toggle
        .setValue(this.plugin.settings.claudeCanvasTheme)
        .onChange(async value => {
          this.plugin.settings.claudeCanvasTheme = value;
          gridToggle?.setDisabled(!value);
          this.plugin.updateThemeClass();
          await this.plugin.saveData(this.plugin.settings);
        }));
    new Setting(containerEl)
      .setClass('canvas-authoring-theme-subsetting')
      .setName('Show grid dots')
      .addToggle(toggle => {
        gridToggle = toggle
          .setValue(this.plugin.settings.claudeCanvasGridDots)
          .setDisabled(!this.plugin.settings.claudeCanvasTheme)
          .onChange(async value => {
            this.plugin.settings.claudeCanvasGridDots = value;
            this.plugin.updateThemeClass();
            await this.plugin.saveData(this.plugin.settings);
          });
      });
    new Setting(containerEl)
      .setName('Mind map handles')
      .setDesc('Show the green handles for adding child cards.')
      .addToggle(toggle => toggle
        .setValue(this.plugin.settings.mindMapHandles)
        .onChange(async value => {
          this.plugin.settings.mindMapHandles = value;
          this.plugin.attach();
          await this.plugin.saveData(this.plugin.settings);
        }));
    new Setting(containerEl)
      .setName('Connection handles')
      .addDropdown(dropdown => dropdown
        .addOptions({hover: 'On hover (original)', selection: 'When selected'})
        .setValue(this.plugin.settings.connectionHandleMode)
        .onChange(async value => {
          this.plugin.settings.connectionHandleMode = value;
          this.plugin.attach();
          await this.plugin.saveData(this.plugin.settings);
        }));
    new Setting(containerEl).setName('Line styles').setHeading();
    new Setting(containerEl)
      .setName('Flow line')
      .addDropdown(dropdown => dropdown
        .addOptions(FLOW_LINE_STYLES)
        .setValue(this.plugin.settings.flowLineStyle)
        .onChange(async value => {
          this.plugin.settings.flowLineStyle = value;
          this.plugin.refreshFlowLines();
          await this.plugin.saveData(this.plugin.settings);
        }));
  }
}

// Parse a small flowchart subset into the same data format as Canvas JSON paste.
function mermaidToCanvas(source) {
  let body = source;
  const header = body.match(/^(?:flowchart|graph)[ \t]+(TB|TD|BT|LR|RL)(?:[ \t]*(?:\r?\n|;|$))/);
  if (!header) throw new Error('Expected mindmap or a flowchart with direction TD, TB, BT, LR, or RL. Only flowcharts and mind maps can be imported.');
  const direction = header[1];
  const firstBodyLine = header[0].split('\n').length;
  body = body.slice(header[0].length);
  const nodes = new Map();
  const groups = [];
  const stack = [];
  const membership = new Map();
  const edges = [];
  // Consume complete node and edge labels before looking for statement separators.
  const nodePattern = /([\p{L}\p{N}_][\p{L}\p{N}_-]*?)(?=-->|---|<-->|==>|-\.->|--[ \t]|-\.[ \t]|[\s;&[({]|$)(?:(?:\[\[("[^"]*"|[^\]\n]+)\]\]|\[("[^"]*"|[^\]\n]+)\]|\(\(("[^"]*"|[^)\n]+)\)\)|\(("[^"]*"|[^)\n]+)\)|\{("[^"]*"|[^}\n]+)\}))?/uy;
  const connector = /(<-->|-->|---|==>|-\.->)(?:[ \t]*\|([^|\r\n]*)\|)?/y;
  const labeledConnector = /--[ \t]+("[^"\r\n]*"|[^";\r\n]+?)[ \t]+(-->|---)|-\.[ \t]+("[^"\r\n]*"|[^";\r\n]+?)[ \t]+(\.->|\.-)/y;
  let cursor = 0;
  const skipSpaces = () => {
    while (/[ \t\r]/.test(body[cursor] || '')) cursor++;
  };
  const fail = () => {
    const line = firstBodyLine + body.slice(0, cursor).split('\n').length - 1;
    throw new Error(`Unsupported Mermaid syntax near line ${line} of the diagram. Use simple flowchart nodes and links.`);
  };
  const clean = text => text.trim().replace(/^"(.*)"$/, '$1').replace(/<br\s*\/?>/gi, '\n')
    .replace(/#(\d+);/g, (entity, digits) => {
      const code = Number(digits);
      return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)
        ? String.fromCodePoint(code) : entity;
    });
  const readNode = () => {
    nodePattern.lastIndex = cursor;
    const match = nodePattern.exec(body);
    if (!match) fail();
    cursor = nodePattern.lastIndex;
    const [, id, ...labels] = match;
    const label = labels.find(value => value !== undefined);
    if (label !== undefined || !nodes.has(id)) nodes.set(id, label === undefined ? id : clean(label));
    if (stack.length && (label !== undefined || !membership.has(id))) membership.set(id, stack.at(-1));
    return id;
  };
  const readNodeList = () => {
    const ids = [readNode()];
    skipSpaces();
    while (body[cursor] === '&') {
      cursor++;
      skipSpaces();
      ids.push(readNode());
      skipSpaces();
    }
    return ids;
  };
  while (cursor < body.length) {
    skipSpaces();
    if (cursor === body.length) break;
    if (body.startsWith('%%', cursor)) {
      const end = body.indexOf('\n', cursor);
      cursor = end < 0 ? body.length : end;
    }
    if (body[cursor] === ';' || body[cursor] === '\n') { cursor++; continue; }
    if (cursor === body.length) break;

    const declaration = /(?:subgraph[ \t]+((?:"[^"\r\n]*"|[^";\r\n])+)|end|direction[ \t]+(?:TB|TD|BT|LR|RL)|(?:classDef|class|style|linkStyle)[ \t]+[^;\r\n]+)(?=[ \t]*(?:[;\r\n]|$))/y;
    declaration.lastIndex = cursor;
    const control = declaration.exec(body);
    if (control) {
      if (control[1]) {
        const title = control[1].replace(/[ \t]+%%.*$/, '').trim();
        const named = title.match(/^([^\s\[]+)\s*\[(.*)\]$/);
        stack.push(groups.length);
        groups.push({sourceId: named?.[1] ?? title, label: clean(named?.[2] ?? title), parent: stack.at(-2) ?? null});
      } else if (control[0].trim() === 'end') {
        if (!stack.length) fail();
        stack.pop();
      } else if (control[0].startsWith('direction') && !stack.length) {
        fail();
      }
      cursor = declaration.lastIndex;
      continue;
    }

    let sources = readNodeList();
    while (cursor < body.length) {
      skipSpaces();
      if (cursor === body.length || body[cursor] === ';' || body[cursor] === '\n' || body.startsWith('%%', cursor)) break;
      connector.lastIndex = labeledConnector.lastIndex = cursor;
      const inlineLabel = labeledConnector.exec(body);
      const link = inlineLabel ?? connector.exec(body);
      if (!link) fail();
      cursor = inlineLabel ? labeledConnector.lastIndex : connector.lastIndex;
      skipSpaces();
      const targets = readNodeList();
      const arrow = inlineLabel ? (link[2] ?? link[4]) : link[1];
      const label = inlineLabel ? (link[1] ?? link[3]) : link[2];
      for (const fromNode of sources) for (const toNode of targets) edges.push({
        id: String(edges.length), fromNode, toNode,
        fromEnd: arrow === '<-->' ? 'arrow' : 'none',
        toEnd: arrow === '---' || arrow === '.-' ? 'none' : 'arrow',
        ...(label === undefined ? {} : {label: clean(label)})
      });
      sources = targets;
    }
  }
  if (stack.length) throw new Error('A Mermaid subgraph is missing its closing end.');
  for (const {sourceId} of groups) {
    nodes.delete(sourceId);
    membership.delete(sourceId);
  }
  const cardEdges = edges.filter(edge => nodes.has(edge.fromNode) && nodes.has(edge.toNode));
  if (!nodes.size) throw new Error('The flowchart contains no cards.');

  const outgoing = new Map([...nodes.keys()].map(id => [id, []]));
  const incoming = new Set();
  for (const edge of cardEdges) {
    outgoing.get(edge.fromNode).push(edge.toNode);
    incoming.add(edge.toNode);
  }

  // Ignore back edges for ranking only. Keep them in the imported diagram.
  const levels = new Map([...nodes.keys()].map(id => [id, 0]));
  const forwardEdges = new Map([...nodes.keys()].map(id => [id, []]));
  const state = new Map();
  const order = [];
  const visit = root => {
    if (state.has(root)) return;
    const stack = [{id: root, next: 0}];
    state.set(root, 'visiting');
    while (stack.length) {
      const frame = stack[stack.length - 1];
      const children = outgoing.get(frame.id);
      if (frame.next === children.length) {
        state.set(frame.id, 'finished');
        order.push(frame.id);
        stack.pop();
        continue;
      }
      const child = children[frame.next++];
      if (state.get(child) === 'visiting') continue;
      forwardEdges.get(frame.id).push(child);
      if (!state.has(child)) {
        state.set(child, 'visiting');
        stack.push({id: child, next: 0});
      }
    }
  };
  for (const id of nodes.keys()) if (!incoming.has(id)) visit(id);
  for (const id of nodes.keys()) visit(id);
  for (const id of order.reverse()) {
    for (const child of forwardEdges.get(id)) {
      levels.set(child, Math.max(levels.get(child), levels.get(id) + 1));
    }
  }

  const horizontal = direction === 'LR' || direction === 'RL';
  const reversed = direction === 'RL' || direction === 'BT';
  const layers = [];
  const neighbors = new Map([...nodes.keys()].map(id => [id, new Set()]));
  for (const edge of cardEdges) {
    neighbors.get(edge.fromNode).add(edge.toNode);
    neighbors.get(edge.toNode).add(edge.fromNode);
  }
  for (const [id, level] of levels) (layers[level] ??= []).push(id);

  // Sweep in both directions so cards tend to line up with their connected neighbors.
  const slots = new Map();
  const assignSlots = layer => layer.forEach((id, i) => slots.set(id, i - (layer.length - 1) / 2));
  layers.forEach(assignSlots);
  for (const step of [1, -1, 1, -1]) {
    for (let level = step > 0 ? 0 : layers.length - 1; level >= 0 && level < layers.length; level += step) {
      const layer = layers[level];
      const scores = new Map(layer.map(id => {
        const adjacent = [...neighbors.get(id)].filter(other => (level - levels.get(other)) * step > 0);
        return [id, adjacent.length ? adjacent.reduce((sum, other) => sum + slots.get(other), 0) / adjacent.length : slots.get(id)];
      }));
      layer.sort((a, b) => scores.get(a) - scores.get(b));
      assignSlots(layer);
    }
  }

  const cards = [];
  const byId = new Map();
  const estimateWidth = text => [...text].reduce((width, char) => width + (/[^\x00-\xff]/.test(char) ? 16 : 9), 0);
  const labelSpace = edges.reduce((max, edge) => Math.max(max, estimateWidth(edge.label || '')), 0);
  const crossGap = 84 + Math.min(140, labelSpace);
  const rankGap = 112 + Math.min(160, labelSpace);
  let primary = 0;
  for (const layer of layers) {
    const row = layer.map(id => {
      const text = nodes.get(id);
      const lines = text.split('\n');
      const longest = Math.max(...lines.map(estimateWidth));
      const width = Math.max(140, Math.min(300, longest + 44));
      const rows = lines.reduce((count, line) => count + Math.max(1, Math.ceil(estimateWidth(line) / (width - 40))), 0);
      return {id, text, type: 'text', width, height: Math.max(56, rows * 22 + 32)};
    });
    const primarySize = Math.max(...row.map(card => horizontal ? card.width : card.height));
    const crossSize = row.reduce((size, card) => size + (horizontal ? card.height : card.width), 0) + crossGap * (row.length - 1);
    let cross = -crossSize / 2;
    for (const card of row) {
      const extent = horizontal ? card.width : card.height;
      const along = primary + (primarySize - extent) / 2;
      const offset = reversed ? -along - extent : along;
      card.x = horizontal ? offset : cross;
      card.y = horizontal ? cross : offset;
      cross += (horizontal ? card.height : card.width) + crossGap;
      cards.push(card);
      byId.set(card.id, card);
    }
    primary += primarySize + rankGap;
  }

  for (const edge of cardEdges) {
    const from = byId.get(edge.fromNode);
    const to = byId.get(edge.toNode);
    const dx = (to.x + to.width / 2) - (from.x + from.width / 2);
    const dy = (to.y + to.height / 2) - (from.y + from.height / 2);
    const sameLayer = levels.get(from.id) === levels.get(to.id);
    if (from === to) {
      [edge.fromSide, edge.toSide] = ['right', 'bottom'];
    } else if (horizontal !== sameLayer) {
      [edge.fromSide, edge.toSide] = dx >= 0 ? ['right', 'left'] : ['left', 'right'];
    } else {
      [edge.fromSide, edge.toSide] = dy >= 0 ? ['bottom', 'top'] : ['top', 'bottom'];
    }
  }
  const mermaidGroups = groups.map((group, index) => ({
    ...group,
    members: [...membership].filter(([, owner]) => owner === index).map(([id]) => id)
  }));
  return {nodes: cards, edges, mermaidGroups};
}

function addMermaidGroups(data) {
  const cards = new Map(data.nodes.map(node => [node.id, node]));
  const {mermaidGroups} = data;
  const members = mermaidGroups.map(group => group.members.map(id => cards.get(id)));
  const frames = [];
  const groupIds = new Map();
  for (let index = mermaidGroups.length - 1; index >= 0; index--) {
    const {sourceId, label, parent} = mermaidGroups[index];
    const children = members[index];
    if (!children.length) continue;
    const x = Math.min(...children.map(node => node.x)) - 24;
    const y = Math.min(...children.map(node => node.y)) - 32;
    let id = `mermaid-group-${index}`;
    while (cards.has(id)) id += '-';
    const frame = {id, type: 'group', label, x, y,
      width: Math.max(...children.map(node => node.x + node.width)) - x + 24,
      height: Math.max(...children.map(node => node.y + node.height)) - y + 24};
    cards.set(id, frame);
    groupIds.set(sourceId, id);
    frames.push(frame);
    if (parent !== null) members[parent].push(frame);
  }
  data.nodes = [...frames.reverse(), ...data.nodes];
  for (const edge of data.edges) {
    if (edge.fromSide && edge.toSide) continue;
    edge.fromNode = groupIds.get(edge.fromNode) ?? edge.fromNode;
    edge.toNode = groupIds.get(edge.toNode) ?? edge.toNode;
    const from = cards.get(edge.fromNode);
    const to = cards.get(edge.toNode);
    if (!from || !to) throw new Error('A Mermaid link refers to an empty subgraph.');
    Object.assign(edge, nearbyAssociationSides(from, to, edge));
  }
}

function unwrapMermaid(source) {
  const text = source.trim();
  const opening = text.match(/^(`{3,}|~{3,})[ \t]*(?:mermaid)?[ \t]*\r?\n/i);
  let body = text;
  if (opening) {
    const close = new RegExp(`\\r?\\n[ \\t]*${opening[1][0]}{${opening[1].length},}[ \\t]*$`);
    if (!close.test(text)) throw new Error('The Mermaid code block is missing its closing fence.');
    body = text.slice(opening[0].length).replace(close, '');
  } else if (/^(`{3,}|~{3,})/.test(text)) {
    throw new Error('Use a Mermaid code block or paste the diagram source directly.');
  } else {
    body = body.replace(/^mermaid[ \t]*\r?\n/i, '');
  }
  return body.trim();
}

function mindMapToCanvas(body) {
  const lines = body.split(/\r?\n/);
  if (!/^mindmap[ \t]*$/.test(lines[0])) throw new Error('Put mindmap on its own line.');
  const nodes = [];
  const edges = [];
  const stack = [];
  const depths = [];
  let y = 0;
  const shape = /^[\p{L}\p{N}_-]+\s*(\(\(|\)\)|\{\{|\[|\(|\))/u;
  const endings = {'((': '))', '))': '((', '{{': '}}', '[': ']', '(': ')', ')': '('};
  for (let index = 1; index < lines.length; index++) {
    const line = lines[index];
    let text = line.trim();
    if (!text || text.startsWith('%%')) continue;
    if (/^(?:::icon|:::)/.test(text)) throw new Error(`Icons and classes are not supported on line ${index + 1}.`);
    const indent = line.match(/^\s*/)[0].replace(/\t/g, '    ').length;
    const match = text.match(shape);
    if (match) {
      const end = endings[match[1]];
      if (!text.endsWith(end)) throw new Error(`Unclosed mind map node shape on line ${index + 1}.`);
      text = text.slice(match[0].length, -end.length).trim().replace(/^"(.*)"$/, '$1');
    }
    if (!text) throw new Error(`Missing node text on line ${index + 1}.`);
    text = text.replace(/<br\s*\/?>/gi, '\n');
    while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
    if (nodes.length && !stack.length) throw new Error(`Line ${index + 1} must be indented under the root node.`);
    const id = String(nodes.length);
    const depth = stack.length;
    const labelLines = text.split('\n');
    const textWidths = labelLines.map(line => [...line].reduce((width, char) =>
      width + (/[^\x00-\xff]/.test(char) ? 16 : 9), 0));
    const width = Math.max(120, Math.min(280, Math.max(...textWidths) + 40));
    const rows = textWidths.reduce((count, length) => count + Math.max(1, Math.ceil(length / (width - 32))), 0);
    const height = Math.max(52, rows * 20 + 28);
    if (depth === 1 && depths[1]) y += 16;
    const node = {id, text, type: 'text', x: 0, y, width, height};
    (depths[depth] ??= []).push(node);
    nodes.push(node);
    y += height + 20;
    if (depth) edges.push({
      id, fromNode: stack[depth - 1].id, toNode: id,
      fromSide: 'bottom', toSide: 'left', fromEnd: 'none', toEnd: 'none'
    });
    stack.push({id, indent});
  }
  if (!nodes.length) throw new Error('Add a root node below mindmap.');
  let x = 0;
  for (const layer of depths) {
    for (const node of layer) node.x = x;
    x += Math.max(...layer.map(node => node.width)) / 2 + 32;
  }
  return {nodes, edges};
}

function mermaidFlowPath(a, b, fromSide, toSide) {
  if (!a || !b) return null;
  const horizontal = fromSide === 'left' || fromSide === 'right';
  const targetHorizontal = toSide === 'left' || toSide === 'right';
  const sign = side => side === 'right' || side === 'bottom' ? 1 : -1;
  const start = horizontal ? a.x : a.y;
  const end = horizontal ? b.x : b.y;
  const crossStart = horizontal ? a.y : a.x;
  const crossEnd = horizontal ? b.y : b.x;
  const forward = sign(fromSide);
  const run = (end - start) * forward;
  const point = (axis, cross) => horizontal ? {x: axis, y: cross} : {x: cross, y: axis};
  const coords = ({x, y}) => `${x} ${y}`;

  if (horizontal === targetHorizontal && fromSide !== toSide) {
    // Leave native routing in place when the arrow bases face away or cross.
    if (run <= 0) return null;
    if (crossStart === crossEnd) return `M ${coords(a)} L ${coords(b)}`;
    const middle = (start + end) / 2;
    const crossDistance = Math.abs(crossEnd - crossStart);
    if (crossDistance >= 2 * run) {
      const radius = Math.min(24, run / 4);
      const rail = start + forward * run * 0.4;
      const crossSign = Math.sign(crossEnd - crossStart);
      return `M ${coords(a)} L ${coords(point(rail - forward * radius, crossStart))}`
        + ` Q ${coords(point(rail, crossStart))} ${coords(point(rail, crossStart + crossSign * radius))}`
        + ` L ${coords(point(rail, crossEnd - crossSign * radius))}`
        + ` Q ${coords(point(rail, crossEnd))} ${coords(point(rail + forward * radius, crossEnd))}`
        + ` L ${coords(b)}`;
    }
    // Keep the stroke aligned with native arrowheads before starting the bend.
    const leadLength = Math.min(run / 4, crossDistance > run ? 20 : 10);
    const width = Math.max(64, Math.min(160, crossDistance * 0.65));
    const halfCurve = Math.min(run / 2 - leadLength, width / 2);
    const curveStart = point(middle - forward * halfCurve, crossStart);
    const curveEnd = point(middle + forward * halfCurve, crossEnd);
    return `M ${coords(a)} L ${coords(curveStart)}`
      + ` C ${coords(point(middle, crossStart))} ${coords(point(middle, crossEnd))} ${coords(curveEnd)}`
      + ` L ${coords(b)}`;
  }

  let route;
  if (fromSide === toSide) {
    if (crossStart === crossEnd) return null;
    const outside = forward * (Math.max(start * forward, end * forward) + 24);
    route = [point(outside, crossStart), point(outside, crossEnd)];
  } else {
    if (run <= 0 || (crossStart - crossEnd) * sign(toSide) <= 0) return null;
    route = [point(end, crossStart)];
  }

  const points = [a, ...route, b].filter((point, i, all) =>
    i === 0 || point.x !== all[i - 1].x || point.y !== all[i - 1].y);
  let path = `M ${a.x} ${a.y}`;
  for (let i = 1; i < points.length - 1; i++) {
    const [prev, point, next] = points.slice(i - 1, i + 2);
    const dx = next.x - point.x, dy = next.y - point.y;
    const px = prev.x - point.x, py = prev.y - point.y;
    if (dx * py === dy * px) {
      path += ` L ${point.x} ${point.y}`;
      continue;
    }
    const r = Math.min(10, Math.hypot(px, py) / 2, Math.hypot(dx, dy) / 2);
    path += ` L ${point.x + Math.sign(px) * r} ${point.y + Math.sign(py) * r}`
      + ` Q ${point.x} ${point.y} ${point.x + Math.sign(dx) * r} ${point.y + Math.sign(dy) * r}`;
  }
  return `${path} L ${b.x} ${b.y}`;
}

function orthogonalCanvasPath(a, b, fromSide, toSide) {
  const vertical = side => side === 'top' || side === 'bottom';
  const outward = {top: -1, left: -1, bottom: 1, right: 1};
  if (vertical(fromSide) !== vertical(toSide)) {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    if (vertical(fromSide) && dy * outward[fromSide] >= 0 && dx * outward[toSide] <= 0) {
      return `M ${a.x} ${a.y} L ${a.x} ${b.y} L ${b.x} ${b.y}`;
    }
    if (!vertical(fromSide) && dx * outward[fromSide] >= 0 && dy * outward[toSide] <= 0) {
      return `M ${a.x} ${a.y} L ${b.x} ${a.y} L ${b.x} ${b.y}`;
    }
  }
  const midX = (a.x + b.x) / 2;
  const midY = (a.y + b.y) / 2;
  return vertical(fromSide)
    ? `M ${a.x} ${a.y} L ${a.x} ${midY} L ${b.x} ${midY} L ${b.x} ${b.y}`
    : `M ${a.x} ${a.y} L ${midX} ${a.y} L ${midX} ${b.y} L ${b.x} ${b.y}`;
}

function renderCanvasImportPreview(container, data, frameNodes = data.nodes) {
  const doc = container.ownerDocument;
  const svgNode = (tag, attrs, parent) => {
    const element = doc.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, value);
    parent.appendChild(element);
    return element;
  };
  const minX = Math.min(...frameNodes.map(node => node.x)) - 24;
  const minY = Math.min(...frameNodes.map(node => node.y)) - 24;
  const width = Math.max(...frameNodes.map(node => node.x + node.width)) - minX + 24;
  const height = Math.max(...frameNodes.map(node => node.y + node.height)) - minY + 24;
  const svg = svgNode('svg', {viewBox: `${minX} ${minY} ${width} ${height}`, width: '100%', height: '100%', preserveAspectRatio: 'xMidYMid meet', role: 'img', 'aria-label': 'Canvas import layout'}, container);
  for (const group of data.nodes.filter(node => node.type === 'group')) {
    const {x, y, width, height, label} = group;
    svgNode('rect', {x, y, width, height, rx: 4, fill: 'var(--background-secondary)',
      'fill-opacity': 0.5, stroke: 'var(--background-modifier-border)'}, svg);
    svgNode('text', {x: x + 8, y: y + 19, 'font-size': 14, fill: 'var(--text-muted)'}, svg).textContent = label;
  }
  const markerId = `canvas-preview-arrow-${crypto.randomUUID()}`;
  const marker = svgNode('marker', {id: markerId, markerWidth: 7, markerHeight: 7, refX: 7, refY: 3.5, orient: 'auto-start-reverse'}, svgNode('defs', {}, svg));
  svgNode('path', {d: 'M 0 0 L 7 3.5 L 0 7 z', fill: 'var(--text-muted)'}, marker);
  const byId = new Map(data.nodes.map(node => [node.id, node]));
  const vectors = {top: [0, -1], right: [1, 0], bottom: [0, 1], left: [-1, 0]};
  const anchor = (node, side) => {
    const [dx, dy] = vectors[side];
    return {x: node.x + node.width * (1 + dx) / 2, y: node.y + node.height * (1 + dy) / 2};
  };
  for (const edge of data.edges) {
    const a = anchor(byId.get(edge.fromNode), edge.fromSide);
    const b = anchor(byId.get(edge.toNode), edge.toSide);
    const [ax, ay] = vectors[edge.fromSide];
    const [bx, by] = vectors[edge.toSide];
    const reach = Math.max(30, Math.hypot(b.x - a.x, b.y - a.y) / 2);
    const directed = edge.fromEnd === 'arrow' || edge.toEnd === 'arrow';
    const d = directed
      ? `M ${a.x} ${a.y} C ${a.x + ax * reach} ${a.y + ay * reach} ${b.x + bx * reach} ${b.y + by * reach} ${b.x} ${b.y}`
      : orthogonalCanvasPath(a, b, edge.fromSide, edge.toSide);
    const path = svgNode('path', {d, fill: 'none', stroke: 'var(--text-muted)', 'stroke-width': 2}, svg);
    if (edge.fromEnd === 'arrow') path.setAttribute('marker-start', `url(#${markerId})`);
    if (edge.toEnd === 'arrow') path.setAttribute('marker-end', `url(#${markerId})`);
    if (edge.label) {
      const point = path.getPointAtLength(path.getTotalLength() / 2);
      svgNode('text', {x: point.x, y: point.y, 'text-anchor': 'middle', 'dominant-baseline': 'middle',
        'font-size': 14, fill: 'var(--text-normal)', stroke: 'var(--background-primary)',
        'stroke-width': 5, 'paint-order': 'stroke'}, svg).textContent = edge.label;
    }
  }
  for (const {x, y, width, height, text} of data.nodes.filter(node => node.type !== 'group')) {
    svgNode('rect', {x, y, width, height, rx: 4, fill: 'var(--background-primary)', stroke: 'var(--background-modifier-border)'}, svg);
    const frame = svgNode('foreignObject', {x, y, width, height}, svg);
    const label = doc.createElement('div');
    label.className = 'canvas-authoring-mermaid-preview-card';
    label.textContent = text;
    frame.appendChild(label);
  }
}

function detectFlowchartDirection({nodes, edges}) {
  const byId = new Map(nodes.map(node => [node.id, node]));
  let horizontal = 0;
  let vertical = 0;
  for (const {fromNode, toNode} of edges) {
    if (fromNode === toNode) continue;
    const from = byId.get(fromNode);
    const to = byId.get(toNode);
    if (!from || !to) continue;
    const dx = Math.abs(to.x + to.width / 2 - from.x - from.width / 2);
    const dy = Math.abs(to.y + to.height / 2 - from.y - from.height / 2);
    if (dx >= dy) horizontal++;
    else vertical++;
  }
  return horizontal >= vertical ? 'LR' : 'TD';
}

function canvasToMermaid({nodes, edges}, preferredDirection) {
  if (!nodes.length) throw new Error('Select at least one card.');
  const ids = new Map(nodes.map((node, i) => [node.id, `N${i + 1}`]));
  const links = edges.filter(edge => ids.has(edge.fromNode) && ids.has(edge.toNode));
  const direction = preferredDirection ?? detectFlowchartDirection({nodes, edges: links});
  const escapeLabel = value => String(value).replace(/\s+/g, ' ').trim()
    .replace(/[#"<>&|`\[\]{}]/g, char => `#${char.charCodeAt(0)};`);
  const lines = ['```mermaid', `flowchart ${direction}`];
  // Canvas groups are spatial frames. The smallest containing group owns each node.
  const area = node => node.width * node.height;
  const groups = nodes.filter(node => node.type === 'group').sort((a, b) => area(a) - area(b));
  const children = new Map([[undefined, []], ...groups.map(group => [group, []])]);
  for (const node of nodes) {
    const owner = groups.find(group => group !== node && (node.type !== 'group' || area(group) > area(node)) &&
      node.x >= group.x && node.y >= group.y &&
      node.x + node.width <= group.x + group.width && node.y + node.height <= group.y + group.height);
    children.get(owner).push(node);
  }
  const declare = (node, indent) => {
    const id = ids.get(node.id);
    if (node.type === 'group') {
      lines.push(`${indent}subgraph ${id}["${escapeLabel(node.label || 'Group')}"]`, `${indent}  direction ${direction === 'TD' ? 'TB' : direction}`);
      for (const child of children.get(node)) declare(child, indent + '  ');
      lines.push(`${indent}end`);
      return;
    }
    const label = node.text ?? node.file ?? node.url ?? '';
    lines.push(`${indent}${id}["${String(label).split(/\r?\n/).map(escapeLabel).join('<br/>') || 'Untitled'}"]`);
  };
  for (const node of children.get(undefined)) declare(node, '  ');
  for (const edge of links) {
    const fromArrow = edge.fromEnd === 'arrow';
    const toArrow = (edge.toEnd ?? 'arrow') === 'arrow';
    const arrow = fromArrow && toArrow ? '<-->' : fromArrow ? '<--' : toArrow ? '-->' : '---';
    const label = edge.label ? `|"${escapeLabel(edge.label)}"|` : '';
    // Reverse source-only arrows so the output also works with parsers that accept only forward arrows.
    if (arrow === '<--') lines.push(`  ${ids.get(edge.toNode)} -->${label} ${ids.get(edge.fromNode)}`);
    else lines.push(`  ${ids.get(edge.fromNode)} ${arrow}${label} ${ids.get(edge.toNode)}`);
  }
  const palette = new Map([
    ['1', '#cf5556'], ['2', '#d98836'], ['3', '#bb9a32'],
    ['4', '#559450'], ['5', '#4b9c94'], ['6', '#8472bb']
  ]);
  for (const node of nodes) {
    const color = palette.get(node.color) ?? node.color;
    if (typeof color !== 'string' || !/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(color)) continue;
    const hex = color.length === 4 ? [...color.slice(1)].map(digit => digit.repeat(2)).join('') : color.slice(1);
    const fill = hex.match(/../g).map(channel =>
      Math.round(255 * 0.78 + parseInt(channel, 16) * 0.22).toString(16).padStart(2, '0')).join('');
    lines.push(`  style ${ids.get(node.id)} fill:#${fill},stroke:${color},color:#27272a`);
  }
  return [...lines, '```'].join('\n');
}

function positionFlowchartCards(cards, layout, direction, flowSpacing, branchSpacing, compact = false) {
  const byId = new Map(layout.map(node => [node.id, node]));
  const boxes = cards.map((_, i) => byId.get(`N${i + 1}`));
  const centers = boxes.map(box => ({x: box.x + box.width / 2, y: box.y + box.height / 2}));
  let scale = 1;
  let minimumX = 0;
  let minimumY = 0;
  // Grow the layout only enough to separate cards, without changing its proportions.
  for (let i = 0; i < cards.length; i++) {
    for (let j = i + 1; j < cards.length; j++) {
      const dx = Math.abs(centers[i].x - centers[j].x);
      const dy = Math.abs(centers[i].y - centers[j].y);
      const halfWidth = (cards[i].width + cards[j].width) / 2;
      const halfHeight = (cards[i].height + cards[j].height) / 2;
      const scaleX = dx ? (halfWidth + 24) / dx : Infinity;
      const scaleY = dy ? (halfHeight + 24) / dy : Infinity;
      const gapScale = Math.min(scaleX, scaleY);
      if (!Number.isFinite(gapScale)) throw new Error('Mermaid placed two cards at the same position.');
      // Keep each pair separated on the axis that needs the least room.
      if (scaleX <= scaleY) minimumX = Math.max(minimumX, (halfWidth + 4) / dx);
      else minimumY = Math.max(minimumY, (halfHeight + 4) / dy);
      scale = Math.max(scale, gapScale);
    }
  }
  const horizontal = direction === 'LR';
  const baseScale = compact ? 1 : scale;
  const scaleX = Math.max(minimumX, baseScale * (horizontal ? flowSpacing : branchSpacing));
  const scaleY = Math.max(minimumY, baseScale * (horizontal ? branchSpacing : flowSpacing));
  const positioned = cards.map((card, i) => ({
    ...card, x: centers[i].x * scaleX - card.width / 2, y: centers[i].y * scaleY - card.height / 2
  }));
  const center = (nodes, position, size) =>
    (Math.min(...nodes.map(node => node[position])) + Math.max(...nodes.map(node => node[position] + node[size]))) / 2;
  const dx = center(cards, 'x', 'width') - center(positioned, 'x', 'width');
  const dy = center(cards, 'y', 'height') - center(positioned, 'y', 'height');
  return positioned.map(node => ({...node, x: Math.round(node.x + dx), y: Math.round(node.y + dy)}));
}

function flowchartConnectionSides(from, to, direction) {
  if (from === to) return {fromSide: 'right', toSide: 'bottom'};
  const dx = to.x + to.width / 2 - from.x - from.width / 2;
  const dy = to.y + to.height / 2 - from.y - from.height / 2;
  const horizontal = direction === 'LR' ? Math.abs(dx) >= 1 : Math.abs(dy) < 1;
  const [fromSide, toSide] = horizontal
    ? (dx >= 0 ? ['right', 'left'] : ['left', 'right'])
    : (dy >= 0 ? ['bottom', 'top'] : ['top', 'bottom']);
  return {fromSide, toSide};
}

function tidyFlowchartCards(cards, obstacles) {
  const tolerance = 16;
  const gap = 12;
  const positions = cards.map(card => ({...card}));
  for (const [axis, size] of [['x', 'width'], ['y', 'height']]) {
    const center = card => card[axis] + card[size] / 2;
    const sorted = [...positions].sort((a, b) => center(a) - center(b));
    for (let start = 0; start < sorted.length;) {
      let end = start + 1;
      while (end < sorted.length && center(sorted[end]) - center(sorted[start]) <= tolerance) end++;
      if (end - start > 1) {
        const target = center(sorted[start + Math.floor((end - start - 1) / 2)]);
        for (let i = start; i < end; i++) sorted[i][axis] = Math.round(target - sorted[i][size] / 2);
      }
      start = end;
    }
  }
  const placed = [...obstacles];
  const overlaps = (card, other) => card.x < other.x + other.width + gap &&
    card.x + card.width + gap > other.x && card.y < other.y + other.height + gap &&
    card.y + card.height + gap > other.y;
  // Keep the first cards in reading order as anchors and move the later ones only as needed.
  for (const card of [...positions].sort((a, b) => a.y - b.y || a.x - b.x)) {
    if (placed.some(other => overlaps(card, other))) {
      const candidates = placed.flatMap(other => [
        {...card, x: other.x - card.width - gap}, {...card, x: other.x + other.width + gap},
        {...card, y: other.y - card.height - gap}, {...card, y: other.y + other.height + gap}
      ]);
      const distance = candidate => Math.abs(candidate.x - card.x) + Math.abs(candidate.y - card.y);
      candidates.sort((a, b) => distance(a) - distance(b));
      const available = candidates.find(candidate => !placed.some(other => overlaps(candidate, other)));
      if (available) Object.assign(card, available);
    }
    placed.push(card);
  }
  return positions;
}

function nearbyAssociationSides(from, to, edge) {
  const existing = {fromSide: edge.fromSide ?? 'right', toSide: edge.toSide ?? 'left'};
  if (from === to) return existing;
  const anchors = node => ({
    left: [node.x, node.y + node.height / 2, -1, 0],
    right: [node.x + node.width, node.y + node.height / 2, 1, 0],
    top: [node.x + node.width / 2, node.y, 0, -1],
    bottom: [node.x + node.width / 2, node.y + node.height, 0, 1]
  });
  let best = existing;
  let shortest = Infinity;
  for (const [fromSide, [x, y, ax, ay]] of Object.entries(anchors(from))) {
    for (const [toSide, [tx, ty, bx, by]] of Object.entries(anchors(to))) {
      if (ax === bx && ay === by) continue;
      const dx = tx - x;
      const dy = ty - y;
      if (dx * ax + dy * ay < 0 || dx * bx + dy * by > 0) continue;
      const distance = Math.abs(dx) + Math.abs(dy);
      if (distance < shortest || (distance === shortest && fromSide === existing.fromSide && toSide === existing.toSide)) {
        shortest = distance;
        best = {fromSide, toSide};
      }
    }
  }
  return best;
}

function alignFlowchartAssociations(originals, flow, attached, stationary) {
  const originalById = new Map(originals.map(node => [node.id, node]));
  const placedById = new Map(flow.map(node => [node.id, node]));
  const center = (node, horizontal) => horizontal ? node.x + node.width / 2 : node.y + node.height / 2;
  const lanes = new Map();
  for (const [id, anchorId] of attached) {
    const node = originalById.get(id);
    const originalAnchor = originalById.get(anchorId);
    const dx = center(node, true) - center(originalAnchor, true);
    const dy = center(node, false) - center(originalAnchor, false);
    const side = Math.abs(dx) > Math.abs(dy) ? (dx < 0 ? 'left' : 'right') : (dy < 0 ? 'top' : 'bottom');
    const key = JSON.stringify([anchorId, side]);
    if (!lanes.has(key)) lanes.set(key, {anchor: placedById.get(anchorId), side, cards: []});
    lanes.get(key).cards.push(node);
  }
  const gap = 36;
  const result = [];
  const occupied = [...flow, ...stationary];
  for (const {anchor, side, cards} of lanes.values()) {
    const across = side === 'top' || side === 'bottom';
    const backwards = side === 'top' || side === 'left';
    const size = across ? 'width' : 'height';
    const depth = across ? 'height' : 'width';
    const cross = across ? 'x' : 'y';
    const along = across ? 'y' : 'x';
    cards.sort((a, b) => center(a, across) - center(b, across));
    const span = cards.reduce((length, card) => length + card[size], gap * (cards.length - 1));
    let cursor = center(anchor, across) - span / 2;
    const row = cards.map(card => {
      const placed = {...card, [cross]: Math.round(cursor),
        [along]: Math.round(backwards ? anchor[along] - gap - card[depth] : anchor[along] + anchor[depth] + gap)};
      cursor += card[size] + gap;
      return placed;
    });
    for (;;) {
      let shift = 0;
      for (const card of row) for (const other of occupied) {
        if (card[cross] >= other[cross] + other[size] + 12 || card[cross] + card[size] + 12 <= other[cross] ||
            card[along] >= other[along] + other[depth] + 12 || card[along] + card[depth] + 12 <= other[along]) continue;
        shift = Math.max(shift, backwards ? card[along] + card[depth] + 12 - other[along]
          : other[along] + other[depth] + 12 - card[along]);
      }
      if (!shift) break;
      for (const card of row) card[along] += backwards ? -Math.ceil(shift) : Math.ceil(shift);
    }
    result.push(...row);
    occupied.push(...row);
  }
  return result;
}

function resizeArrangedGroups(groups, cards, moved) {
  const movedById = new Map(moved.map(node => [node.id, node]));
  const area = node => node.width * node.height;
  const contains = (frame, node) => node.x >= frame.x && node.y >= frame.y &&
    node.x + node.width <= frame.x + frame.width && node.y + node.height <= frame.y + frame.height;
  const ordered = [...groups].sort((a, b) => area(a) - area(b));
  const resized = new Map();
  for (const group of ordered) {
    const members = [...cards, ...ordered.filter(child => area(child) < area(group))]
      .filter(node => contains(group, node));
    if (!members.some(node => movedById.has(node.id) || resized.has(node.id))) continue;
    const placed = members.map(node => movedById.get(node.id) ?? resized.get(node.id) ?? node);
    const x = Math.min(...placed.map(node => node.x)) - 24;
    const y = Math.min(...placed.map(node => node.y)) - 32;
    resized.set(group.id, {...group, x, y,
      width: Math.max(...placed.map(node => node.x + node.width)) - x + 24,
      height: Math.max(...placed.map(node => node.y + node.height)) - y + 24});
  }
  // Include unchanged frames so switching modes restores their original bounds.
  return groups.map(group => resized.get(group.id) ?? group);
}

function sameFlowchartGeometry(expected, live, nodes, edges) {
  const value = (item, key) => item[key] ?? (key === 'fromEnd' ? 'none' : key === 'toEnd' ? 'arrow' : undefined);
  const matches = (before, after, targets, keys) => {
    const oldById = new Map(before.map(item => [item.id, item]));
    const newById = new Map(after.map(item => [item.id, item]));
    return targets.every(({id}) => {
      const old = oldById.get(id);
      const current = newById.get(id);
      return old && current && keys.every(key => value(old, key) === value(current, key));
    });
  };
  return matches(expected.nodes, live.nodes, nodes, ['x', 'y', 'width', 'height']) &&
    matches(expected.edges, live.edges, edges, ['fromNode', 'toNode', 'fromSide', 'toSide', 'fromEnd', 'toEnd']);
}
