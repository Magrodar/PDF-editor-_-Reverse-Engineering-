// The "All tools" screen (like Acrobat's tool centre) and the small dialogs
// some tools need before they run.
import { useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Combine,
  FileImage,
  FileText,
  FileType2,
  Images,
  LayoutGrid,
  PenLine,
  Scissors,
  Signature,
  TextCursorInput,
  Trash2,
  X,
} from 'lucide-react';
import { openFiles } from '../actions';
import { platform } from '../platform';
import { getState, setTool, toast, useStore } from '../store';
import {
  convertOfficeToPdf,
  convertPdfToWord,
  createPdfFromImages,
  exportPagesAsImages,
  parseRanges,
  pickImages,
  splitDocument,
  type PickedImage,
} from '../tools';
import type { ImagesToPdfOptions } from '../lib/convert';

export type Dialog = null | { kind: 'images'; mode: 'new' | 'insert'; images: PickedImage[] } | { kind: 'toImages' } | { kind: 'split' };

/** Make sure a PDF is open (asks for one if not). */
async function needPdf(): Promise<boolean> {
  if (getState().doc.pages.length) return true;
  const files = await platform.openPdfs(false);
  return openFiles(files);
}

interface Card {
  id: string;
  title: string;
  text: string;
  icon: React.ReactNode;
  color: string;
  run: (open: (d: Dialog) => void, openSignature: () => void) => void | Promise<void>;
}

const CARDS: Card[] = [
  {
    id: 'edit',
    title: 'Edit PDF',
    text: 'Change text, fonts, images and shapes inside the PDF',
    icon: <TextCursorInput />,
    color: '#e5484d',
    run: async () => {
      if (await needPdf()) {
        setTool('edit');
        toast('Click any paragraph to edit it, or any image/shape to move, resize or delete it.');
      }
    },
  },
  {
    id: 'img2pdf',
    title: 'Images to PDF',
    text: 'Put several photos or scans into one PDF',
    icon: <Images />,
    color: '#f5a524',
    run: async (open) => {
      const images = await pickImages();
      if (images.length) open({ kind: 'images', mode: 'new', images });
    },
  },
  {
    id: 'office2pdf',
    title: 'Word / Excel / PowerPoint to PDF',
    text: 'Convert Office documents into PDF',
    icon: <FileType2 />,
    color: '#3e63dd',
    run: () => convertOfficeToPdf(),
  },
  {
    id: 'pdf2word',
    title: 'PDF to Word',
    text: 'Turn a PDF into an editable .docx file',
    icon: <FileText />,
    color: '#2b6cb0',
    run: async () => {
      if (await needPdf()) await convertPdfToWord();
    },
  },
  {
    id: 'pdf2img',
    title: 'PDF to images',
    text: 'Save pages as PNG or JPG pictures',
    icon: <FileImage />,
    color: '#12a594',
    run: async (open) => {
      if (await needPdf()) open({ kind: 'toImages' });
    },
  },
  {
    id: 'combine',
    title: 'Combine files',
    text: 'Merge several PDFs into one',
    icon: <Combine />,
    color: '#8e4ec6',
    run: async () => {
      const files = await platform.openPdfs(true);
      if (files.length) await openFiles(files);
    },
  },
  {
    id: 'organize',
    title: 'Organize pages',
    text: 'Delete, reorder, rotate, insert pages',
    icon: <LayoutGrid />,
    color: '#30a46c',
    run: async () => {
      if (await needPdf()) toast('Use the page list on the left: drag to reorder, hover a page to rotate or delete it, buttons below to insert pages.');
    },
  },
  {
    id: 'split',
    title: 'Split PDF',
    text: 'Save page ranges as separate PDFs',
    icon: <Scissors />,
    color: '#d6409f',
    run: async (open) => {
      if (await needPdf()) open({ kind: 'split' });
    },
  },
  {
    id: 'sign',
    title: 'Fill & Sign',
    text: 'Fill forms and add your signature',
    icon: <Signature />,
    color: '#0d74ce',
    run: async (_o, openSignature) => {
      if (await needPdf()) openSignature();
    },
  },
];

export function AllTools({ openDialog, openSignature, onDone }: { openDialog: (d: Dialog) => void; openSignature: () => void; onDone?: () => void }) {
  return (
    <div className="all-tools">
      {CARDS.map((c) => (
        <button
          key={c.id}
          className="tool-card"
          data-tool={c.id}
          onClick={async () => {
            onDone?.();
            await c.run(openDialog, openSignature);
          }}
        >
          <span className="tool-icon" style={{ background: c.color }}>
            {c.icon}
          </span>
          <span className="tool-title">{c.title}</span>
          <span className="tool-text">{c.text}</span>
        </button>
      ))}
    </div>
  );
}

