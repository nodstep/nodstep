/**
 * A Word document (.docx) made from the job's data: a title, headings, text,
 * labelled fields and tables.
 *
 * It is written here, part by part, and not by filling in a template or
 * turning HTML into a document. Every value is put in as text: nothing in it
 * can become markup, a link, a field, a picture or a macro, whoever wrote it.
 */
import { crc32, deflateRawSync } from 'node:zlib';

export type DocumentBlock =
  | { kind: 'heading'; text: string }
  | { kind: 'text'; text: string }
  | { kind: 'fields'; fields: { label: string; value: string }[] }
  /** Rows of cells. With "header", the first row is the titles of the columns. */
  | { kind: 'table'; rows: unknown[][]; header: boolean };

export const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

/* ---------- The text ---------- */

/** Text as XML: the characters XML does not allow are dropped, the ones it reads as markup are escaped. */
const xml = (s: string) =>
  s
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F￾￿\p{Cs}]/gu, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

const str = (v: unknown) => (v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));

/** One paragraph. A line break in the text is a line break in the paragraph. */
function paragraph(text: string, options: { style?: string; bold?: boolean; right?: boolean } = {}): string {
  const lines = text.split(/\r\n|\r|\n/);
  const props = (options.style ? '<w:pStyle w:val="' + options.style + '"/>' : '') + (options.right ? '<w:jc w:val="right"/>' : '');
  const run = lines.map((line) => '<w:t xml:space="preserve">' + xml(line) + '</w:t>').join('<w:br/>');
  return '<w:p>' + (props ? '<w:pPr>' + props + '</w:pPr>' : '') + '<w:r>' + (options.bold ? '<w:rPr><w:b/></w:rPr>' : '') + run + '</w:r></w:p>';
}

/** Text as paragraphs: an empty line starts a new one. */
const paragraphs = (text: string) =>
  text
    .split(/(?:\r\n|\r|\n)[ \t]*(?:\r\n|\r|\n)+/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => paragraph(p))
    .join('');

/** The width between the margins of an A4 page, in twentieths of a point. */
const WIDTH = 9026;

