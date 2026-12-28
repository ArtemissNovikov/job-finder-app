// Минимальный PDF с текстом по строкам — и картинка, которую приложение из него сделало.
import { createCanvas, loadImage } from '@napi-rs/canvas';

const CYRILLIC = '/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /X def /CMapType 2 def 1 begincodespacerange <00> <ff> endcodespacerange 1 beginbfrange <c0> <ff> <0410> endbfrange endcmap end end';
const oneByte = (line: string) => line.replace(/[А-я]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x410 + 0xc0));

export function pdfOf(lines: string[], place = '50 780 Td'): Uint8Array {
  const stream = `BT /F1 12 Tf ${place} 14 TL ${lines.map((l) => `(${oneByte(l)}) '`).join(' ')} ET`;
  if (!/[А-я]/.test(lines.join())) return pdfWith(stream);
  return pdfWith(stream, [`<< /Length ${CYRILLIC.length} >>\nstream\n${CYRILLIC}\nendstream`], { font: '/Encoding /WinAnsiEncoding /ToUnicode 6 0 R' });
}

/** Строки `pdfOf(lines)`, где на картинке есть хоть одна тёмная точка: закрашенная полоса — серая. */
export async function readable(png: Buffer, lines: string[]): Promise<string[]> {
  const image = await loadImage(png);
  const ctx = createCanvas(image.width, image.height).getContext('2d');
  ctx.drawImage(image, 0, 0);
  const scale = image.width / 595;
  return lines.filter((_, i) => {
    const { data } = ctx.getImageData(0, Math.floor((62 + 14 * (i + 1) - 9) * scale), image.width, Math.floor(9 * scale));
    for (let p = 0; p < data.length; p += 4) if (data[p] < 140) return true;
    return false;
  });
}

/** `more` — объекты с шестого: таблица символов шрифта, поле формы, вставленная картинка. */
export function pdfWith(stream: string, more: string[] = [], { page = '', resources = '', font = '' } = {}): Uint8Array {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> ${resources} >> ${page} >>`,
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica ${font} >>`,
    ...more,
  ];
  let body = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((o, i) => {
    offsets.push(body.length);
    body += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(body, 'latin1'));
}