export function ToolsModal({ onClose, openDialog, openSignature }: { onClose: () => void; openDialog: (d: Dialog) => void; openSignature: () => void }) {
  return (
    <div className="modal-back" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal wide">
        <div className="modal-head">
          <h2>
            <PenLine size={18} /> All tools
          </h2>
          <button className="icon-btn" onClick={onClose} title="Close">
            <X size={18} />
          </button>
        </div>
        <AllTools openDialog={openDialog} openSignature={openSignature} onDone={onClose} />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- dialogs
export function ToolDialog({ dialog, onClose }: { dialog: Exclude<Dialog, null>; onClose: () => void }) {
  return (
    <div className="modal-back" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal">
        {dialog.kind === 'images' && <ImagesDialog initial={dialog.images} mode={dialog.mode} onClose={onClose} />}
        {dialog.kind === 'toImages' && <ToImagesDialog onClose={onClose} />}
        {dialog.kind === 'split' && <SplitDialog onClose={onClose} />}
      </div>
    </div>
  );
}

function Head({ title, onClose }: { title: string; onClose: () => void }) {
  return (
    <div className="modal-head">
      <h2>{title}</h2>
      <button className="icon-btn" onClick={onClose} title="Close">
        <X size={18} />
      </button>
    </div>
  );
}

function ImagesDialog({ initial, mode, onClose }: { initial: PickedImage[]; mode: 'new' | 'insert'; onClose: () => void }) {
  const [images, setImages] = useState(initial);
  const [opt, setOpt] = useState<ImagesToPdfOptions>({ pageSize: 'a4', orientation: 'auto', margin: 18 });
  const [dragId, setDragId] = useState<string | null>(null);
  const move = (i: number, d: number) =>
    setImages((l) => {
      const n = l.slice();
      const j = i + d;
      if (j < 0 || j >= n.length) return l;
      [n[i], n[j]] = [n[j], n[i]];
      return n;
    });
  return (
    <>
      <Head title={mode === 'insert' ? 'Insert images as pages' : 'Images to PDF'} onClose={onClose} />
      <div className="modal-body">
        <p className="muted small">Drag the pictures to change their order. Each picture becomes one page.</p>
        <div className="img-list">
          {images.map((im, i) => (
            <div
              key={im.id}
              className={`img-item${dragId === im.id ? ' dragging' : ''}`}
              draggable
              onDragStart={() => setDragId(im.id)}
              onDragEnd={() => setDragId(null)}
              onDragOver={(e) => {
                e.preventDefault();
                if (!dragId || dragId === im.id) return;
                setImages((l) => {
                  const from = l.findIndex((x) => x.id === dragId);
                  const n = l.slice();
                  const [it] = n.splice(from, 1);
                  n.splice(i, 0, it);
                  return n;
                });
              }}
            >
              <img src={im.dataUrl} alt="" />
              <span className="img-num">{i + 1}</span>
              <div className="img-actions">
                <button title="Move earlier" onClick={() => move(i, -1)}>
                  <ArrowUp size={13} />
                </button>
                <button title="Move later" onClick={() => move(i, 1)}>
                  <ArrowDown size={13} />
                </button>
                <button title="Remove" onClick={() => setImages((l) => l.filter((x) => x.id !== im.id))}>
                  <Trash2 size={13} />
                </button>
              </div>
            </div>
          ))}
          <button className="img-add" onClick={async () => setImages([...images, ...(await pickImages())])}>
            + Add images
          </button>
        </div>
        <div className="form-row">
          <label>
            Page size
            <select value={opt.pageSize} onChange={(e) => setOpt({ ...opt, pageSize: e.target.value as ImagesToPdfOptions['pageSize'] })}>
              <option value="a4">A4</option>
              <option value="letter">Letter</option>
              <option value="fit">Same as the picture</option>
            </select>
          </label>
          <label>
            Orientation
            <select disabled={opt.pageSize === 'fit'} value={opt.orientation} onChange={(e) => setOpt({ ...opt, orientation: e.target.value as ImagesToPdfOptions['orientation'] })}>
              <option value="auto">Automatic</option>
              <option value="portrait">Portrait</option>
              <option value="landscape">Landscape</option>
            </select>
          </label>
          <label>
            Margin
            <select value={opt.margin} onChange={(e) => setOpt({ ...opt, margin: Number(e.target.value) })}>
              <option value={0}>None</option>
              <option value={18}>Small</option>
              <option value={42}>Large</option>
            </select>
          </label>
        </div>
      </div>
      <div className="modal-foot">
        <button className="btn" onClick={onClose}>
          Cancel
        </button>
        <button
          className="btn primary"
          disabled={!images.length}
          onClick={async () => {
            onClose();
            await createPdfFromImages(images, opt, mode);
          }}
        >
          {mode === 'insert' ? `Insert ${images.length} page${images.length === 1 ? '' : 's'}` : `Create PDF (${images.length} page${images.length === 1 ? '' : 's'})`}
        </button>
      </div>
    </>
  );
}

function ToImagesDialog({ onClose }: { onClose: () => void }) {
  const pages = useStore((s) => s.doc.pages.length);
  const current = useStore((s) => s.currentPage);
  const [format, setFormat] = useState<'png' | 'jpeg'>('png');
  const [dpi, setDpi] = useState(150);
  const [which, setWhich] = useState<'all' | 'current' | 'range'>('all');
  const [range, setRange] = useState('');
  const run = async () => {
    let list: number[] | undefined;
    if (which === 'current') list = [current];
    if (which === 'range') {
      const g = parseRanges(range, pages);
      if (typeof g === 'string') return toast(g, 'error');
      list = [...new Set(g.flat())];
    }
    onClose();
    await exportPagesAsImages({ format, dpi, pages: list });
  };
  return (
    <>
      <Head title="PDF to images" onClose={onClose} />
      <div className="modal-body">
        <div className="form-row">
          <label>
            Format
            <select value={format} onChange={(e) => setFormat(e.target.value as 'png' | 'jpeg')}>
              <option value="png">PNG (sharp, bigger files)</option>
              <option value="jpeg">JPG (smaller files)</option>
            </select>
          </label>
          <label>
            Quality
            <select value={dpi} onChange={(e) => setDpi(Number(e.target.value))}>
              <option value={96}>Screen (96 dpi)</option>
              <option value={150}>Good (150 dpi)</option>
              <option value={300}>Print (300 dpi)</option>
            </select>
          </label>
        </div>
        <div className="radio-col">
          <label>
            <input type="radio" checked={which === 'all'} onChange={() => setWhich('all')} /> All {pages} pages
          </label>
          <label>
            <input type="radio" checked={which === 'current'} onChange={() => setWhich('current')} /> Current page ({current + 1})
          </label>
          <label>
            <input type="radio" checked={which === 'range'} onChange={() => setWhich('range')} /> Pages:
            <input type="text" placeholder="e.g. 1-3, 5" value={range} onFocus={() => setWhich('range')} onChange={(e) => setRange(e.target.value)} />
          </label>
        </div>
      </div>
      <div className="modal-foot">
        <button className="btn" onClick={onClose}>
          Cancel
        </button>
        <button className="btn primary" onClick={run}>
          Save images
        </button>
      </div>
    </>
  );
}

function SplitDialog({ onClose }: { onClose: () => void }) {
  const pages = useStore((s) => s.doc.pages.length);
  const [mode, setMode] = useState<'ranges' | 'every'>('ranges');
  const [ranges, setRanges] = useState('');
  const [every, setEvery] = useState(1);
  const groups = (): number[][] | string => {
    if (mode === 'every') {
      const n = Math.max(1, Math.floor(every));
      const out: number[][] = [];
      for (let i = 0; i < pages; i += n) out.push(Array.from({ length: Math.min(n, pages - i) }, (_, k) => i + k));
      return out;
    }
    return parseRanges(ranges, pages);
  };
  const g = groups();
  return (
    <>
      <Head title="Split PDF" onClose={onClose} />
      <div className="modal-body">
        <div className="radio-col">
          <label>
            <input type="radio" checked={mode === 'ranges'} onChange={() => setMode('ranges')} /> By page ranges (each range = one file):
            <input type="text" placeholder="e.g. 1-3, 4-6, 7-end" value={ranges} onFocus={() => setMode('ranges')} onChange={(e) => setRanges(e.target.value)} />
          </label>
          <label>
            <input type="radio" checked={mode === 'every'} onChange={() => setMode('every')} /> Every
            <input type="number" min={1} max={pages} value={every} style={{ width: 64 }} onFocus={() => setMode('every')} onChange={(e) => setEvery(Number(e.target.value))} /> page(s)
          </label>
        </div>
        <p className={`small ${typeof g === 'string' ? 'error-text' : 'muted'}`}>
          {typeof g === 'string' ? (ranges || mode === 'every' ? g : `The document has ${pages} pages.`) : `Will create ${g.length} PDF file${g.length === 1 ? '' : 's'}.`}
        </p>
      </div>
      <div className="modal-foot">
        <button className="btn" onClick={onClose}>
          Cancel
        </button>
        <button
          className="btn primary"
          disabled={typeof g === 'string'}
          onClick={async () => {
            if (typeof g === 'string') return;
            onClose();
            await splitDocument(g);
          }}
        >
          Split
        </button>
      </div>
    </>
  );
}


