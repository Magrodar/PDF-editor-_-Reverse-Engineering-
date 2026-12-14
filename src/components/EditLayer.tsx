// Edit mode: shows what is really inside the PDF page (paragraphs, images,
// graphics, shapes) and lets the user change it like in Acrobat's "Edit PDF":
//  - click a paragraph -> it becomes editable text (the original text is
//    removed from the page, the new text re-flows inside the same width),
//  - click an image / graphic / shape -> select it; drag to move, drag the
//    corner to resize, Delete to remove, or replace an image from the bar.
import { useEffect, useMemo, useRef, useState } from 'react';
import type { PageRef, SourceDoc, TextOverlay } from '../types';
import { viewSize } from '../lib/geometry';
import { buildLayout, transformForBox, type PageLayout, type TextBlock, type ViewObject } from '../lib/layout';
import { getPageContent } from '../lib/doccache';
import { fontMetrics, loadSystemFonts, matchFont } from '../lib/fonts';
import { getPage, getTextBoxes } from '../lib/pdfjs';
import { editObject, getState, pageEdits, replaceTextWithOverlay, setState, toast, uid, useStore } from '../store';
import type { Matrix6 } from '../types';

interface Props {
  page: PageRef;
  src: SourceDoc;
  zoom: number;
  canvas: React.RefObject<HTMLCanvasElement | null>;
}

const layouts = new Map<string, PageLayout>();
export const lastLayout = (pageId: string) => layouts.get(pageId);

export function EditLayer({ page, src, zoom }: Props) {
  const edits = useStore((s) => s.doc.edits[page.id]);
  const contentSel = useStore((s) => (s.contentSel?.pageId === page.id ? s.contentSel.op : null));
  const [base, setBase] = useState<Awaited<ReturnType<typeof getPageContent>> | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    let alive = true;
    getPageContent(src, page.srcIndex)
      .then((b) => alive && setBase(b))
      .catch(() => alive && setError(true));
    loadSystemFonts();
    return () => {
      alive = false;
    };
  }, [src, page.srcIndex]);

  const layout = useMemo(() => {
    if (!base) return null;
    const l = buildLayout(base.content, base.crop, page, edits);
    layouts.set(page.id, l);
    return l;
  }, [base, page, edits]);

  useEffect(() => {
    if (error) toast('This page cannot be edited (the file is protected or damaged).', 'error');
  }, [error]);

  if (!layout) return null;
  const z = zoom;
  // big things first, so smaller ones (on top) stay clickable
  const objects = layout.objects
    .filter((o) => o.w * o.h < 0.95 * page.width * page.height) // skip full-page backgrounds
    .sort((a, b) => b.w * b.h - a.w * a.h);

  return (
    <>
      {objects.map((o) => (
        <EditObject key={o.op} o={o} z={z} page={page} layout={layout} selected={contentSel === o.op} />
      ))}
      {layout.blocks
        .filter((b) => !b.invisible)
        .map((b) => (
          <div
            key={b.key}
            className="edit-text"
            style={{ left: (b.x - 2) * z, top: (b.y - 1) * z, width: (b.w + 4) * z, height: (b.h + 2) * z }}
            title="Click to edit this text"
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              e.stopPropagation();
              e.preventDefault(); // keep the focus for the editor that opens
              startTextEdit(page, b);
            }}
          />
        ))}
    </>
  );
}

