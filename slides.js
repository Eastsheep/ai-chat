/* 簡報模式：請模型輸出 JSON 投影片規格，在瀏覽器用 PptxGenJS 組成可編輯的 .pptx */
'use strict';

const SLIDES_PROMPT = `
【簡報模式】使用者要一份投影片。請先用一兩句話說明簡報架構，接著輸出一個 \`\`\`slides 程式碼區塊，內容是符合下列格式的 JSON（不要加註解）：
{
  "title": "簡報標題",
  "subtitle": "副標或報告情境",
  "coverPrompt": "給生圖模型的英文封面圖描述，抽象、乾淨、無文字",
  "slides": [
    { "layout": "bullets", "title": "頁標題（結論式，12 字內）", "takeaway": "本頁一句話結論", "bullets": ["重點一", "重點二"], "notes": "講者備註" },
    { "layout": "two-column", "title": "...", "left": { "heading": "...", "bullets": ["..."] }, "right": { "heading": "...", "bullets": ["..."] } },
    { "layout": "table", "title": "...", "table": { "header": ["欄1", "欄2"], "rows": [["a", "b"]] }, "takeaway": "..." },
    { "layout": "stats", "title": "...", "stats": [{ "value": "35%", "label": "說明" }] },
    { "layout": "section", "title": "章節名稱" }
  ]
}
規則：
- 第一頁封面由系統自動產生，slides 從內容頁開始。
- 每頁 bullets 3 到 5 點，每點 30 字內；頁標題寫成結論，不寫成主題。
- 預設 6 到 10 頁，最後一頁是「結論與建議」或「需要決策的事項」。
- 數據、價格、市占若不確定，標註「待確認」，不要編造。
- 使用者要求修改時，輸出完整的新版 JSON。`;

// 從回覆文字中抓出簡報 JSON；回傳 { deck, before, after } 或 null
function extractDeck(text) {
  if (!text || !text.includes('"slides"')) return null;
  const m = text.match(/```(?:slides|json)?\s*\n?(\{[\s\S]*?"slides"[\s\S]*\})\s*```/);
  if (!m) return null;
  try {
    const deck = JSON.parse(m[1]);
    if (!Array.isArray(deck.slides)) return null;
    return { deck, before: text.slice(0, m.index).trim(), after: text.slice(m.index + m[0].length).trim() };
  } catch { return null; }
}
// 串流中：只顯示簡報 JSON 之前的文字
function deckStreamingSplit(text) {
  const i = text.search(/```(?:slides|json)?\s*\n?\{/);
  if (i < 0 || !text.slice(i).includes('"slides"') && !/```slides/.test(text.slice(i, i + 12))) return null;
  const n = (text.slice(i).match(/"title"\s*:/g) || []).length;
  return { before: text.slice(0, i).trim(), count: Math.max(0, n - 1) };
}

// ───────────── 版面 ─────────────
const T = {
  ink: '1A1F2E', ink2: '3D4352', muted: '6B7280', line: 'E3E5EC', accent: '3B39C4', accentSoft: 'EEEEFB', bg: 'FFFFFF', paper: 'F6F7FA',
  font: 'Microsoft JhengHei', W: 13.333, H: 7.5,
};

function addFooter(pptx, s, deck, n, total) {
  s.addText(deck.title || '', { x: 0.6, y: T.H - 0.45, w: 8, h: 0.3, fontFace: T.font, fontSize: 9, color: T.muted });
  s.addText(`${n} / ${total}`, { x: T.W - 1.6, y: T.H - 0.45, w: 1, h: 0.3, fontFace: T.font, fontSize: 9, color: T.muted, align: 'right' });
}
function addTitle(s, title, takeaway) {
  s.addText(title || '', { x: 0.6, y: 0.45, w: T.W - 1.2, h: 0.8, fontFace: T.font, fontSize: 30, bold: true, color: T.ink, valign: 'top', fit: 'shrink' });
  if (takeaway) {
    s.addShape('rect', { x: 0.6, y: 1.36, w: 0.07, h: 0.5, fill: { color: T.accent }, line: { color: T.accent } });
    s.addText(takeaway, { x: 0.8, y: 1.31, w: T.W - 1.4, h: 0.6, fontFace: T.font, fontSize: 19, color: T.accent, bold: true, valign: 'middle', fit: 'shrink' });
  }
  return takeaway ? 2.3 : 1.7;
}
const bulletRuns = (items, size = 22) => (items || []).map((t) => ({ text: String(t), options: { bullet: { indent: 22 }, fontSize: size, color: T.ink2, paraSpaceAfter: 16, lineSpacingMultiple: 1.15, breakLine: true } }));