function table(rows: string[][], widths: number[], options: { lines: boolean; cell: (row: number, column: number) => { bold?: boolean; right?: boolean } }): string {
  const border = (side: string) => '<w:' + side + ' w:val="single" w:sz="4" w:space="0" w:color="999999"/>';
  const borders = options.lines ? '<w:tblBorders>' + ['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map(border).join('') + '</w:tblBorders>' : '';
  const body = rows
    .map(
      (row, r) =>
        '<w:tr>' +
        widths
          .map((width, c) => '<w:tc><w:tcPr><w:tcW w:w="' + width + '" w:type="dxa"/></w:tcPr>' + paragraph(row[c] ?? '', { style: 'Cell', ...options.cell(r, c) }) + '</w:tc>')
          .join('') +
        '</w:tr>',
    )
    .join('');
  return (
    '<w:tbl><w:tblPr><w:tblW w:w="' + WIDTH + '" w:type="dxa"/>' + borders + '<w:tblLayout w:type="fixed"/></w:tblPr>' +
    '<w:tblGrid>' + widths.map((w) => '<w:gridCol w:w="' + w + '"/>').join('') + '</w:tblGrid>' +
    body +
    // A paragraph after it: two tables in a row would otherwise join into one.
    '</w:tbl><w:p/>'
  );
}

function block(b: DocumentBlock): string {
  switch (b.kind) {
    case 'heading':
      return paragraph(b.text.trim(), { style: 'Heading1' });
    case 'text':
      return paragraphs(b.text);
    case 'fields': {
      const label = Math.round(WIDTH * 0.3);
      return table(b.fields.map((f) => [f.label, f.value]), [label, WIDTH - label], { lines: false, cell: (_, c) => ({ bold: c === 0 }) });
    }
    case 'table': {
      const columns = Math.max(1, ...b.rows.map((r) => r.length));
      const width = Math.floor(WIDTH / columns);
      return table(b.rows.map((r) => r.map(str)), Array.from({ length: columns }, () => width), {
        lines: true,
        // Titles in bold; numbers to the right, as in a spreadsheet.
        cell: (r, c) => ({ bold: b.header && r === 0, right: typeof b.rows[r]?.[c] === 'number' }),
      });
    }
  }
}

/* ---------- The parts of the file ---------- */

const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const RELATIONSHIPS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

const CONTENT_TYPES =
  HEAD +
  '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  '<Default Extension="xml" ContentType="application/xml"/>' +
  '<Override PartName="/word/document.xml" ContentType="' + DOCX + '.main+xml"/>' +
  '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
  '</Types>';

const relationships = (type: string, target: string) =>
  HEAD +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  '<Relationship Id="rId1" Type="' + RELATIONSHIPS + '/' + type + '" Target="' + target + '"/>' +
  '</Relationships>';

const style = (id: string, name: string, paragraphProps: string, runProps: string, basedOn = true) =>
  '<w:style w:type="paragraph"' + (basedOn ? '' : ' w:default="1"') + ' w:styleId="' + id + '"><w:name w:val="' + name + '"/>' +
  (basedOn ? '<w:basedOn w:val="Normal"/>' : '') +
  (paragraphProps ? '<w:pPr>' + paragraphProps + '</w:pPr>' : '') +
  (runProps ? '<w:rPr>' + runProps + '</w:rPr>' : '') +
  '</w:style>';

/** No font is named for Chinese, Japanese or Korean text: the reader's own program chooses one it has. */
const STYLES =
  HEAD +
  '<w:styles ' + W + '>' +
  '<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:cs="Arial"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr></w:rPrDefault>' +
  '<w:pPrDefault><w:pPr><w:spacing w:after="160" w:line="276" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>' +
  style('Normal', 'Normal', '', '', false) +
  style('Title', 'Title', '<w:spacing w:after="280"/>', '<w:b/><w:sz w:val="40"/><w:szCs w:val="40"/>') +
  style('Heading1', 'heading 1', '<w:keepNext/><w:spacing w:before="280" w:after="120"/><w:outlineLvl w:val="0"/>', '<w:b/><w:sz w:val="28"/><w:szCs w:val="28"/>') +
  style('Cell', 'Table cell', '<w:spacing w:before="40" w:after="40" w:line="240" w:lineRule="auto"/>', '') +
  '</w:styles>';

/* ---------- The zip that holds them ---------- */

/** A zip of the parts, written so that both of its lists agree and nothing lies between the parts. */
function zip(parts: { name: string; content: string }[]): Buffer {
  const now = new Date();
  const time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const date = ((Math.max(1980, now.getFullYear()) - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  const files: Buffer[] = [];
  const directory: Buffer[] = [];
  let at = 0;
  for (const part of parts) {
    const name = Buffer.from(part.name);
    const plain = Buffer.from(part.content);
    const packed = deflateRawSync(plain);
    // What both lists say about the part: version, flags, method, time, date, checksum, sizes, length of the name.
    const about = Buffer.alloc(26);
    about.writeUInt16LE(20, 0);
    about.writeUInt16LE(8, 4);
    about.writeUInt16LE(time, 6);
    about.writeUInt16LE(date, 8);
    about.writeUInt32LE(crc32(plain), 10);
    about.writeUInt32LE(packed.length, 14);
    about.writeUInt32LE(plain.length, 18);
    about.writeUInt16LE(name.length, 22);
    const local = Buffer.alloc(4);
    local.writeUInt32LE(0x04034b50);
    const listed = Buffer.alloc(6);
    listed.writeUInt32LE(0x02014b50);
    listed.writeUInt16LE(20, 4);
    // After the name's length in the directory: no extra field or comment, disk 0, no attributes, then where the part starts.
    const where = Buffer.alloc(14);
    where.writeUInt32LE(at, 10);
    files.push(local, about, name, packed);
    directory.push(listed, about, where, name);
    at += 4 + 26 + name.length + packed.length;
  }
  const listing = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(parts.length, 8);
  end.writeUInt16LE(parts.length, 10);
  end.writeUInt32LE(listing.length, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...files, listing, end]);
}

/** The Word document: its title, then each block in the order given. */
export function wordDocument(title: string, blocks: DocumentBlock[]): Buffer {
  const body = (title.trim() ? paragraph(title.trim(), { style: 'Title' }) : '') + blocks.map(block).join('');
  const page = '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr>';
  return zip([
    { name: '[Content_Types].xml', content: CONTENT_TYPES },
    { name: '_rels/.rels', content: relationships('officeDocument', 'word/document.xml') },
    { name: 'word/document.xml', content: HEAD + '<w:document ' + W + '><w:body>' + body + page + '</w:body></w:document>' },
    { name: 'word/_rels/document.xml.rels', content: relationships('styles', 'styles.xml') },
    { name: 'word/styles.xml', content: STYLES },
  ]);
}
