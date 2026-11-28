/* 自動產生檔案：模型判斷使用者要 Word / Excel / PPT 時，輸出對應的程式碼區塊，
 * 前端解析後顯示檔案卡片，按下載時才在瀏覽器組成 .docx / .xlsx / .pptx。 */
'use strict';

const FILES_PROMPT = `
【產生檔案】你可以直接產出可下載的 Word、Excel、PowerPoint 檔。
判斷方式：
- 使用者明確要檔案（Word、docx、Excel、試算表、xlsx、PPT、簡報、投影片、可下載、匯出），或要的是一份會被保存、轉寄、列印的成品（報告、企劃書、會議紀錄、合約草稿、SOP、預算表、追蹤表、比較表、清單），才輸出檔案。
- 一般問答、解釋、短回覆、聊天，照常用文字回答，不要輸出檔案。
- 不確定時用文字回答，最後一句問要不要做成檔案。
- 一則回覆可以有多個檔案。檔案區塊前先用一兩句話說明內容；檔案內容不要在區塊外重複一次。
- 數據、價格、市占若不確定，標註「待確認」，不要編造。使用者要求修改時，輸出完整的新版檔案。

1. Word：用四個反引號的 docx 區塊，內容是 Markdown。第一行必須是「# 文件標題」（也是檔名）。支援標題（#、##、###）、段落、粗體、斜體、項目符號、編號清單、表格、引言、分隔線。
\`\`\`\`docx
# 文件標題
## 一、背景
內文……
\`\`\`\`

2. Excel：用 xlsx 區塊，內容是 JSON（不要加註解）。數字用數字型別，不要加千分位或單位；公式用字串並以 = 開頭（例如 "=SUM(B2:B5)"），列號從 1 開始且第 1 列是 columns。
\`\`\`xlsx
{ "filename": "檔名", "sheets": [ { "name": "工作表名稱", "columns": ["欄1", "欄2"], "rows": [["a", 100]], "widths": [20, 12] } ] }
\`\`\`

3. PowerPoint：用 slides 區塊，內容是 JSON（不要加註解）：
\`\`\`slides
{
  "title": "簡報標題", "subtitle": "副標或報告情境",
  "coverPrompt": "給生圖模型的英文封面圖描述，抽象、乾淨、無文字",
  "slides": [
    { "layout": "bullets", "title": "頁標題（結論式，12 字內）", "takeaway": "本頁一句話結論", "bullets": ["重點一", "重點二"], "notes": "講者備註" },
    { "layout": "two-column", "title": "...", "left": { "heading": "...", "bullets": ["..."] }, "right": { "heading": "...", "bullets": ["..."] } },
    { "layout": "table", "title": "...", "table": { "header": ["欄1", "欄2"], "rows": [["a", "b"]] }, "takeaway": "..." },
    { "layout": "stats", "title": "...", "stats": [{ "value": "35%", "label": "說明" }] },
    { "layout": "section", "title": "章節名稱" }
  ]
}
\`\`\`
簡報規則：封面由系統自動產生，slides 從內容頁開始；每頁 bullets 3 到 5 點、每點 30 字內；頁標題寫成結論；預設 6 到 10 頁，最後一頁是「結論與建議」或「需要決策的事項」。`;

const FILE_KINDS = {
  docx: { label: 'Word 文件', icon: 'i-doc', ext: 'docx', btn: '下載 Word' },
  xlsx: { label: 'Excel 試算表', icon: 'i-table', ext: 'xlsx', btn: '下載 Excel' },
  slides: { label: '簡報', icon: 'i-slides', ext: 'pptx', btn: '下載 PPTX' },
};