function buildPptx(deck, coverImage) {
  const pptx = new window.PptxGenJS();
  pptx.layout = 'LAYOUT_WIDE';
  pptx.title = deck.title || '簡報';
  pptx.theme = { headFontFace: T.font, bodyFontFace: T.font };
  const total = deck.slides.length + 1;

  // 封面
  const c = pptx.addSlide(); c.background = { color: T.bg };
  if (coverImage) {
    c.addImage({ data: `data:${coverImage.mime};base64,${coverImage.data}`, x: T.W * 0.52, y: 0, w: T.W * 0.48, h: T.H, sizing: { type: 'cover', w: T.W * 0.48, h: T.H } });
  } else {
    c.addShape('rect', { x: T.W * 0.62, y: 0, w: T.W * 0.38, h: T.H, fill: { color: T.accentSoft }, line: { color: T.accentSoft } });
  }
  c.addShape('rect', { x: 0.6, y: 2.35, w: 0.9, h: 0.08, fill: { color: T.accent }, line: { color: T.accent } });
  c.addText(deck.title || '簡報', { x: 0.6, y: 2.6, w: T.W * 0.46, h: 1.8, fontFace: T.font, fontSize: 36, bold: true, color: T.ink, valign: 'top', fit: 'shrink' });
  if (deck.subtitle) c.addText(deck.subtitle, { x: 0.6, y: 4.5, w: T.W * 0.46, h: 0.8, fontFace: T.font, fontSize: 16, color: T.muted, valign: 'top' });
  const d = new Date();
  c.addText(`${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')}`, { x: 0.6, y: T.H - 1.0, w: 4, h: 0.4, fontFace: T.font, fontSize: 12, color: T.muted });

  deck.slides.forEach((sl, i) => {
    const s = pptx.addSlide(); const n = i + 2;
    const layout = sl.layout || 'bullets';
    if (layout === 'section') {
      s.background = { color: T.accent };
      s.addText(sl.title || '', { x: 0.9, y: 2.6, w: T.W - 1.8, h: 1.6, fontFace: T.font, fontSize: 34, bold: true, color: 'FFFFFF', valign: 'middle', fit: 'shrink' });
      if (sl.takeaway) s.addText(sl.takeaway, { x: 0.9, y: 4.2, w: T.W - 1.8, h: 0.8, fontFace: T.font, fontSize: 16, color: 'DCDCF7' });
    } else {
      s.background = { color: T.bg };
      const top = addTitle(s, sl.title, sl.takeaway);
      const bodyH = T.H - top - 0.8;
      if (layout === 'two-column') {
        const colW = (T.W - 1.2 - 0.4) / 2;
        [sl.left, sl.right].forEach((col, k) => {
          if (!col) return;
          const x = 0.6 + k * (colW + 0.4);
          s.addShape('roundRect', { x, y: top, w: colW, h: bodyH, fill: { color: T.paper }, line: { color: T.line }, rectRadius: 0.08 });
          s.addText(col.heading || '', { x: x + 0.3, y: top + 0.2, w: colW - 0.6, h: 0.5, fontFace: T.font, fontSize: 20, bold: true, color: T.accent });
          s.addText(bulletRuns(col.bullets, 18), { x: x + 0.3, y: top + 0.8, w: colW - 0.6, h: bodyH - 1.0, fontFace: T.font, valign: 'top', fit: 'shrink' });
        });
      } else if (layout === 'table' && sl.table) {
        const header = (sl.table.header || []).map((h) => ({ text: String(h), options: { bold: true, color: 'FFFFFF', fill: { color: T.accent } } }));
        const rows = (sl.table.rows || []).map((r, ri) => r.map((v) => ({ text: String(v), options: { fill: { color: ri % 2 ? T.paper : T.bg } } })));
        s.addTable([header, ...rows], { x: 0.6, y: top, w: T.W - 1.2, fontFace: T.font, fontSize: 16, color: T.ink2, rowH: 0.55, border: { type: 'solid', pt: 0.75, color: T.line }, autoPage: false, valign: 'middle', margin: 0.08 });
      } else if (layout === 'stats' && sl.stats) {
        const k = Math.min(sl.stats.length, 4), w = (T.W - 1.2 - 0.3 * (k - 1)) / k;
        sl.stats.slice(0, 4).forEach((st, j) => {
          const x = 0.6 + j * (w + 0.3);
          s.addShape('roundRect', { x, y: top + 0.3, w, h: 2.6, fill: { color: T.paper }, line: { color: T.line }, rectRadius: 0.08 });
          s.addText(String(st.value || ''), { x, y: top + 0.6, w, h: 1.2, fontFace: T.font, fontSize: 40, bold: true, color: T.accent, align: 'center', fit: 'shrink' });
          s.addText(String(st.label || ''), { x: x + 0.2, y: top + 1.8, w: w - 0.4, h: 0.9, fontFace: T.font, fontSize: 16, color: T.ink2, align: 'center', valign: 'top', fit: 'shrink' });
        });
        if (sl.bullets) s.addText(bulletRuns(sl.bullets, 18), { x: 0.6, y: top + 3.2, w: T.W - 1.2, h: bodyH - 3.3, fontFace: T.font, valign: 'top', fit: 'shrink' });
      } else {
        s.addText(bulletRuns(sl.bullets), { x: 0.6, y: top, w: T.W - 1.2, h: bodyH, fontFace: T.font, valign: 'top', fit: 'shrink' });
      }
      addFooter(pptx, s, deck, n, total);
    }
    if (sl.notes) s.addNotes(String(sl.notes));
  });
  return pptx;
}

async function deckToBlob(deck, coverImage) {
  await loadScript('vendor/pptxgen.bundle.js');
  const pptx = buildPptx(deck, coverImage);
  return pptx.write({ outputType: 'blob' });
}