function EditObject({ o, z, page, layout, selected }: { o: ViewObject; z: number; page: PageRef; layout: PageLayout; selected: boolean }) {
  const [draft, setDraft] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const drag = useRef<{ mode: 'move' | 'se'; sx: number; sy: number; moved: boolean } | null>(null);
  const box = draft ?? { x: o.x, y: o.y, w: o.w, h: o.h };
  const pad = 3; // thin lines still need a clickable area
  const label = o.kind === 'image' || o.kind === 'inline' ? 'Image' : o.kind === 'form' ? 'Graphic' : 'Shape';

  const down = (e: React.PointerEvent, mode: 'move' | 'se') => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    setState({ contentSel: { pageId: page.id, op: o.op }, selected: null, editingId: null });
    if (!o.movable && mode === 'move') return;
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
    drag.current = { mode, sx: e.clientX, sy: e.clientY, moved: false };
  };
  const move = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const dx = (e.clientX - d.sx) / z;
    const dy = (e.clientY - d.sy) / z;
    if (!d.moved && Math.hypot(dx * z, dy * z) < 3) return;
    d.moved = true;
    if (d.mode === 'move') setDraft({ x: o.x + dx, y: o.y + dy, w: o.w, h: o.h });
    else {
      let w = Math.max(4, o.w + dx);
      let h = Math.max(4, o.h + dy);
      if (!e.shiftKey && o.w > 0.5 && o.h > 0.5) {
        // keep proportions unless Shift is held
        const r = o.w / o.h;
        if (Math.abs(dx) > Math.abs(dy)) h = w / r;
        else w = h * r;
      }
      setDraft({ x: o.x, y: o.y, w: o.w < 0.5 ? o.w : w, h: o.h < 0.5 ? o.h : h });
    }
  };
  const up = () => {
    const d = drag.current;
    drag.current = null;
    if (d?.moved && draft) {
      const cur = pageEdits(getState().doc, page.id).objects[o.op]?.transform as Matrix6 | undefined;
      const t = transformForBox(layout, o, draft, cur);
      editObject(page.id, o.op, (e) => ({ ...e, transform: t }));
    }
    setDraft(null);
  };

  return (
    <div
      className={`edit-obj${selected ? ' selected' : ''}`}
      style={{ left: (box.x - pad) * z, top: (box.y - pad) * z, width: (box.w + pad * 2) * z, height: (box.h + pad * 2) * z }}
      title={`${label} — drag to move, Delete to remove`}
      onPointerDown={(e) => down(e, 'move')}
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={up}
    >
      {selected && o.movable && (
        <div className="handle se" onPointerDown={(e) => down(e, 'se')} onPointerMove={move} onPointerUp={up} onPointerCancel={up} />
      )}
    </div>
  );
}

/** Turn a paragraph of the original PDF into an editable text box. */
async function startTextEdit(page: PageRef, b: TextBlock) {
  let text = b.text;
  if (!b.ok) {
    // some fonts carry no Unicode information; ask pdf.js, which has more fallbacks
    try {
      const p = await getPage(page.docId, page.srcIndex);
      const items = await getTextBoxes(p, ((page.baseRotation + page.userRotation) % 360) as PageRef['userRotation']);
      const inside = items.filter((it) => {
        const cx = it.x + it.w / 2;
        const cy = it.y + it.h / 2;
        return cx >= b.x - 1 && cx <= b.x + b.w + 1 && cy >= b.y - 1 && cy <= b.y + b.h + 1;
      });
      if (inside.length) {
        inside.sort((a, c) => (Math.abs(a.y - c.y) > a.h * 0.5 ? a.y - c.y : b.rtl ? c.x - a.x : a.x - c.x));
        text = inside.map((i) => i.str).join(' ').replace(/\s+/g, ' ').trim();
      }
    } catch {
      /* keep what we have */
    }
    if (/�/.test(text)) toast('Some characters of this text could not be read from the PDF — please check them.', 'error');
  }
  await loadSystemFonts();
  const family = matchFont(b.fontName, b.serif, b.rtl);
  const lh = b.lines.length > 1 ? b.lineHeight : 1.3;
  const m = await fontMetrics(family, b.bold);
  const size = Math.max(4, Math.round(b.fontSize * 10) / 10);
  const baselineOffset = (lh * size - (m.ascent + m.descent) * size) / 2 + m.ascent * size;
  // A single line may grow up to the page margins (like typing more words on
  // that line); a paragraph keeps its width and re-flows.
  const single = b.lines.length === 1;
  const { w: vw } = viewSize(page);
  const margin = Math.max(0, Math.min(b.x, vw - b.x - b.w, 36));
  let x = b.x - 1;
  let w = b.w + 2;
  if (single) {
    if (b.align === 'center') {
      w = vw - 2 * margin;
      x = margin;
    } else if (b.align === 'right' || b.rtl) {
      x = margin;
      w = b.x + b.w + 1 - margin;
    } else w = vw - margin - x;
  }
  const o: TextOverlay = {
    id: uid(),
    type: 'text',
    x,
    y: b.firstBaseline - baselineOffset,
    w,
    text,
    fontSize: size,
    color: b.color,
    font: family,
    bold: b.bold,
    align: b.align === 'left' && b.rtl ? 'right' : b.align,
    lineHeight: lh,
  };
  replaceTextWithOverlay(page.id, b.ops, o);
}
