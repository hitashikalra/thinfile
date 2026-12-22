/* File to Markdown conversion. Runs entirely in the browser; nothing is uploaded.
   Usage: const {md, baseline, notes} = await Convert.file(file, options, onProgress) */
const Convert = (() => {
  class Stop extends Error { name = 'Stop'; } // a problem worth showing to the person as written
  const CDN = 'https://cdn.jsdelivr.net/npm/';
  const LIB = {
    pdf: [CDN + 'pdfjs-dist@3.11.174/build/pdf.min.js', 'pdfjsLib'],
    docx: [CDN + 'mammoth@1.8.0/mammoth.browser.min.js', 'mammoth'],
    html: [CDN + 'turndown@7.2.0/dist/turndown.js', 'TurndownService'],
    zip: [CDN + 'jszip@3.10.1/dist/jszip.min.js', 'JSZip'],
    xlsx: [CDN + '@e965/xlsx@0.20.3/dist/xlsx.full.min.js', 'XLSX'],
    ocr: [CDN + 'tesseract.js@7.0.0/dist/tesseract.min.js', 'Tesseract'],
    marked: [CDN + 'marked@12.0.2/marked.min.js', 'marked'],
    purify: [CDN + 'dompurify@3.5.0/dist/purify.min.js', 'DOMPurify'],
    tok: [CDN + 'gpt-tokenizer@2.9.0/dist/o200k_base.js', 'GPTTokenizer_o200k_base'],
  };
  const pending = {};
  function lib(name) {
    const [src, key] = LIB[name];
    return pending[name] ||= new Promise((ok, no) => {
      const s = document.createElement('script');
      s.src = src;
      s.onload = () => window[key] ? ok(window[key]) : no(new Stop('The converter for this format did not load. Reload the page and try again.'));
      s.onerror = () => { delete pending[name]; no(new Stop('The converter for this format did not load. Check your connection and try again.')); };
      document.head.append(s);
    });
  }

  // ---------- tokens ----------
  const LIMIT = 400000; // longer texts are sampled so the page stays responsive
  async function tokens(text) {
    if (!text) return 0;
    try {
      const t = await lib('tok');
      const opts = { disallowedSpecial: new Set() };
      if (text.length <= LIMIT) return t.encode(text, opts).length;
      const step = Math.floor(text.length / 8), size = LIMIT / 8;
      let n = 0;
      for (let i = 0; i < 8; i++) n += t.encode(text.slice(i * step, i * step + size), opts).length;
      return Math.round(n * text.length / LIMIT);
    } catch { return Math.ceil(text.length / 4); }
  }
  // Claude's documented rule: one token per 28px patch, at most 1568 patches and 1568px per PDF page.
  function pageImageTokens(w, h) {
    const cost = k => Math.ceil(w * k / 28) * Math.ceil(h * k / 28);
    let k = 1568 / Math.max(w, h);
    while (cost(k) > 1568) k *= 0.995;
    return cost(k);
  }

  // ---------- shared helpers ----------
  const squeeze = s => s.replace(/[\s\u00a0]+/g, ' ').trim();
  const cell = s => squeeze(String(s ?? '')).replace(/\|/g, '\\|');
  const csvCell = s => { s = squeeze(String(s ?? '')); return /[",]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  function trimGrid(rows) {
    rows = rows.map(r => Array.from(r, c => c ?? '')).filter(r => r.some(c => String(c).trim()));
    if (!rows.length) return [];
    const w = Math.max(...rows.map(r => r.length));
    const keep = [...Array(w).keys()].filter(i => rows.some(r => String(r[i] ?? '').trim()));
    return rows.map(r => keep.map(i => r[i] ?? ''));
  }
  function table(rows, o) {
    rows = trimGrid(rows);
    if (!rows.length) return '';
    if (rows[0].length === 1) return rows.map(r => squeeze(String(r[0]))).join('\n\n');
    if (o.csv) return '```csv\n' + rows.map(r => r.map(csvCell).join(',')).join('\n') + '\n```';
    const line = r => '| ' + r.map(cell).join(' | ') + ' |';
    return [line(rows[0]), '|' + '---|'.repeat(rows[0].length), ...rows.slice(1).map(line)].join('\n');
  }
  function fence(text, lang = '') {
    let f = '```';
    while (text.includes(f)) f += '`';
    return f + lang + '\n' + text.replace(/\s+$/, '') + '\n' + f;
  }
  function tidy(md) {
    return md.replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ').replace(/[\u200b\ufeff\u00ad]/g, '')
      .split(/(^(`{3,})[^\n]*\n[\s\S]*?\n\2$)/m)
      .map((part, i) => i % 3 === 0 ? part.replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n') : i % 3 === 1 ? part : '')
      .join('').trim() + '\n';
  }
  const xml = s => new DOMParser().parseFromString(s, 'application/xml');
  const els = (n, name) => Array.from(n.getElementsByTagNameNS('*', name));
  const kids = (n, name) => Array.from(n.children).filter(c => !name || c.localName === name);
  const attr = (n, name) => { for (const a of n.attributes) if (a.localName === name) return a.value; return ''; };
  const pause = () => new Promise(r => setTimeout(r));

  // ---------- HTML ----------
  async function html(source, o) {
    const TD = await lib('html');
    const td = new TD({ headingStyle: 'atx', bulletListMarker: '-', codeBlockStyle: 'fenced', hr: '---', emDelimiter: '*' });
    // The default escaping adds a backslash to most punctuation, which costs tokens and hurts reading.
    td.escape = s => s.replace(/^(#{1,6} |[-+*] |> )/, '\\$1').replace(/([*`])/g, '\\$1');
    td.remove(['script', 'style', 'noscript', 'template', 'iframe', 'button', 'input', 'select', 'textarea', 'head', 'title', 'canvas']);
    td.addRule('svg', { filter: n => n.nodeName.toLowerCase() === 'svg', replacement: () => '' });
    td.addRule('img', { filter: 'img', replacement: (_, n) => { const a = squeeze(n.getAttribute('alt') || ''); return a ? `[Image: ${a}]` : ''; } });
    td.addRule('link', { filter: 'a', replacement: (c, n) => {
      const h = n.getAttribute('href') || '', t = c.trim();
      return !t ? '' : o.links && /^(https?:|mailto:)/i.test(h) && h !== t ? `[${t}](${h})` : c;
    } });
    td.addRule('li', { filter: 'li', replacement: (c, n) => {
      const p = n.parentNode, ol = p && p.nodeName === 'OL';
      const mark = ol ? (Number(p.getAttribute('start') || 1) + Array.from(p.children).indexOf(n)) + '. ' : '- ';
      return mark + c.trim().replace(/\n{2,}/g, '\n').replace(/\n/g, '\n  ' + (ol ? ' ' : '')) + '\n';
    } });
    td.addRule('del', { filter: ['del', 's'], replacement: c => c.trim() ? `~~${c}~~` : '' });
    td.addRule('table', { filter: 'table', replacement: (_, n) => {
      const out = [], held = [];
      Array.from(n.rows).forEach((tr, y) => {
        const row = out[y] = [];
        let x = 0;
        for (const c of tr.cells) {
          while (held[x] > 0) { held[x]--; row[x++] = ''; }
          const v = td.turndown(c.innerHTML || ' ').replace(/\n+/g, ' ');
          for (let i = 0; i < Math.min(c.colSpan, 100); i++) { row[x] = i ? '' : v; if (c.rowSpan > 1) held[x] = c.rowSpan - 1; x++; }
        }
        while (x < held.length) { if (held[x] > 0) { held[x]--; row[x] = ''; } x++; }
      });
      return '\n\n' + table(out, o) + '\n\n';
    } });
    const doc = new DOMParser().parseFromString(source, 'text/html');
    if (o.trim) {
      const main = doc.querySelector('main, [role=main]') || (doc.querySelectorAll('article').length === 1 && doc.querySelector('article'));
      if (main && squeeze(main.textContent).length > 200) doc.body.replaceChildren(main);
      doc.querySelectorAll('nav, footer, aside, [aria-hidden=true], [hidden], dialog, form[role=search]').forEach(n => n.remove());
    }
    const title = squeeze(doc.title || '');
    const md = td.turndown(doc.body);
    return title && !/^# /m.test(md) ? `# ${title}\n\n${md}` : md;
  }

  // ---------- Word ----------
  async function docx(buf, o) {
    const m = await lib('docx');
    let images = 0;
    const r = await m.convertToHtml({ arrayBuffer: buf }, {
      convertImage: m.images.imgElement(async () => { images++; return { src: '' }; }),
      styleMap: ["p[style-name='Title'] => h1:fresh", "p[style-name='Subtitle'] => p:fresh"],
    });
    const notes = images ? [`${images} image${images > 1 ? 's were' : ' was'} left out.`] : [];
    return { md: await html(r.value, { ...o, trim: false }), notes };
  }
  async function rawXml(buf, want) {
    const zip = await (await lib('zip')).loadAsync(buf);
    let s = '';
    for (const f of Object.values(zip.files)) if (want.test(f.name)) s += await f.async('string');
    return s;
  }

  // ---------- Excel, ODS, CSV ----------
  async function sheets(data, o, plain) {
    const X = await lib('xlsx');
    const wb = X.read(data, { type: plain ? 'string' : 'array', cellDates: false, raw: plain });
    const parts = [], notes = [];
    let hidden = 0;
    wb.SheetNames.forEach((name, i) => {
      if (wb.Workbook?.Sheets?.[i]?.Hidden) { hidden++; return; }
      const sh = wb.Sheets[name];
      if (!sh || !sh['!ref']) return;
      const t = table(X.utils.sheet_to_json(sh, { header: 1, raw: false, defval: '', blankrows: false }), o);
      if (t) parts.push(plain ? t : `## ${name}\n\n${t}`);
    });
    if (hidden) notes.push(`${hidden} hidden sheet${hidden > 1 ? 's were' : ' was'} left out.`);
    return { md: parts.join('\n\n'), notes };
  }

  // ---------- PowerPoint ----------
  async function pptx(buf, o) {
    const zip = await (await lib('zip')).loadAsync(buf);
    const read = p => zip.file(p)?.async('string');
    const rels = async (dir, name) => {
      const s = await read(`${dir}/_rels/${name}.rels`), map = {};
      if (s) for (const r of els(xml(s), 'Relationship')) {
        const t = r.getAttribute('Target');
        map[r.getAttribute('Id')] = { type: r.getAttribute('Type'), path: new URL(t, `http://x/${dir}/`).pathname.slice(1) };
      }
      return map;
    };
    const main = await read('ppt/presentation.xml');
    if (!main) throw new Stop('This does not look like a PowerPoint file.');
    const pr = await rels('ppt', 'presentation.xml');
    const order = els(xml(main), 'sldId').map(n => pr[n.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id')]?.path).filter(Boolean);
    const text = p => squeeze(els(p, 't').length ? Array.from(p.getElementsByTagNameNS('*', '*')).map(n => n.localName === 't' ? n.textContent : n.localName === 'br' ? ' ' : '').join('') : '');
    const out = [];
    let pics = 0, charts = 0;
    for (let i = 0; i < order.length; i++) {
      const s = await read(order[i]);
      if (!s) continue;
      const doc = xml(s), body = [];
      let title = '';
      const walk = node => { for (const n of kids(node)) {
        if (n.localName === 'grpSp') walk(n);
        else if (n.localName === 'AlternateContent') { const c = kids(n)[0]; if (c) walk(c); }
        else if (n.localName === 'pic') pics++;
        else if (n.localName === 'graphicFrame') {
          const t = els(n, 'tbl')[0];
          if (t) body.push(table(kids(t, 'tr').map(r => kids(r, 'tc').map(c => els(c, 'p').map(text).filter(Boolean).join(' '))), o));
          else charts++;
        } else if (n.localName === 'sp') {
          const type = els(n, 'ph')[0]?.getAttribute('type') || '';
          if (/^(sldNum|dt|ftr)$/.test(type)) continue;
          const ps = els(n, 'p').map(p => ({ t: text(p), l: Number(kids(p, 'pPr')[0]?.getAttribute('lvl') || 0) })).filter(p => p.t);
          if (/title/i.test(type) && !title) title = ps.map(p => p.t).join(' ');
          else if (ps.length === 1) body.push(ps[0].t);
          else if (ps.length) body.push(ps.map(p => '  '.repeat(p.l) + '- ' + p.t).join('\n'));
        }
      } };
      const tree = els(doc, 'spTree')[0];
      if (tree) walk(tree);
      if (o.notes) {
        const [dir, name] = [order[i].replace(/\/[^/]*$/, ''), order[i].split('/').pop()];
        const n = Object.values(await rels(dir, name)).find(r => /notesSlide$/.test(r.type));
        const ns = n && await read(n.path);
        if (ns) {
          const sp = els(xml(ns), 'sp').find(x => els(x, 'ph')[0]?.getAttribute('type') === 'body');
          const t = sp && els(sp, 'p').map(text).filter(Boolean).join(' ');
          if (t) body.push('Notes: ' + t);
        }
      }
      out.push(`## Slide ${i + 1}${title ? ': ' + title : ''}\n\n${body.filter(Boolean).join('\n\n')}`);
    }
    const notes = [];
    if (pics) notes.push(`${pics} picture${pics > 1 ? 's were' : ' was'} left out.`);
    if (charts) notes.push(`${charts} chart or diagram object${charts > 1 ? 's were' : ' was'} left out.`);
    return { md: out.join('\n\n'), notes };
  }

  // ---------- EPUB, OpenDocument, RTF, notebooks ----------
  async function epub(buf, o) {
    const zip = await (await lib('zip')).loadAsync(buf);
    const read = p => zip.file(p)?.async('string');
    const opf = els(xml(await read('META-INF/container.xml') || '<x/>'), 'rootfile')[0]?.getAttribute('full-path');
    if (!opf) throw new Stop('This does not look like an EPUB book.');
    const doc = xml(await read(opf)), items = {};
    for (const it of els(doc, 'item')) items[it.getAttribute('id')] = it.getAttribute('href');
    const parts = [];
    const title = squeeze(els(doc, 'title')[0]?.textContent || '');
    let raw = '';
    for (const ref of els(doc, 'itemref')) {
      const href = items[ref.getAttribute('idref')];
      const s = href && await read(decodeURIComponent(new URL(href, 'http://x/' + opf).pathname.slice(1)));
      if (s) { raw += s; parts.push(await html(s.replace(/<title[\s\S]*?(<\/title>|\/>)/i, ''), { ...o, links: false })); }
    }
    return { md: (title ? `# ${title}\n\n` : '') + parts.join('\n\n'), raw };
  }
  async function odt(buf, o) {
    const zip = await (await lib('zip')).loadAsync(buf);
    const raw = await zip.file('content.xml')?.async('string');
    if (!raw) throw new Stop('This does not look like an OpenDocument file.');
    const out = [];
    const list = (n, d) => kids(n, 'list-item').flatMap(li => kids(li).flatMap(c => c.localName === 'list' ? list(c, d + 1) : [`${'  '.repeat(d)}- ${squeeze(c.textContent)}`]));
    const walk = node => { for (const n of kids(node)) {
      if (n.localName === 'h') out.push('#'.repeat(Math.min(6, Number(attr(n, 'outline-level')) || 1)) + ' ' + squeeze(n.textContent));
      else if (n.localName === 'p') out.push(squeeze(n.textContent));
      else if (n.localName === 'list') out.push(list(n, 0).join('\n'));
      else if (n.localName === 'table') out.push(table(els(n, 'table-row').map(r => kids(r, 'table-cell').map(c => c.textContent)), o));
      else walk(n);
    } };
    const body = els(xml(raw), 'body')[0];
    if (body) walk(body);
    return { md: out.filter(Boolean).join('\n\n'), raw };
  }
  function rtf(s) {
    const skip = /^(fonttbl|colortbl|stylesheet|info|pict|object|header[lrf]?|footer[lrf]?|generator|themedata|colorschememapping|latentstyles|datastore|listtable|listoverridetable|rsidtbl|xmlnstbl|fldinst)$/;
    const stack = []; let off = false, uc = 1, eat = 0, out = '';
    const put = c => { if (eat > 0) eat--; else if (!off) out += c; };
    const re = /\\([a-z]+)(-?\d+)? ?|\\'([0-9a-f]{2})|\\([^a-z])|([{}])|[\r\n]+|([^\\{}\r\n])/gi;
    const cp = new TextDecoder('windows-1252');
    for (let m; (m = re.exec(s));) {
      if (m[5] === '{') stack.push([off, uc]);
      else if (m[5] === '}') { [off, uc] = stack.pop() || [false, 1]; eat = 0; }
      else if (m[1]) {
        const w = m[1];
        if (skip.test(w)) off = true;
        else if (w === 'par' || w === 'sect' || w === 'page') put('\n\n');
        else if (w === 'line' || w === 'row') put('\n');
        else if (w === 'tab' || w === 'cell') put(w === 'cell' ? ' | ' : ' ');
        else if (w === 'uc') uc = Number(m[2]);
        else if (w === 'u') { eat = 0; put(String.fromCharCode((Number(m[2]) + 65536) % 65536)); eat = uc; }
        else { const q = { emdash: '\u2014', endash: '\u2013', bullet: '\u2022', lquote: '\u2018', rquote: '\u2019', ldblquote: '\u201c', rdblquote: '\u201d' }[w]; if (q) put(q); }
      } else if (m[3]) put(cp.decode(new Uint8Array([parseInt(m[3], 16)])));
      else if (m[4]) { if (m[4] === '*') off = true; else if (m[4] === '~') put(' '); else if (/[\\{}]/.test(m[4])) put(m[4]); }
      else if (m[6]) put(m[6]);
    }
    return out.replace(/^[\u2022\u00b7]\s*/gm, '- ');
  }
  function notebook(s) {
    const nb = JSON.parse(s), j = v => Array.isArray(v) ? v.join('') : v || '';
    const lang = nb.metadata?.kernelspec?.language || 'python';
    return (nb.cells || []).map(c => {
      const src = j(c.source);
      if (!src.trim()) return '';
      if (c.cell_type !== 'code') return src;
      const res = (c.outputs || []).map(x => j(x.text) || j(x.data?.['text/plain'])).filter(Boolean).join('\n');
      return fence(src, lang) + (res ? '\n\nOutput:\n\n' + fence(res) : '');
    }).filter(Boolean).join('\n\n');
  }

  // ---------- OCR ----------
  // Join wrapped prose, but keep short lines (receipts, forms, signs) apart.
  function joinLines(lines) {
    const max = Math.max(...lines.map(l => l.length));
    return lines.reduce((t, l, i) => {
      if (!i) return l;
      const wrapped = max > 50 && lines[i - 1].length > max * 0.75;
      return !wrapped ? t + '\n' + l : /[a-z]-$/.test(t) && /^[a-z]/.test(l) ? t.slice(0, -1) + l : t + ' ' + l;
    }, '');
  }
  let worker, report = () => {};
  async function ocr(image) {
    worker ||= (async () => {
      const T = await lib('ocr');
      const res = await fetch(new URL('eng-ocr.txt', document.baseURI));
      if (!res.ok) throw new Stop('The text recognition data did not load. Reload the page and try again.');
      // The worker asks for its language file by address, so hand it the copy that is already here.
      const boot = `const own = "${(await res.text()).trim()}", net = self.fetch;
        self.fetch = (u, o) => String(u).includes('traineddata')
          ? Promise.resolve(new Response(Uint8Array.from(atob(own), c => c.charCodeAt(0)))) : net(u, o);
        importScripts('${CDN}tesseract.js@7.0.0/dist/worker.min.js');`;
      return T.createWorker('eng', 1, {
        workerPath: URL.createObjectURL(new Blob([boot], { type: 'text/javascript' })), workerBlobURL: false,
        corePath: CDN + 'tesseract.js-core@7.0.0', langPath: 'https://local', cacheMethod: 'none',
        logger: m => m.status === 'recognizing text' && report(m.progress),
      });
    })();
    worker.catch(() => { worker = null; });
    const { data } = await (await worker).recognize(image);
    return data.text.split(/\n\s*\n/).map(p => {
      const lines = p.split('\n').map(squeeze).filter(Boolean);
      return lines.some(l => /^[-*\u2022\u00ab] /.test(l)) ? lines.map(l => l.replace(/^[*\u2022\u00ab] /, '- ')).join('\n')
        : joinLines(lines);
    }).filter(Boolean).join('\n\n');
  }

  // ---------- PDF ----------
  const BULLET = /^[\u2022\u25cf\u25e6\u25aa\u25a0\u2023\u2043\u2219\u00b7\u27a2\uf0b7\uf0a7\u25cb*\u2013-]$/;
  const NUMBER = /^(\(?\d{1,3}[.)]|\(?[a-z][.)])$/i;
  const median = a => { a = [...a].sort((x, y) => x - y); return a[a.length >> 1] || 0; };

  // Text runs on one page, joined into segments: stretches of text with no wide gap inside.
  async function pageSegments(page, P) {
    const vp = page.getViewport({ scale: 1 });
    const ops = await page.getOperatorList();
    const hasImage = ops.fnArray.some(f => f === P.OPS.paintImageXObject || f === P.OPS.paintInlineImageXObject || f === P.OPS.paintImageMaskXObject);
    const fonts = {};
    const bold = id => fonts[id] ??= (() => { try { return /bold|black|heavy|semibold|demi|CMBX/i.test(page.commonObjs.get(id).name); } catch { return false; } })();
    const items = [];
    for (const it of (await page.getTextContent()).items) {
      if (!it.str || !it.str.trim()) continue;
      const t = P.Util.transform(vp.transform, it.transform);
      const size = Math.hypot(t[2], t[3]);
      if (Math.abs(t[1]) > Math.abs(t[0]) || size < 1) continue; // sideways text, such as margin stamps
      items.push({ s: it.str, x: t[4], x1: t[4] + it.width, y: t[5], size, b: bold(it.fontName) });
    }
    items.sort((a, b) => a.y - b.y || a.x - b.x);
    const rows = [];
    for (const it of items) {
      const r = rows.findLast ? rows.findLast(r => Math.abs(r.y - it.y) < Math.min(r.size, it.size) * 0.45) : rows[rows.length - 1];
      if (r && it.y - r.y < it.size) { r.items.push(it); if (it.size > r.size) { r.size = it.size; r.y = it.y; } }
      else rows.push({ y: it.y, size: it.size, items: [it] });
    }
    const segs = [];
    for (const r of rows) {
      r.items.sort((a, b) => a.x - b.x);
      let g = null;
      for (const it of r.items) {
        const gap = g ? it.x - g.x1 : 0;
        if (g && gap < Math.max(it.size, g.size) * 1.1) {
          if (gap > it.size * 0.12 && !/\s$/.test(g.s) && !/^\s/.test(it.s)) g.s += ' ';
          else if (gap < -it.size && g.s.endsWith(it.s)) continue; // doubled text used to fake bold
          g.s += it.s; g.x1 = Math.max(g.x1, it.x1); g.n += it.s.length; g.bn += it.b ? it.s.length : 0;
          g.size = Math.max(g.size, it.size);
        } else segs.push(g = { s: it.s, x: it.x, x1: it.x1, y: it.y, row: r, size: it.size, n: it.s.length, bn: it.b ? it.s.length : 0 });
      }
    }
    // A bullet or number standing apart belongs to the text after it.
    const out = [];
    for (let i = 0; i < segs.length; i++) {
      const a = segs[i], b = segs[i + 1], m = a.s.trim();
      if (b && b.row === a.row && b.x - a.x1 < a.size * 6 && (BULLET.test(m) || NUMBER.test(m))) { out.push({ ...b, s: m + ' ' + b.s, x: a.x, n: a.n + b.n, bn: b.bn }); i++; }
      else out.push(a);
    }
    for (const g of out) { g.s = squeeze(g.s); g.b = g.bn > g.n * 0.8; }
    return { segs: out.filter(g => g.s), w: vp.width, h: vp.height, hasImage };
  }

  // Two-column pages: find a vertical gap that few lines cross, then read left before right.
  function readingOrder(pg) {
    const { segs, w } = pg;
    if (segs.length < 16) return [segs];
    const L = Math.min(...segs.map(s => s.x)), R = Math.max(...segs.map(s => s.x1));
    let best = null;
    for (let x = w * 0.35; x <= w * 0.65; x += w / 150) {
      const cross = segs.filter(s => s.x < x - 1 && s.x1 > x + 1).length;
      if (!best || cross < best.cross) best = { x, cross, end: x };
      else if (cross === best.cross) best.end = x;
    }
    const x = (best.x + best.end) / 2, left = segs.filter(s => s.x1 <= x + 1), right = segs.filter(s => s.x >= x - 1);
    const wide = (a, span) => median(a.map(s => s.x1 - s.x)) > span * 0.6;
    if (left.length < 8 || right.length < 8 || best.cross > (left.length + right.length) * 0.25 || !wide(left, x - L) || !wide(right, R - x)) return [segs];
    const blocks = [];
    let l = [], r = [], full = [];
    const flushCols = () => { if (l.length) blocks.push(l); if (r.length) blocks.push(r); l = []; r = []; };
    const flushFull = () => { if (full.length) blocks.push(full); full = []; };
    for (const s of segs) {
      if (s.x < x - 1 && s.x1 > x + 1) { flushCols(); full.push(s); }
      else { flushFull(); (s.x1 <= x + 1 ? l : r).push(s); }
    }
    flushCols(); flushFull();
    return blocks;
  }

  // Rows with several segments that line up become a table.
  function grid(rows) {
    const spans = [];
    for (const s of rows.filter(r => r.length > 1).flat().sort((a, b) => a.x - b.x)) {
      const last = spans[spans.length - 1];
      if (last && s.x < last[1] - 1) last[1] = Math.max(last[1], s.x1); else spans.push([s.x, s.x1]);
    }
    if (spans.length < 2) return null;
    const out = [];
    for (const r of rows) {
      const line = Array(spans.length).fill('');
      for (const s of r) {
        let k = 0, bestD = -Infinity;
        spans.forEach((c, i) => { const d = Math.min(c[1], s.x1) - Math.max(c[0], s.x); if (d > bestD) { bestD = d; k = i; } });
        line[k] += (line[k] ? ' ' : '') + s.s;
      }
      const prev = out[out.length - 1];
      // A lone fragment outside the first column is a wrapped cell from the row above.
      if (prev && r.length === 1 && !line[0]) line.forEach((v, i) => { if (v) prev[i] += (prev[i] ? ' ' : '') + v; });
      else out.push(line);
    }
    const filled = out.flat().filter(Boolean).length / (out.length * spans.length);
    return out.length >= 2 && filled > 0.45 ? out : null;
  }

  function blockToMd(segs, doc, o) {
    const rows = [];
    for (const s of segs) { const r = rows[rows.length - 1]; if (r && r[0].row === s.row) r.push(s); else rows.push([s]); }
    const right = Math.max(...segs.map(s => s.x1));
    const out = [];
    let para = null;
    const flush = () => { if (para) out.push(para.s); para = null; };
    const heading = (r) => {
      const s = r[0].s, size = r[0].size;
      if (r.length > 1 || s.length > 160 || !/[\p{L}\d]/u.test(s)) return 0;
      const i = doc.sizes.findIndex(z => Math.abs(z - size) < 0.6);
      if (i >= 0) return i + 1;
      return r[0].b && s.length < 90 && !/[.,;:]$/.test(s) ? Math.min(doc.sizes.length + 1, 4) : 0;
    };
    const aligned = (a, b) => Math.abs(a.x - b.x) < 3 || Math.abs(a.x + a.x1 - b.x - b.x1) < 6;
    let lastHead = null;
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i], a = r[0];
      if (r.length > 1) {
        let j = i + 1;
        while (j < rows.length && rows[j][0].y - rows[j - 1][0].y < a.size * 3.2 &&
          (rows[j].length > 1 || (rows[j][0].x > a.x + a.size * 2 && rows[j][0].y - rows[j - 1][0].y < a.size * 1.7))) j++;
        while (j > i + 1 && rows[j - 1].length < 2 && rows[j - 1][0].x <= a.x + a.size * 2) j--;
        const g = j - i >= 2 && grid(rows.slice(i, j));
        if (g) { flush(); lastHead = null; out.push(table(g, o)); i = j - 1; continue; }
      }
      const s = r.map(x => x.s).join('  '), h = heading(r);
      if (h) {
        flush();
        if (lastHead && lastHead.h === h && lastHead.i === i - 1 && a.y - rows[i - 1][0].y < a.size * 1.6 && aligned(a, rows[i - 1][0])) out[out.length - 1] += ' ' + s;
        else out.push('#'.repeat(h) + ' ' + s);
        lastHead = { h, i };
        continue;
      }
      const m = s.match(/^([\u2022\u25cf\u25e6\u25aa\u25a0\u2023\u2043\u2219\u00b7\u27a2\uf0b7\uf0a7\u25cb*\u2013-]) +(.*)$/), num = /^\(?(\d{1,3}|[a-z])[.)] /i.test(s);
      if (m || num) { flush(); para = { s: m ? '- ' + m[2] : s, li: true, x: a.x, x1: r[r.length - 1].x1, y: a.y, size: a.size }; continue; }
      const gap = para ? a.y - para.y : 0;
      // The paragraph ended if the next line's first word would still have fitted on its last line.
      const word = (a.x1 - a.x) / Math.max(1, a.s.length) * (a.s.indexOf(' ') < 0 ? a.s.length : a.s.indexOf(' ') + 1);
      const ended = para && /[.!?:"\u201d)]$/.test(para.s) && para.x1 + word < right - a.size;
      const indent = para && !para.li && a.x > para.x + a.size && a.x < para.x + a.size * 4;
      if (para && gap > 0 && gap < para.size * doc.lead && !ended && !indent && !(para.li && a.x < para.x + 1) && Math.abs(para.size - a.size) < 1.5) {
        para.s = /\p{Ll}[-\u2010]$/u.test(para.s) && /^\p{Ll}/u.test(s) ? para.s.slice(0, -1) + s : para.s + ' ' + s;
        Object.assign(para, { x: para.li ? para.x : Math.min(para.x, a.x), x1: r[r.length - 1].x1, y: a.y });
      } else { flush(); para = { s, x: a.x, x1: r[r.length - 1].x1, y: a.y, size: a.size }; }
    }
    flush();
    // Keep list items together without blank lines between them.
    return out.reduce((acc, b) => {
      const li = /^(- |\(?(\d{1,3}|[a-z])[.)] )/i, prev = acc[acc.length - 1];
      if (prev && li.test(b) && li.test(prev.split('\n').pop())) acc[acc.length - 1] = prev + '\n' + b; else acc.push(b);
      return acc;
    }, []).join('\n\n');
  }

  async function pdf(buf, o, progress) {
    const P = await lib('pdf');
    P.GlobalWorkerOptions.workerSrc = CDN + 'pdfjs-dist@3.11.174/build/pdf.worker.min.js';
    let doc;
    try { doc = await P.getDocument({ data: buf, isEvalSupported: false, verbosity: 0 }).promise; }
    catch (e) {
      if (e.name === 'PasswordException') throw new Stop('This PDF has a password. Save a copy without one and add it again.');
      throw new Stop('This PDF could not be opened. It may be damaged.');
    }
    const n = doc.numPages, pages = [], notes = [];
    let image = 0, scanned = 0, blank = 0;
    for (let i = 1; i <= n; i++) {
      progress(`Reading page ${i} of ${n}`, i / n);
      const page = await doc.getPage(i), pg = await pageSegments(page, P);
      image += pageImageTokens(pg.w, pg.h);
      if (pg.segs.reduce((a, s) => a + s.s.length, 0) < 25 && pg.hasImage) {
        if (o.ocr) {
          const vp = page.getViewport({ scale: Math.min(2.5, 2600 / Math.max(pg.w, pg.h)) });
          const c = document.createElement('canvas');
          c.width = vp.width; c.height = vp.height;
          await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
          report = p => progress(`Recognizing text on page ${i} of ${n}`, (i - 1 + p) / n);
          pg.ocr = await ocr(c); scanned++;
        } else blank++;
      }
      pages.push(pg);
      page.cleanup();
      if (i % 5 === 0) await pause();
    }
    // Body text is the most common size; anything clearly larger is a heading.
    const by = {}, gaps = [];
    for (const pg of pages) pg.segs.forEach((s, i) => {
      const k = Math.round(s.size * 2) / 2; by[k] = (by[k] || 0) + s.n;
      const p = pg.segs[i - 1]; if (p && s.y > p.y && Math.abs(p.x - s.x) < 2 && s.y - p.y < s.size * 3) gaps.push((s.y - p.y) / s.size);
    });
    const body = Number(Object.entries(by).sort((a, b) => b[1] - a[1])[0]?.[0] || 10);
    const sizes = [];
    for (const z of Object.keys(by).map(Number).filter(z => z > body * 1.12).sort((a, b) => b - a)) if (!sizes.length || sizes[sizes.length - 1] - z > 0.6) sizes.push(z);
    const meta = { sizes: sizes.slice(0, 4), lead: Math.min(2.2, Math.max(1.35, median(gaps) * 1.25)) };
    // Lines that repeat at the top or bottom of many pages are running headers and footers.
    let dropped = 0;
    if (o.trim && n > 1) {
      const key = s => Math.round(s.y / 6) + s.s.replace(/\d+/g, '#').toLowerCase(), seen = {};
      const edge = (pg, s) => s.y < pg.h * 0.1 || s.y > pg.h * 0.9;
      for (const pg of pages) for (const k of new Set(pg.segs.filter(s => edge(pg, s)).map(key))) seen[k] = (seen[k] || 0) + 1;
      const need = Math.max(2, Math.min(n * 0.4, 6));
      for (const pg of pages) pg.segs = pg.segs.filter(s => {
        const cut = edge(pg, s) && seen[key(s)] >= need;
        if (cut) dropped++;
        return !cut;
      });
    }
    let text = '';
    const parts = pages.map((pg, i) => {
      const md = pg.ocr ?? readingOrder(pg).filter(b => b.length).map(b => blockToMd(b, meta, o)).join('\n\n');
      text += pg.ocr ?? pg.segs.map(s => s.s).join('\n');
      return (o.pages ? `<!-- page ${i + 1} -->\n\n` : '') + md;
    });
    let md = '';
    for (const p of parts) { // rejoin a paragraph that runs over a page break
      const joins = !o.pages && /[\p{Ll},]$/u.test(md) && /^\p{Ll}/u.test(p) && !/^[|#]/.test(md.split('\n').pop());
      md += (md ? (joins ? ' ' : '\n\n') : '') + p;
    }
    if (dropped) notes.push(`Removed ${dropped} repeated header and footer lines.`);
    if (scanned) notes.push(`Read ${scanned} scanned page${scanned > 1 ? 's' : ''} with text recognition. Check names and numbers.`);
    if (blank) notes.push(`${blank} page${blank > 1 ? 's are' : ' is'} a scan. Turn on "Read scans" to include ${blank > 1 ? 'them' : 'it'}.`);
    doc.destroy();
    return { md, notes, image, text, pages: n };
  }

  // ---------- entry point ----------
  const IMG = /^(png|jpe?g|webp|bmp|gif)$/, CODE = { js: 1, mjs: 'js', ts: 1, tsx: 1, jsx: 1, py: 1, java: 1, c: 1, h: 'c', cpp: 1, cs: 1, go: 1, rs: 1, rb: 1, php: 1, swift: 1, kt: 1, r: 1, sql: 1, sh: 1, css: 1, scss: 1, yaml: 1, yml: 'yaml', toml: 1, ini: 1, xml: 1, tex: 1, vue: 1, lua: 1 };
  const OLD = { doc: 'Word and save it as .docx', ppt: 'PowerPoint and save it as .pptx', pages: 'Pages and export it as Word', key: 'Keynote and export it as PowerPoint', numbers: 'Numbers and export it as Excel' };

  async function file(f, opts = {}, progress = () => {}) {
    const o = { csv: false, links: true, trim: true, pages: false, notes: true, ocr: true, ...opts };
    const ext = (f.name.match(/\.([^.]+)$/)?.[1] || '').toLowerCase();
    if (OLD[ext]) throw new Stop(`Browsers can't read .${ext} files. Open it in ${OLD[ext]}, then add that.`);
    if (!f.size) throw new Stop('This file is empty.');
    progress('Reading', 0.1);
    let md, notes = [], base, label;
    const buf = () => f.arrayBuffer();
    if (ext === 'pdf') {
      const r = await pdf(await buf(), o, progress);
      ({ md, notes } = r);
      base = await tokens(r.text) + r.image;
      label = `Uploaded as a PDF: text plus ${r.pages} page image${r.pages > 1 ? 's' : ''}`;
    } else if (/^(docx|docm|dotx)$/.test(ext)) {
      ({ md, notes } = await docx(await buf(), o));
      base = await tokens(await rawXml(await buf(), /^word\/(document|footnotes)\.xml$/));
      label = 'Raw XML inside the Word file';
    } else if (/^(xlsx|xlsm|xls|xlsb|ods)$/.test(ext)) {
      ({ md, notes } = await sheets(new Uint8Array(await buf()), o));
      if (/^(xlsx|xlsm)$/.test(ext)) { base = await tokens(await rawXml(await buf(), /^xl\/(sharedStrings|worksheets\/[^/]+)\.xml$/)); label = 'Raw XML inside the workbook'; }
    } else if (/^(pptx|pptm|ppsx)$/.test(ext)) {
      ({ md, notes } = await pptx(await buf(), o));
      base = await tokens(await rawXml(await buf(), /^ppt\/(slides|notesSlides)\/[^/]+\.xml$/));
      label = 'Raw XML inside the slides';
    } else if (ext === 'epub' || ext === 'odt') {
      const r = await (ext === 'epub' ? epub : odt)(await buf(), o);
      md = r.md; base = await tokens(r.raw); label = ext === 'epub' ? 'Raw HTML inside the book' : 'Raw XML inside the document';
    } else if (IMG.test(ext) || /^image\/(png|jpeg|webp|bmp|gif)$/.test(f.type)) {
      report = p => progress('Recognizing text', p);
      progress('Loading text recognition', 0.05);
      const bmp = await createImageBitmap(f).catch(() => { throw new Stop('This image could not be opened. It may be damaged.'); });
      const c = document.createElement('canvas'), k = Math.min(3, Math.max(1, 1800 / Math.max(bmp.width, bmp.height)));
      c.width = bmp.width * k; c.height = bmp.height * k;
      const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(bmp, 0, 0, c.width, c.height);
      md = await ocr(c);
      if (!md.trim()) throw new Stop('No readable text was found in this image.');
      notes.push('Read with text recognition. Check names and numbers.');
      let s = Math.min(1, 1568 / Math.max(bmp.width, bmp.height));
      const cost = () => Math.ceil(bmp.width * s / 28) * Math.ceil(bmp.height * s / 28);
      while (cost() > 1568) s *= 0.99;
      base = cost(); label = 'Uploaded as an image';
    } else {
      const bytes = new Uint8Array(await buf());
      const u16 = (bytes[0] === 255 && bytes[1] === 254) ? 'utf-16le' : (bytes[0] === 254 && bytes[1] === 255) ? 'utf-16be' : '';
      if (!u16 && bytes.subarray(0, 4000).includes(0)) throw new Stop(`.${ext || 'This'} files hold no text this page can read.`);
      let s;
      try { s = new TextDecoder(u16 || 'utf-8', { fatal: true }).decode(bytes); } catch { s = new TextDecoder('windows-1252').decode(bytes); }
      if (/^(html?|xhtml)$/.test(ext)) md = await html(s, o);
      else if (ext === 'csv' || ext === 'tsv') ({ md } = await sheets(s, o, true));
      else if (ext === 'rtf') md = rtf(s);
      else if (ext === 'ipynb') md = notebook(s);
      else if (ext === 'json') { let v; try { v = JSON.stringify(JSON.parse(s)); } catch { v = s; } md = fence(v, 'json'); }
      else if (CODE[ext]) md = fence(s, CODE[ext] === 1 ? ext : CODE[ext]);
      else md = s;
      base = await tokens(s); label = 'The original file as text';
    }
    progress('Counting tokens', 1);
    md = tidy(md);
    if (!md.trim()) throw new Stop(notes[0] || 'No text was found in this file.');
    return { md, notes, count: await tokens(md), base, label };
  }
  return { file, tokens, lib };
})();
