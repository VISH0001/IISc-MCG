// Reads a player list from an Excel (.xlsx) or CSV file in the browser, with no outside library.
// An .xlsx file is a zip of XML files; the browser unzips it with DecompressionStream.
{
  const u16 = (b, i) => b[i] | (b[i + 1] << 8);
  const u32 = (b, i) => (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0;

  // The files inside a zip, by name, unzipped when asked for.
  function readZip(buf) {
    const b = new Uint8Array(buf);
    let e = -1;
    for (let i = b.length - 22; i >= Math.max(0, b.length - 65557); i--) if (u32(b, i) === 0x06054b50) { e = i; break; }
    if (e < 0) throw new Error('This is not an Excel (.xlsx) file. Save it as .xlsx or .csv and try again.');
    const count = u16(b, e + 10);
    let p = u32(b, e + 16);
    const files = new Map();
    for (let k = 0; k < count && u32(b, p) === 0x02014b50; k++) {
      const method = u16(b, p + 10), size = u32(b, p + 20), nlen = u16(b, p + 28), xlen = u16(b, p + 30), clen = u16(b, p + 32), off = u32(b, p + 42);
      const name = new TextDecoder().decode(b.subarray(p + 46, p + 46 + nlen));
      files.set(name, { method, size, off });
      p += 46 + nlen + xlen + clen;
    }
    return {
      has: (n) => files.has(n),
      async text(n) {
        const f = files.get(n);
        if (!f) return null;
        const start = f.off + 30 + u16(b, f.off + 26) + u16(b, f.off + 28);
        const data = b.subarray(start, start + f.size);
        if (f.method === 0) return new TextDecoder().decode(data);
        if (f.method !== 8) throw new Error('This Excel file is stored in a way the site cannot read. Save it again as .xlsx or .csv.');
        if (typeof DecompressionStream === 'undefined') throw new Error('This browser cannot read Excel files. Use Chrome, Edge or Safari 16.4 or later, or save the sheet as .csv.');
        const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
        return new TextDecoder().decode(await new Response(stream).arrayBuffer());
      },
    };
  }

  const xml = (s) => new DOMParser().parseFromString(s, 'application/xml');
  const all = (node, tag) => [...node.getElementsByTagNameNS('*', tag)];
  const R_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const colIndex = (ref) => { let n = 0; for (const c of ref.replace(/\d+$/, '')) n = n * 26 + (c.charCodeAt(0) - 64); return n - 1; };
  // Whole numbers as Excel stores them ("9876543210", "9.87654321E9") back to plain digits.
  const num = (v) => { const n = Number(v); return /^-?[\d.]+(E[+-]?\d+)?$/i.test(v) && Number.isInteger(n) && Math.abs(n) < 1e16 ? n.toFixed(0) : v; };

  async function readXlsx(buf) {
    const zip = readZip(buf);
    if (!zip.has('xl/workbook.xml')) throw new Error('This is not an Excel (.xlsx) file. Save it as .xlsx or .csv and try again.');
    const wb = xml(await zip.text('xl/workbook.xml'));
    const sheets = all(wb, 'sheet').map((s) => ({ name: s.getAttribute('name') || '', rid: s.getAttributeNS(R_NS, 'id') || s.getAttribute('r:id') }));
    const sheet = sheets.find((s) => s.name.trim().toLowerCase() === 'players') || sheets[0];
    let path = 'xl/worksheets/sheet1.xml';
    const rels = await zip.text('xl/_rels/workbook.xml.rels');
    if (rels && sheet) {
      const rel = all(xml(rels), 'Relationship').find((r) => r.getAttribute('Id') === sheet.rid);
      if (rel) { const t = rel.getAttribute('Target'); path = t.startsWith('/') ? t.slice(1) : 'xl/' + t.replace(/^\.\//, ''); }
    }
    const ssText = await zip.text('xl/sharedStrings.xml');
    const shared = ssText ? all(xml(ssText), 'si').map((si) => all(si, 't').filter((t) => t.parentNode.localName !== 'rPh').map((t) => t.textContent).join('')) : [];
    const ws = xml(await zip.text(path) || '');
    const table = [];
    for (const row of all(ws, 'row')) {
      const r = Number(row.getAttribute('r')) || table.length + 1;
      const cells = [];
      let next = 0;
      for (const c of all(row, 'c')) {
        const ref = c.getAttribute('r'), i = ref ? colIndex(ref) : next;
        next = i + 1;
        const t = c.getAttribute('t'), v = all(c, 'v')[0]?.textContent ?? '';
        cells[i] = t === 's' ? (shared[Number(v)] ?? '') : t === 'inlineStr' ? all(c, 't').map((x) => x.textContent).join('') : t === 'str' || t === 'e' ? v : t === 'b' ? (v === '1' ? 'TRUE' : 'FALSE') : num(v);
      }
      table[r - 1] = Array.from(cells, (x) => (x ?? '').toString().trim());
    }
    return { table, sheet: sheet ? sheet.name : '' };
  }

  function readCsv(text) {
    const rows = []; let row = [], cell = '', q = false;
    text = text.replace(/^\uFEFF/, '');
    const sep = (text.split('\n')[0].match(/;/g) || []).length > (text.split('\n')[0].match(/,/g) || []).length ? ';' : ',';
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (q) { if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch; }
      else if (ch === '"') q = true;
      else if (ch === sep) { row.push(cell.trim()); cell = ''; }
      else if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i + 1] === '\n') i++; row.push(cell.trim()); rows.push(row); row = []; cell = ''; }
      else cell += ch;
    }
    if (cell || row.length) { row.push(cell.trim()); rows.push(row); }
    return { table: rows, sheet: '' };
  }

  // Which column holds what, from the header row's words.
  function columnFor(h) {
    h = h.toLowerCase();
    if (/mail/.test(h)) return 'email';
    if (/mobile|phone|contact/.test(h)) return 'phone';
    if (/dep|dept/.test(h)) return 'department';
    if (/desig|category|role|type/.test(h)) return 'designation';
    if (/\bsr\b|s\.r|member|gymkhana|id no|number|no\./.test(h)) return 'id_number';
    if (/name/.test(h)) return 'name';
    return null;
  }

  // Turns a file into player rows: [{ line, designation, id_number, name, department, email, phone }].
  async function readPlayers(file) {
    const isCsv = /\.csv$/i.test(file.name) || file.type === 'text/csv';
    if (/\.xls$/i.test(file.name)) throw new Error('This is an old .xls file. Open it in Excel or Google Sheets and save it as .xlsx, then try again.');
    const { table, sheet } = isCsv ? readCsv(await file.text()) : await readXlsx(await file.arrayBuffer());
    let head = -1, map = {};
    for (let r = 0; r < Math.min(table.length, 15); r++) {
      const cells = table[r] || [];
      const m = {};
      cells.forEach((c, i) => { const k = c && columnFor(c); if (k && m[k] === undefined) m[k] = i; });
      if (m.name !== undefined && (m.email !== undefined || m.phone !== undefined)) { head = r; map = m; break; }
    }
    if (head < 0) throw new Error('Could not find the header row. The first row should have the column names: Designation, SR No. / Membership No., Name, Department, IISc email, Mobile.');
    const missing = ['designation', 'name', 'department', 'email', 'phone'].filter((k) => map[k] === undefined);
    if (missing.length) throw new Error(`The sheet has no column for: ${missing.join(', ').replace('phone', 'mobile')}. Use the template's column names.`);
    const rows = [];
    for (let r = head + 1; r < table.length; r++) {
      const cells = table[r] || [];
      const get = (k) => (map[k] === undefined ? '' : (cells[map[k]] ?? ''));
      const row = { line: r + 1, designation: get('designation'), id_number: get('id_number'), name: get('name'), department: get('department'), email: get('email'), phone: get('phone') };
      if (Object.entries(row).some(([k, v]) => k !== 'line' && v)) rows.push(row);
    }
    return { rows, sheet };
  }

  Object.assign(MCG, { readPlayers });
}