const safeName = (s, d) => String(s || '').replace(/[\\/:*?"<>|\n\r]/g, '').trim().slice(0, 60) || d;

// 把回覆切成 [{ type: 'md', text } | { type: 'docx'|'xlsx'|'slides', data, title } | { type: 'pending', kind, count }]
function parseFiles(text, streaming) {
  const segs = [];
  if (!text) return segs;
  const re = /(^|\n)(`{3,})[ \t]*(docx|xlsx|slides|json)[ \t]*\n/g;
  let pos = 0, m;
  while ((m = re.exec(text))) {
    const fence = m[2], kind0 = m[3];
    const bodyStart = m.index + m[0].length;
    const close = text.slice(bodyStart).search(new RegExp(`(^|\\n)${fence}[ \\t]*(\\n|$)`));
    const body = close < 0 ? text.slice(bodyStart) : text.slice(bodyStart, bodyStart + close);
    const end = close < 0 ? text.length : bodyStart + close + text.slice(bodyStart + close).match(new RegExp(`^\\n?${fence}[ \\t]*\\n?`))[0].length;
    const item = close < 0 ? null : toFile(kind0, body);
    if (close < 0 && !streaming) break;              // 沒收尾又已結束：當一般文字
    if (close >= 0 && !item) { re.lastIndex = end; continue; } // 一般 json 程式碼或解析失敗：保留原文
    const before = text.slice(pos, m.index + m[1].length).trim();
    if (before) segs.push({ type: 'md', text: before });
    if (close < 0) {
      const kind = kind0 === 'json' ? (/"slides"/.test(body) ? 'slides' : null) : kind0;
      if (!kind) break;
      const count = kind === 'slides' ? Math.max(0, (body.match(/"title"\s*:/g) || []).length - 1)
        : kind === 'docx' ? (body.match(/^#{2,3} /gm) || []).length
        : (body.match(/"name"\s*:/g) || []).length;
      segs.push({ type: 'pending', kind, count });
      return segs;
    }
    segs.push(item);
    pos = end; re.lastIndex = end;
  }
  const rest = text.slice(pos).trim();
  if (rest) segs.push({ type: 'md', text: rest });
  return segs;
}

function toFile(kind, body) {
  try {
    if (kind === 'docx') {
      const t = body.match(/^\s*#\s+(.+)/);
      return { type: 'docx', data: body, title: t ? t[1].trim() : '文件' };
    }
    const j = JSON.parse(body);
    if ((kind === 'slides' || kind === 'json') && Array.isArray(j.slides)) return { type: 'slides', data: j, title: j.title || '簡報' };
    if (kind === 'xlsx' && Array.isArray(j.sheets)) return { type: 'xlsx', data: j, title: j.filename || (j.sheets[0] && j.sheets[0].name) || '試算表' };
  } catch {}
  return null;
}

// ───────────── Word ─────────────
async function docxToBlob(mdText) {
  await loadScript('vendor/docx.iife.js');
  const D = window.docx;
  const FONT = { ascii: 'Calibri', hAnsi: 'Calibri', eastAsia: 'Microsoft JhengHei', cs: 'Calibri' };
  const ACCENT = '3B39C4';
  let olInstance = 0;

  const inline = (tokens, base = {}) => {
    const out = [];
    for (const t of tokens || []) {
      if (t.type === 'strong') out.push(...inline(t.tokens, { ...base, bold: true }));
      else if (t.type === 'em') out.push(...inline(t.tokens, { ...base, italics: true }));
      else if (t.type === 'del') out.push(...inline(t.tokens, { ...base, strike: true }));
      else if (t.type === 'codespan') out.push(new D.TextRun({ ...base, text: unesc(t.text), font: 'Consolas' }));
      else if (t.type === 'br') out.push(new D.TextRun({ ...base, break: 1 }));
      else if (t.type === 'link') out.push(new D.ExternalHyperlink({ link: t.href, children: [new D.TextRun({ ...base, text: unesc(t.text), style: 'Hyperlink' })] }));
      else if (t.tokens) out.push(...inline(t.tokens, base));
      else out.push(new D.TextRun({ ...base, text: unesc(t.text || t.raw || '') }));
    }
    return out;
  };
  const unesc = (s) => String(s).replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");

  const blocks = (tokens, ctx = {}) => {
    const out = [];
    for (const t of tokens) {
      if (t.type === 'heading') {
        const isTitle = t.depth === 1 && !titleDone; titleDone = true;
        const lv = Math.min(3, Math.max(1, t.depth - offset));
        out.push(new D.Paragraph({ heading: isTitle ? D.HeadingLevel.TITLE : D.HeadingLevel['HEADING_' + lv], children: inline(t.tokens) }));
      } else if (t.type === 'paragraph' || t.type === 'text') {
        out.push(new D.Paragraph({ children: inline(t.tokens || [{ type: 'text', text: t.text }]), ...(ctx.quote ? { indent: { left: 480 }, border: { left: { style: D.BorderStyle.SINGLE, size: 12, color: ACCENT, space: 8 } } } : {}) }));
      } else if (t.type === 'list') {
        const level = ctx.level || 0, inst = t.ordered ? ++olInstance : 0;
        for (const it of t.items) {
          const [first, ...more] = it.tokens;
          const para = first && (first.type === 'text' || first.type === 'paragraph') ? first : null;
          const runs = para ? inline(para.tokens || [{ type: 'text', text: para.text }]) : [];
          out.push(new D.Paragraph({ children: runs, ...(t.ordered ? { numbering: { reference: 'ol', level, instance: inst } } : { bullet: { level } }) }));
          out.push(...blocks(para ? more : it.tokens, { ...ctx, level: level + 1 }));
        }
      } else if (t.type === 'table') {
        const cell = (c, head) => new D.TableCell({
          children: [new D.Paragraph({ children: inline(c.tokens, head ? { bold: true, color: 'FFFFFF' } : {}) })],
          shading: head ? { fill: ACCENT, type: D.ShadingType.CLEAR, color: 'auto' } : undefined,
          margins: { top: 60, bottom: 60, left: 100, right: 100 },
        });
        out.push(new D.Table({
          width: { size: 100, type: D.WidthType.PERCENTAGE },
          rows: [new D.TableRow({ tableHeader: true, children: t.header.map((c) => cell(c, true)) }), ...t.rows.map((r) => new D.TableRow({ children: r.map((c) => cell(c, false)) }))],
        }));
        out.push(new D.Paragraph({ children: [] }));
      } else if (t.type === 'blockquote') {
        out.push(...blocks(t.tokens, { ...ctx, quote: true }));
      } else if (t.type === 'code') {
        for (const line of t.text.split('\n')) out.push(new D.Paragraph({ children: [new D.TextRun({ text: line, font: 'Consolas', size: 19 })], shading: { fill: 'F3F4F6', type: D.ShadingType.CLEAR, color: 'auto' } }));
      } else if (t.type === 'hr') {
        out.push(new D.Paragraph({ children: [], border: { bottom: { style: D.BorderStyle.SINGLE, size: 6, color: 'D1D5DB', space: 1 } } }));
      }
    }
    return out;
  };

  const tokens = marked.lexer(mdText);
  // 第一個 # 當文件標題；其餘標題往上提一級（## → 標題 1）
  const firstH = tokens.find((t) => t.type !== 'space');
  const offset = firstH && firstH.type === 'heading' && firstH.depth === 1 ? 1 : 0;
  let titleDone = !offset;
  const doc = new D.Document({
    creator: 'AI Chat',
    styles: {
      default: { document: { run: { font: FONT, size: 22 }, paragraph: { spacing: { after: 120, line: 300 } } } },
      paragraphStyles: [
        { id: 'Title', name: 'Title', basedOn: 'Normal', next: 'Normal', run: { font: FONT, size: 40, bold: true, color: '1A1F2E' }, paragraph: { spacing: { after: 240 } } },
        { id: 'Heading1', name: 'Heading 1', basedOn: 'Normal', next: 'Normal', run: { font: FONT, size: 30, bold: true, color: ACCENT }, paragraph: { spacing: { before: 300, after: 120 } } },
        { id: 'Heading2', name: 'Heading 2', basedOn: 'Normal', next: 'Normal', run: { font: FONT, size: 26, bold: true, color: '1A1F2E' }, paragraph: { spacing: { before: 240, after: 100 } } },
        { id: 'Heading3', name: 'Heading 3', basedOn: 'Normal', next: 'Normal', run: { font: FONT, size: 23, bold: true, color: '3D4352' }, paragraph: { spacing: { before: 180, after: 80 } } },
      ],
    },
    numbering: {
      config: [{
        reference: 'ol',
        levels: [0, 1, 2].map((level) => ({ level, format: [D.LevelFormat.DECIMAL, D.LevelFormat.LOWER_LETTER, D.LevelFormat.LOWER_ROMAN][level], text: `%${level + 1}.`, alignment: D.AlignmentType.START, style: { paragraph: { indent: { left: 720 * (level + 1), hanging: 360 } } } })),
      }],
    },
    sections: [{ properties: { page: { margin: { top: 1200, bottom: 1200, left: 1200, right: 1200 } } }, children: blocks(tokens) }],
  });
  return D.Packer.toBlob(doc);
}

// ───────────── Excel ─────────────
async function xlsxToBlob(book) {
  await loadScript('vendor/xlsx.full.min.js');
  const X = window.XLSX, wb = X.utils.book_new(), used = new Set();
  for (const [i, sh] of (book.sheets || []).entries()) {
    const cols = sh.columns || [], rows = sh.rows || [];
    const ws = X.utils.aoa_to_sheet([cols, ...rows]);
    // 以 = 開頭的字串轉成公式
    rows.forEach((r, ri) => (r || []).forEach((v, ci) => {
      if (typeof v === 'string' && /^=[^=]/.test(v)) ws[X.utils.encode_cell({ r: ri + 1, c: ci })] = { t: 'n', f: v.slice(1) };
    }));
    const n = Math.max(cols.length, ...rows.map((r) => (r || []).length), 1);
    const width = (ci) => {
      if (sh.widths && sh.widths[ci]) return sh.widths[ci];
      const len = (s) => [...String(s ?? '')].reduce((a, ch) => a + (ch.charCodeAt(0) > 255 ? 2 : 1), 0);
      return Math.min(50, Math.max(8, len(cols[ci]), ...rows.slice(0, 200).map((r) => len(r && r[ci]))) + 2);
    };
    ws['!cols'] = Array.from({ length: n }, (_, ci) => ({ wch: width(ci) }));
    if (cols.length && rows.length) ws['!autofilter'] = { ref: X.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: rows.length, c: cols.length - 1 } }) };
    let name = safeName(sh.name, `工作表${i + 1}`).replace(/[[\]]/g, '').slice(0, 31) || `工作表${i + 1}`;
    while (used.has(name)) name = name.slice(0, 28) + '_' + (i + 1);
    used.add(name);
    X.utils.book_append_sheet(wb, ws, name);
  }
  if (!wb.SheetNames.length) X.utils.book_append_sheet(wb, X.utils.aoa_to_sheet([[]]), '工作表1');
  const buf = X.write(wb, { type: 'array', bookType: 'xlsx' });
  return new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
}

async function fileToBlob(f, cover) {
  if (f.type === 'docx') return docxToBlob(f.data);
  if (f.type === 'xlsx') return xlsxToBlob(f.data);
  return deckToBlob(f.data, cover);
}
