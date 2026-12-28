import fs from 'fs';
import path from 'path';
import { deflateSync, zipSync, strToU8 } from 'fflate';
import { parseXml, decodeEntities } from '../core/fs/xml';
import { cellRef, excelDate, MAX_ROWS, numberText, OfficeError, readCsv, readDocx, readPptx, readXlsx } from '../domains/resource/office';

/** sample.docx / sample.xlsx / sample.pptx were written by python-docx, openpyxl and python-pptx; shared.xlsx by XlsxWriter (which, like Excel, uses shared strings). */
const fx = (n: string) => new Uint8Array(fs.readFileSync(path.join(__dirname, 'fixtures', n)));
const txt = (runs: Array<{ text: string }>) => runs.map((r) => r.text).join('');

describe('xml reader', () => {
  it('decodes the five entities and numeric references, and leaves unknown ones alone', () => {
    expect(decodeEntities('R&amp;D &lt;x&gt; &quot;q&quot; &apos;a&apos; &#65;&#x42; &bogus; &#0; &#xD800;')).toBe('R&D <x> "q" \'a\' AB &bogus; &#0; &#xD800;');
  });
  it('does not expand entity declarations (billion laughs) and skips the DOCTYPE', () => {
    const bomb = '<?xml version="1.0"?><!DOCTYPE l [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;"> ]><l>&b;</l>';
    const n = parseXml(bomb);
    expect(n.n).toBe('l');
    expect(n.t).toBe('&b;');
  });
  it('is linear on adversarial input and rejects unterminated tags and deep nesting', () => {
    const t0 = Date.now();
    parseXml(`<a>${'<b x="1"'.repeat(1) + '/>'}${'<c "'.repeat(0)}</a>`);
    parseXml('<a>' + '<b a="x>y"/>'.repeat(50000) + '</a>');
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(() => parseXml('<a><b attr="oops></a>')).toThrow('Unterminated tag');
    expect(() => parseXml('<a>'.repeat(500))).toThrow('nested too deeply');
  });
  it('keeps attribute prefixes and strips element prefixes', () => {
    const n = parseXml('<w:p xmlns:w="u"><w:r w:val="1" r:id="rId7" id="5"/></w:p>');
    expect(n.n).toBe('p');
    expect(n.c[0].n).toBe('r');
    expect(n.c[0].a).toEqual({ 'w:val': '1', 'r:id': 'rId7', id: '5' });
  });
});

describe('Word', () => {
  const d = readDocx(fx('sample.docx'));
  it('reads headings, formatted runs with entities decoded, lists and tables in order', () => {
    expect(d.blocks.map((b) => b.t)).toEqual(['h', 'h', 'p', 'li', 'li', 'li', 'li', 'table', 'p']);
    const [h1, h2, p] = d.blocks as any[];
    expect([h1.level, txt(h1.runs)]).toEqual([1, 'Unit 3: Backpropagation']);
    expect([h2.level, txt(h2.runs)]).toEqual([2, '3.4 The update rule']);
    expect(txt(p.runs)).toBe('The error at the output layer is passed backwards through the network, with R&D <x> & "quotes". Italic');
    expect(p.runs.find((r: any) => r.b)?.text).toBe('backwards');
    expect(p.runs.find((r: any) => r.i)?.text).toBe('Italic');
  });
  it('tells bullets from numbers and counts numbers from 1', () => {
    expect((d.blocks.filter((b) => b.t === 'li') as any[]).map((b) => `${b.marker} ${txt(b.runs)}`)).toEqual(['• First point', '• Second point', '1. Step one', '2. Step two']);
  });
  it('reads a table with empty cells', () => {
    expect((d.blocks.find((b) => b.t === 'table') as any).rows).toEqual([['Host', 'RTT', 'TTL'], ['a.edu', '12.4', '64'], ['b.edu', '', '58']]);
  });
  it('keeps line breaks inside a paragraph', () => {
    expect(txt((d.blocks[8] as any).runs)).toBe('Line one\nLine two after a break');
  });
  it('refuses things that are not Word files', () => {
    expect(() => readDocx(strToU8('not a zip'))).toThrow(OfficeError);
    expect(() => readDocx(zipSync({ 'hello.txt': strToU8('x') }))).toThrow('No document');
    expect(() => readDocx(fx('sample.xlsx'))).toThrow('No document');
  });
});

describe('Excel', () => {
  it('reads inline strings, numbers without float noise, blanks and formulas', () => {
    const w = readXlsx(fx('sample.xlsx'));
    expect(w.sheets.map((s) => [s.name, s.totalRows, s.cols])).toEqual([['Experiments', 4, 4], ['Readings', 1200, 3]]);
    expect(w.sheets[0].rows).toEqual([['No.', 'Experiment', 'Marks', 'Remarks'], ['1', 'TCP sockets', '18.5', 'Good'], ['2', 'Routing', '', 'Not submitted'], ['3', '', '7', 'formula']]);
  });
  it('shows only the first 1,000 rows of a long sheet but reports the real count', () => {
    const s = readXlsx(fx('sample.xlsx')).sheets[1];
    expect(s.rows).toHaveLength(MAX_ROWS);
    expect(s.totalRows).toBe(1200);
    expect(s.rows[999]).toEqual(['1000', 'host1000', '1500']);
  });
  it('reads shared strings, gaps by cell reference, booleans, formula results, dates and phonetic-free text', () => {
    const s = readXlsx(fx('shared.xlsx')).sheets[0];
    expect(s.rows[0]).toEqual(['Name', 'Score', 'Note']);
    expect(s.rows[1]).toEqual(['Aanya', '18.5', 'A & B <ok>']);
    expect(s.rows[2]).toEqual(['Rohan']); // trailing blanks are not invented
    expect(s.rows[3]).toEqual(['Total', '37', 'TRUE']);
    expect(s.rows[5]).toEqual(['  spaced  ']);
  });
  it('places cells by reference, so a skipped column keeps its place', () => {
    expect(cellRef('C4')).toEqual({ col: 2, row: 3 });
    expect(cellRef('AB12')).toEqual({ col: 27, row: 11 });
    expect(cellRef('1A')).toBeNull();
    const zip = zipSync({
      'xl/workbook.xml': strToU8('<workbook xmlns:r="x"><sheets><sheet name="S" sheetId="1" r:id="rId1"/><sheet name="Hidden" state="hidden" sheetId="2" r:id="rId2"/></sheets></workbook>'),
      'xl/_rels/workbook.xml.rels': strToU8('<Relationships><Relationship Id="rId1" Type="http://x/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://x/worksheet" Target="/xl/worksheets/sheet2.xml"/></Relationships>'),
      'xl/worksheets/sheet1.xml': strToU8('<worksheet><sheetData><row r="2"><c r="C2" t="inlineStr"><is><t>c</t></is></c><c r="E2"><v>0.30000000000000004</v></c></row></sheetData></worksheet>'),
    });
    const w = readXlsx(zip);
    expect(w.sheets).toHaveLength(1);
    expect(w.sheets[0].rows).toEqual([[], ['', '', 'c', '', '0.3']]);
  });
  it('shows dates as dates, not serial numbers', () => {
    expect(excelDate(45000)).toBe('2023-03-15');
    expect(excelDate(45000.5)).toBe('2023-03-15 12:00');
    expect(excelDate(59)).toBe('1900-02-28');
    expect(excelDate(61)).toBe('1900-03-01');
    expect(excelDate(1, true)).toBe('1904-01-02');
    expect(numberText('0.30000000000000004')).toBe('0.3');
    expect(numberText('1E+30')).toBe('1e+30');
    const zip = zipSync({
      'xl/workbook.xml': strToU8('<workbook xmlns:r="x"><sheets><sheet name="D" r:id="rId1"/></sheets></workbook>'),
      'xl/_rels/workbook.xml.rels': strToU8('<Relationships><Relationship Id="rId1" Type="http://x/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'),
      'xl/styles.xml': strToU8('<styleSheet><numFmts><numFmt numFmtId="164" formatCode="dd/mm/yyyy"/><numFmt numFmtId="165" formatCode="0.00&quot;d&quot;"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="164"/><xf numFmtId="165"/></cellXfs></styleSheet>'),
      'xl/worksheets/sheet1.xml': strToU8('<worksheet><sheetData><row r="1"><c r="A1" s="0"><v>45000</v></c><c r="B1" s="1"><v>45000</v></c><c r="C1" s="2"><v>45000</v></c><c r="D1" s="3"><v>45000</v></c></row></sheetData></worksheet>'),
    });
    expect(readXlsx(zip).sheets[0].rows[0]).toEqual(['45000', '2023-03-15', '2023-03-15', '45000']);
  });
  it('refuses a zip that expands past the limit before inflating it', () => {
    const big = zipSync({ 'xl/workbook.xml': strToU8('<workbook/>'), 'xl/worksheets/sheet1.xml': new Uint8Array(21 * 1024 * 1024) });
    expect(big.length).toBeLessThan(100_000); // a bomb: tiny on disk
    expect(() => readXlsx(big)).toThrow('A part of the file is too large');
  });
  it('reads CSV with quotes, embedded commas, newlines, BOM, semicolons and CRLF', () => {
    const w = readCsv('﻿Name,Note\r\n"Smith, J","said ""hi""\nthere"\r\nplain,\r\n');
    expect(w.sheets[0].rows).toEqual([['Name', 'Note'], ['Smith, J', 'said "hi"\nthere'], ['plain', '']]);
    expect(readCsv('a;b;c\n1;2;3').sheets[0].rows).toEqual([['a', 'b', 'c'], ['1', '2', '3']]);
    expect(readCsv('').sheets[0].rows).toEqual([]);
    const long = readCsv(Array.from({ length: 2500 }, (_, i) => `${i},x`).join('\n')).sheets[0];
    expect([long.rows.length, long.totalRows]).toEqual([MAX_ROWS, 2500]);
  });
});

describe('PowerPoint', () => {
  it('reads slides in presentation order with title, bullets and speaker notes', () => {
    const d = readPptx(fx('sample.pptx'));
    expect(d.slides).toEqual([
      { title: 'Routing algorithms', bullets: [{ text: 'Distance vector', level: 0 }, { text: 'Link state', level: 0 }], notes: 'Mention Bellman-Ford.', pictures: 0 },
      { title: 'Summary & next', bullets: [], notes: '', pictures: 0 },
    ]);
  });
  it('follows the slide list, not the file names', () => {
    const slide = (t: string) => strToU8(`<sld><cSld><spTree><sp><nvSpPr><nvPr><ph type="title"/></nvPr></nvSpPr><txBody><p><r><t>${t}</t></r></p></txBody></sp></spTree></cSld></sld>`);
    const d = readPptx(zipSync({
      'ppt/presentation.xml': strToU8('<presentation xmlns:r="x"><sldIdLst><sldId id="256" r:id="rId9"/><sldId id="257" r:id="rId7"/></sldIdLst></presentation>'),
      'ppt/_rels/presentation.xml.rels': strToU8('<Relationships><Relationship Id="rId7" Type="http://x/slide" Target="slides/slide1.xml"/><Relationship Id="rId9" Type="http://x/slide" Target="slides/slide2.xml"/></Relationships>'),
      'ppt/slides/slide1.xml': slide('was first on disk'),
      'ppt/slides/slide2.xml': slide('is first in the deck'),
    }));
    expect(d.slides.map((s) => s.title)).toEqual(['is first in the deck', 'was first on disk']);
  });
  it('refuses a file with no slides', () => {
    expect(() => readPptx(zipSync({ 'ppt/presentation.xml': strToU8('<presentation/>') }))).toThrow('No slides');
    expect(() => readPptx(fx('sample.docx'))).toThrow('No presentation');
  });
});

describe('ZIP bomb hardening', () => {
  const u16 = (v: number) => [v & 0xff, (v >>> 8) & 0xff];
  const u32 = (v: number) => [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
  const concat = (parts: Uint8Array[]): Uint8Array => {
    const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
    let off = 0;
    for (const p of parts) { out.set(p, off); off += p.length; }
    return out;
  };
  const makeLocalHeader = (name: Uint8Array, compressedSize: number, originalSize: number, compression = 0, flags = 0) => new Uint8Array([
    0x50, 0x4b, 0x03, 0x04, // local file header signature
    ...u16(20),             // version needed
    ...u16(flags),          // general purpose bit flag
    ...u16(compression),    // compression method
    0, 0, 0, 0,             // mod time/date
    0, 0, 0, 0,             // crc32
    ...u32(compressedSize),
    ...u32(originalSize),
    ...u16(name.length),
    ...u16(0),              // extra length
    ...name,
  ]);
  const makeCentralHeader = (name: Uint8Array, compressedSize: number, originalSize: number, localOffset: number, compression = 0, flags = 0) => new Uint8Array([
    0x50, 0x4b, 0x01, 0x02, // central directory signature
    ...u16(20), ...u16(20), // versions
    ...u16(flags),
    ...u16(compression),
    0, 0, 0, 0,             // mod time/date
    0, 0, 0, 0,             // crc32
    ...u32(compressedSize),
    ...u32(originalSize),
    ...u16(name.length),
    ...u16(0), ...u16(0),   // extra, comment length
    ...u16(0), ...u16(0),   // disk start, internal attrs
    0, 0, 0, 0,             // external attrs
    ...u32(localOffset),
    ...name,
  ]);
  const makeDataDescriptor = (compressedSize: number, originalSize: number) => new Uint8Array([
    0x50, 0x4b, 0x07, 0x08, // data descriptor signature
    0, 0, 0, 0,             // crc32
    ...u32(compressedSize),
    ...u32(originalSize),
  ]);
  const makeEocd = (entryCount: number, cdSize: number, cdOffset: number) => new Uint8Array([
    0x50, 0x4b, 0x05, 0x06, // end of central directory signature
    0, 0, 0, 0,             // disk numbers
    ...u16(entryCount),
    ...u16(entryCount),
    ...u32(cdSize),
    ...u32(cdOffset),
    0, 0,                   // comment length
  ]);
  const buildZip = (entries: Array<{ name: string; data: Uint8Array; compression?: number; declaredSize?: number; declaredOriginalSize?: number; flags?: number; withDescriptor?: boolean }>) => {
    const localParts: Uint8Array[] = [];
    const cdParts: Uint8Array[] = [];
    let offset = 0;
    for (const e of entries) {
      const name = strToU8(e.name);
      const cmp = e.compression ?? 0;
      const flags = e.flags ?? 0;
      const compSize = e.declaredSize ?? e.data.length;
      const origSize = e.declaredOriginalSize ?? e.data.length;
      const lh = makeLocalHeader(name, e.withDescriptor ? 0 : compSize, e.withDescriptor ? 0 : origSize, cmp, flags);
      localParts.push(lh, e.data);
      const dd = e.withDescriptor ? makeDataDescriptor(compSize, origSize) : new Uint8Array(0);
      if (dd.length) localParts.push(dd);
      cdParts.push(makeCentralHeader(name, compSize, origSize, offset, cmp, flags));
      offset += lh.length + e.data.length + dd.length;
    }
    const cd = concat(cdParts);
    return concat([...localParts, cd, makeEocd(entries.length, cd.length, offset)]);
  };

  const buildOverlappingStoreZip = (
    prefixEntries: Array<{ name: string; data: Uint8Array }>,
    targetName: string,
    targetData: Uint8Array,
    cdNames: string[],
    declaredOriginalSize = 0,
  ) => {
    const localParts: Uint8Array[] = [];
    const cdParts: Uint8Array[] = [];
    let offset = 0;
    const addLocal = (nameStr: string, data: Uint8Array, origSize: number) => {
      const name = strToU8(nameStr);
      const lh = makeLocalHeader(name, data.length, origSize, 0);
      const start = offset;
      localParts.push(lh, data);
      offset += lh.length + data.length;
      return { name, start };
    };
    for (const p of prefixEntries) {
      const added = addLocal(p.name, p.data, p.data.length);
      cdParts.push(makeCentralHeader(added.name, p.data.length, p.data.length, added.start, 0));
    }
    const target = addLocal(targetName, targetData, declaredOriginalSize);
    for (const cdName of cdNames) {
      cdParts.push(makeCentralHeader(strToU8(cdName), targetData.length, declaredOriginalSize, target.start, 0));
    }
    const cd = concat(cdParts);
    return concat([...localParts, cd, makeEocd(cdParts.length, cd.length, offset)]);
  };

  const padXmlToSize = (xmlBody: string, targetBytes: number): Uint8Array => {
    const overhead = xmlBody.length + 7; // <!-- ... -->
    if (targetBytes < overhead) throw new Error('targetBytes too small for XML body');
    const padded = `${xmlBody}<!--${'a'.repeat(targetBytes - overhead)}-->`;
    const bytes = strToU8(padded);
    if (bytes.length !== targetBytes) throw new Error(`Expected ${targetBytes} bytes, got ${bytes.length}`);
    return bytes;
  };

  const MAX_PART = 20 * 1024 * 1024;
  const MAX_TOTAL = 60 * 1024 * 1024;

  const validDocXml = strToU8('<w:document><w:body><w:p><w:r><w:t>streamed</w:t></w:r></w:p></w:body></w:document>');
  const validWbXml = strToU8('<workbook xmlns:r="x"><sheets><sheet name="S1" sheetId="1" r:id="rId1"/></sheets></workbook>');
  const validWbRelsXml = strToU8('<Relationships><Relationship Id="rId1" Type="http://x/worksheet" Target="worksheets/sheet1.xml"/></Relationships>');
  const validSheetXml = strToU8('<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>ok</t></is></c></row></sheetData></worksheet>');
  const validPresXml = strToU8('<presentation xmlns:r="x"><sldIdLst><sldId id="256" r:id="rId1"/></sldIdLst></presentation>');
  const validPresRelsXml = strToU8('<Relationships><Relationship Id="rId1" Type="http://x/slide" Target="slides/slide1.xml"/></Relationships>');
  const validSlideXml = strToU8('<sld><cSld><spTree><sp><nvSpPr><nvPr><ph type="title"/></nvPr></nvSpPr><txBody><p><r><t>Hello</t></r></p></txBody></sp></spTree></cSld></sld>');

  const bombDeflated21MiB = deflateSync(new Uint8Array(21 * 1024 * 1024), { level: 1 });
  const partDeflated16MiB = deflateSync(new Uint8Array(16 * 1024 * 1024), { level: 1 });

  it('blocks spoofed STORE entries (originalSize: 0 with large size) and 65+ overlapping central directory entries across all readers', () => {
    const oneMiB = 1024 * 1024;
    const largeSheet = strToU8(`<worksheet><sheetData>${' '.repeat(oneMiB)}</sheetData></worksheet>`);
    const largeDoc = strToU8(`<w:document><w:body><w:p><w:r><w:t>${' '.repeat(oneMiB)}</w:t></w:r></w:p></w:body></w:document>`);
    const largeSlide = strToU8(`<sld><cSld><spTree>${' '.repeat(oneMiB)}</spTree></cSld></sld>`);

    // 65 overlapping central-directory entries pointing to the same 1 MiB local STORE entry (> MAX_TOTAL)
    const craftedXlsx = buildOverlappingStoreZip(
      [
        { name: 'xl/workbook.xml', data: validWbXml },
        { name: 'xl/_rels/workbook.xml.rels', data: validWbRelsXml },
      ],
      'xl/worksheets/sheet1.xml',
      largeSheet,
      Array.from({ length: 65 }, (_, i) => `xl/worksheets/sheet${i + 1}.xml`),
      0,
    );
    expect(() => readXlsx(craftedXlsx)).toThrow(OfficeError);

    const craftedDocx = buildOverlappingStoreZip(
      [],
      'word/document.xml',
      largeDoc,
      Array.from({ length: 65 }, (_, i) => (i === 0 ? 'word/document.xml' : `word/doc${i}.xml`)),
      0,
    );
    expect(() => readDocx(craftedDocx)).toThrow(OfficeError);

    const craftedPptx = buildOverlappingStoreZip(
      [
        { name: 'ppt/presentation.xml', data: validPresXml },
        { name: 'ppt/_rels/presentation.xml.rels', data: validPresRelsXml },
      ],
      'ppt/slides/slide1.xml',
      largeSlide,
      Array.from({ length: 65 }, (_, i) => `ppt/slides/slide${i + 1}.xml`),
      0,
    );
    expect(() => readPptx(craftedPptx)).toThrow(OfficeError);

    // Single spoofed STORE entry with non-zero mismatched originalSize (e.g., 16 vs 1 MiB)
    expect(() => readXlsx(buildZip([
      { name: 'xl/workbook.xml', data: validWbXml },
      { name: 'xl/worksheets/sheet1.xml', data: largeSheet, compression: 0, declaredOriginalSize: 16 },
    ]))).toThrow(OfficeError);
    expect(() => readDocx(buildZip([
      { name: 'word/document.xml', data: largeDoc, compression: 0, declaredOriginalSize: 16 },
    ]))).toThrow(OfficeError);
    expect(() => readPptx(buildZip([
      { name: 'ppt/presentation.xml', data: validPresXml },
      { name: 'ppt/slides/slide1.xml', data: largeSlide, compression: 0, declaredOriginalSize: 16 },
    ]))).toThrow(OfficeError);
  });

  it('blocks spoofed DEFLATE entries with tiny declared originalSize exceeding MAX_PART across all readers', () => {
    const bombDeflated = bombDeflated21MiB;
    expect(bombDeflated.length).toBeLessThan(100_000);

    const xlsxSheetBomb = buildZip([
      { name: 'xl/workbook.xml', data: validWbXml },
      { name: 'xl/worksheets/sheet1.xml', data: bombDeflated, compression: 8, declaredOriginalSize: 16 },
    ]);
    expect(() => readXlsx(xlsxSheetBomb)).toThrow(OfficeError);
    expect(() => readXlsx(xlsxSheetBomb)).toThrow('A part of the file is too large');

    const xlsxSharedBomb = buildZip([
      { name: 'xl/workbook.xml', data: validWbXml },
      { name: 'xl/sharedStrings.xml', data: bombDeflated, compression: 8, declaredOriginalSize: 16 },
    ]);
    expect(() => readXlsx(xlsxSharedBomb)).toThrow('A part of the file is too large');

    const docxBomb = buildZip([
      { name: 'word/document.xml', data: bombDeflated, compression: 8, declaredOriginalSize: 16 },
    ]);
    expect(() => readDocx(docxBomb)).toThrow(OfficeError);
    expect(() => readDocx(docxBomb)).toThrow('A part of the file is too large');

    const docxNumberingBomb = buildZip([
      { name: 'word/document.xml', data: validDocXml },
      { name: 'word/numbering.xml', data: bombDeflated, compression: 8, declaredOriginalSize: 16 },
    ]);
    expect(() => readDocx(docxNumberingBomb)).toThrow('A part of the file is too large');

    const pptxSlideBomb = buildZip([
      { name: 'ppt/presentation.xml', data: validPresXml },
      { name: 'ppt/slides/slide1.xml', data: bombDeflated, compression: 8, declaredOriginalSize: 16 },
    ]);
    expect(() => readPptx(pptxSlideBomb)).toThrow(OfficeError);
    expect(() => readPptx(pptxSlideBomb)).toThrow('A part of the file is too large');

    const pptxNotesBomb = buildZip([
      { name: 'ppt/presentation.xml', data: validPresXml },
      { name: 'ppt/notesSlides/notesSlide1.xml', data: bombDeflated, compression: 8, declaredOriginalSize: 16 },
    ]);
    expect(() => readPptx(pptxNotesBomb)).toThrow('A part of the file is too large');
  });

  it('blocks multi-part spoofed DEFLATE bombs exceeding MAX_TOTAL across multi-part readers', () => {
    const partDeflated = partDeflated16MiB;

    const xlsxZip = buildZip([
      { name: 'xl/workbook.xml', data: validWbXml },
      { name: 'xl/worksheets/sheet1.xml', data: partDeflated, compression: 8, declaredOriginalSize: 16 },
      { name: 'xl/worksheets/sheet2.xml', data: partDeflated, compression: 8, declaredOriginalSize: 16 },
      { name: 'xl/worksheets/sheet3.xml', data: partDeflated, compression: 8, declaredOriginalSize: 16 },
      { name: 'xl/worksheets/sheet4.xml', data: partDeflated, compression: 8, declaredOriginalSize: 16 },
    ]);
    expect(() => readXlsx(xlsxZip)).toThrow(OfficeError);
    expect(() => readXlsx(xlsxZip)).toThrow('The file expands too far');

    const pptxZip = buildZip([
      { name: 'ppt/presentation.xml', data: validPresXml },
      { name: 'ppt/slides/slide1.xml', data: partDeflated, compression: 8, declaredOriginalSize: 16 },
      { name: 'ppt/slides/slide2.xml', data: partDeflated, compression: 8, declaredOriginalSize: 16 },
      { name: 'ppt/slides/slide3.xml', data: partDeflated, compression: 8, declaredOriginalSize: 16 },
      { name: 'ppt/slides/slide4.xml', data: partDeflated, compression: 8, declaredOriginalSize: 16 },
    ]);
    expect(() => readPptx(pptxZip)).toThrow(OfficeError);
    expect(() => readPptx(pptxZip)).toThrow('The file expands too far');
  });

  it('handles data-descriptor entries (bit 3) validly across all readers and blocks malicious ones exceeding MAX_PART and MAX_TOTAL', () => {
    // Valid bit-3 archives
    const validStreamedDocx = buildZip([
      { name: 'word/document.xml', data: deflateSync(validDocXml), compression: 8, flags: 0x08, withDescriptor: true },
    ]);
    expect(txt((readDocx(validStreamedDocx).blocks[0] as any).runs)).toBe('streamed');

    const validStreamedXlsx = buildZip([
      { name: 'xl/workbook.xml', data: deflateSync(validWbXml), compression: 8, flags: 0x08, withDescriptor: true },
      { name: 'xl/_rels/workbook.xml.rels', data: deflateSync(validWbRelsXml), compression: 8, flags: 0x08, withDescriptor: true },
      { name: 'xl/worksheets/sheet1.xml', data: deflateSync(validSheetXml), compression: 8, flags: 0x08, withDescriptor: true },
    ]);
    expect(readXlsx(validStreamedXlsx).sheets[0].rows[0]).toEqual(['ok']);

    const validStreamedPptx = buildZip([
      { name: 'ppt/presentation.xml', data: deflateSync(validPresXml), compression: 8, flags: 0x08, withDescriptor: true },
      { name: 'ppt/_rels/presentation.xml.rels', data: deflateSync(validPresRelsXml), compression: 8, flags: 0x08, withDescriptor: true },
      { name: 'ppt/slides/slide1.xml', data: deflateSync(validSlideXml), compression: 8, flags: 0x08, withDescriptor: true },
    ]);
    expect(readPptx(validStreamedPptx).slides[0].title).toBe('Hello');

    // Malicious bit-3 exceeding MAX_PART
    const bombDeflated = bombDeflated21MiB;
    expect(() => readDocx(buildZip([
      { name: 'word/document.xml', data: bombDeflated, compression: 8, flags: 0x08, withDescriptor: true },
    ]))).toThrow('A part of the file is too large');

    expect(() => readXlsx(buildZip([
      { name: 'xl/workbook.xml', data: deflateSync(validWbXml), compression: 8, flags: 0x08, withDescriptor: true },
      { name: 'xl/worksheets/sheet1.xml', data: bombDeflated, compression: 8, flags: 0x08, withDescriptor: true },
    ]))).toThrow('A part of the file is too large');

    expect(() => readPptx(buildZip([
      { name: 'ppt/presentation.xml', data: deflateSync(validPresXml), compression: 8, flags: 0x08, withDescriptor: true },
      { name: 'ppt/slides/slide1.xml', data: bombDeflated, compression: 8, flags: 0x08, withDescriptor: true },
    ]))).toThrow('A part of the file is too large');

    // Malicious bit-3 exceeding MAX_TOTAL
    const partDeflated = partDeflated16MiB;
    expect(() => readXlsx(buildZip([
      { name: 'xl/workbook.xml', data: deflateSync(validWbXml), compression: 8, flags: 0x08, withDescriptor: true },
      { name: 'xl/worksheets/sheet1.xml', data: partDeflated, compression: 8, flags: 0x08, withDescriptor: true },
      { name: 'xl/worksheets/sheet2.xml', data: partDeflated, compression: 8, flags: 0x08, withDescriptor: true },
      { name: 'xl/worksheets/sheet3.xml', data: partDeflated, compression: 8, flags: 0x08, withDescriptor: true },
      { name: 'xl/worksheets/sheet4.xml', data: partDeflated, compression: 8, flags: 0x08, withDescriptor: true },
    ]))).toThrow('The file expands too far');

    expect(() => readPptx(buildZip([
      { name: 'ppt/presentation.xml', data: deflateSync(validPresXml), compression: 8, flags: 0x08, withDescriptor: true },
      { name: 'ppt/slides/slide1.xml', data: partDeflated, compression: 8, flags: 0x08, withDescriptor: true },
      { name: 'ppt/slides/slide2.xml', data: partDeflated, compression: 8, flags: 0x08, withDescriptor: true },
      { name: 'ppt/slides/slide3.xml', data: partDeflated, compression: 8, flags: 0x08, withDescriptor: true },
      { name: 'ppt/slides/slide4.xml', data: partDeflated, compression: 8, flags: 0x08, withDescriptor: true },
    ]))).toThrow('The file expands too far');
  });

  it('rejects duplicate filenames in sequential local headers attempting to overwrite keys across all readers', () => {
    const bigPart = partDeflated16MiB;

    expect(() => readDocx(buildZip([
      { name: 'word/document.xml', data: bigPart, compression: 8, declaredOriginalSize: 16 * 1024 * 1024 },
      { name: 'word/document.xml', data: validDocXml },
    ]))).toThrow(OfficeError);

    expect(() => readXlsx(buildZip([
      { name: 'xl/workbook.xml', data: validWbXml },
      { name: 'xl/_rels/workbook.xml.rels', data: validWbRelsXml },
      { name: 'xl/worksheets/sheet1.xml', data: bigPart, compression: 8, declaredOriginalSize: 16 * 1024 * 1024 },
      { name: 'xl/worksheets/sheet1.xml', data: validSheetXml },
    ]))).toThrow(OfficeError);

    expect(() => readPptx(buildZip([
      { name: 'ppt/presentation.xml', data: validPresXml },
      { name: 'ppt/_rels/presentation.xml.rels', data: validPresRelsXml },
      { name: 'ppt/slides/slide1.xml', data: bigPart, compression: 8, declaredOriginalSize: 16 * 1024 * 1024 },
      { name: 'ppt/slides/slide1.xml', data: validSlideXml },
    ]))).toThrow(OfficeError);
  });

  it('rejects entry-count bombs exceeding MAX_PARTS and MAX_ENTRIES with 0-byte and 1-byte entries', () => {
    // Exceeding MAX_PARTS (1000) with 0-byte and 1-byte matched entries
    const xlsxPartsZero = buildZip(
      Array.from({ length: 1001 }, (_, i) => ({ name: `xl/worksheets/sheet${i}.xml`, data: new Uint8Array(0) })),
    );
    expect(() => readXlsx(xlsxPartsZero)).toThrow(OfficeError);
    expect(() => readXlsx(xlsxPartsZero)).toThrow('Too many parts in this file');

    const xlsxPartsOne = buildZip(
      Array.from({ length: 1001 }, (_, i) => ({ name: `xl/worksheets/sheet${i}.xml`, data: new Uint8Array([0x20]) })),
    );
    expect(() => readXlsx(xlsxPartsOne)).toThrow('Too many parts in this file');

    const pptxPartsZero = buildZip(
      Array.from({ length: 1001 }, (_, i) => ({ name: `ppt/slides/slide${i}.xml`, data: new Uint8Array(0) })),
    );
    expect(() => readPptx(pptxPartsZero)).toThrow(OfficeError);
    expect(() => readPptx(pptxPartsZero)).toThrow('Too many parts in this file');

    const pptxPartsOne = buildZip(
      Array.from({ length: 1001 }, (_, i) => ({ name: `ppt/slides/slide${i}.xml`, data: new Uint8Array([0x20]) })),
    );
    expect(() => readPptx(pptxPartsOne)).toThrow('Too many parts in this file');

    // Exceeding MAX_ENTRIES (5000) with tiny entries across all three readers
    const manyEntries = buildZip(
      Array.from({ length: 5001 }, (_, i) => ({ name: `unused/${i}.txt`, data: i % 2 === 0 ? new Uint8Array(0) : new Uint8Array([0x41]) })),
    );
    expect(() => readDocx(manyEntries)).toThrow('Too many entries in this file');
    expect(() => readXlsx(manyEntries)).toThrow('Too many entries in this file');
    expect(() => readPptx(manyEntries)).toThrow('Too many entries in this file');
  });

  it('rejects empty buffers, non-ZIP payloads, and truncated or corrupted ZIP bytes across all readers', () => {
    const readers = [readDocx, readXlsx, readPptx];
    const invalidInputs: Uint8Array[] = [
      new Uint8Array(0),
      strToU8('not a zip file at all'),
      strToU8('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n'),
      new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]), // truncated local header
    ];
    for (const reader of readers) {
      for (const payload of invalidInputs) {
        expect(() => reader(payload)).toThrow(OfficeError);
      }
    }

    // Truncated mid-DEFLATE stream, corrupted DEFLATE bitstream, and truncated STORE payload per reader
    const cases: Array<{ reader: (b: Uint8Array) => unknown; name: string; xml: Uint8Array }> = [
      { reader: readDocx, name: 'word/document.xml', xml: validDocXml },
      { reader: readXlsx, name: 'xl/workbook.xml', xml: validWbXml },
      { reader: readPptx, name: 'ppt/presentation.xml', xml: validPresXml },
    ];
    for (const { reader, name, xml } of cases) {
      const deflated = deflateSync(strToU8(`${' '.repeat(8192)}${new TextDecoder().decode(xml)}`));
      const fullDeflateZip = buildZip([{ name, data: deflated, compression: 8, declaredOriginalSize: 8192 + xml.length }]);
      const truncatedDeflate = fullDeflateZip.subarray(0, 30 + name.length + Math.floor(deflated.length / 2));
      expect(() => reader(truncatedDeflate)).toThrow(OfficeError);

      const corruptedDeflated = new Uint8Array(deflated);
      for (let i = 0; i < Math.min(16, corruptedDeflated.length); i++) corruptedDeflated[i] ^= 0xff;
      const corruptedDeflateZip = buildZip([{ name, data: corruptedDeflated, compression: 8, declaredOriginalSize: 8192 + xml.length }]);
      expect(() => reader(corruptedDeflateZip)).toThrow(OfficeError);

      const storeLh = makeLocalHeader(strToU8(name), 4096, 4096, 0);
      const truncatedStore = concat([storeLh, xml.subarray(0, 10)]);
      expect(() => reader(truncatedStore)).toThrow(OfficeError);
    }
  });

  it('parses valid boundary archives right at/under MAX_PART and MAX_TOTAL without false positives', () => {
    // 1. readDocx right at MAX_PART (exact 20 MiB)
    const maxDocXml = padXmlToSize('<w:document><w:body><w:p><w:r><w:t>boundary-doc</w:t></w:r></w:p></w:body></w:document>', MAX_PART);
    const maxDocZip = zipSync({ 'word/document.xml': maxDocXml }, { level: 1 });
    expect(txt((readDocx(maxDocZip).blocks[0] as any).runs)).toBe('boundary-doc');

    // 2. readXlsx right at MAX_PART (single sheet = 20 MiB) and right under MAX_TOTAL (3 sheets totaling ~59.99 MiB)
    const maxSheetXml = padXmlToSize('<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>max-sheet</t></is></c></row></sheetData></worksheet>', MAX_PART);
    const maxPartXlsx = zipSync({
      'xl/workbook.xml': validWbXml,
      'xl/_rels/workbook.xml.rels': validWbRelsXml,
      'xl/worksheets/sheet1.xml': maxSheetXml,
    }, { level: 1 });
    expect(readXlsx(maxPartXlsx).sheets[0].rows[0]).toEqual(['max-sheet']);

    const threeSheetWb = strToU8('<workbook xmlns:r="x"><sheets><sheet name="S1" sheetId="1" r:id="rId1"/><sheet name="S2" sheetId="2" r:id="rId2"/><sheet name="S3" sheetId="3" r:id="rId3"/></sheets></workbook>');
    const threeSheetRels = strToU8('<Relationships><Relationship Id="rId1" Type="http://x/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://x/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="http://x/worksheet" Target="worksheets/sheet3.xml"/></Relationships>');
    const nearTotalSheetSize = Math.floor((MAX_TOTAL - threeSheetWb.length - threeSheetRels.length - 1024) / 3);
    const nearTotalSheet = padXmlToSize('<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>near-total</t></is></c></row></sheetData></worksheet>', nearTotalSheetSize);
    const nearTotalSheetDeflated = deflateSync(nearTotalSheet, { level: 1 });
    const nearTotalXlsx = buildZip([
      { name: 'xl/workbook.xml', data: threeSheetWb },
      { name: 'xl/_rels/workbook.xml.rels', data: threeSheetRels },
      { name: 'xl/worksheets/sheet1.xml', data: nearTotalSheetDeflated, compression: 8, declaredOriginalSize: nearTotalSheet.length },
      { name: 'xl/worksheets/sheet2.xml', data: nearTotalSheetDeflated, compression: 8, declaredOriginalSize: nearTotalSheet.length },
      { name: 'xl/worksheets/sheet3.xml', data: nearTotalSheetDeflated, compression: 8, declaredOriginalSize: nearTotalSheet.length },
    ]);
    const wbRes = readXlsx(nearTotalXlsx);
    expect(wbRes.sheets).toHaveLength(3);
    expect(wbRes.sheets.map((s) => s.rows[0][0])).toEqual(['near-total', 'near-total', 'near-total']);

    // 3. readPptx right at MAX_PART (single slide = 20 MiB) and right under MAX_TOTAL (3 slides totaling ~59.99 MiB)
    const maxSlideXml = padXmlToSize('<sld><cSld><spTree><sp><nvSpPr><nvPr><ph type="title"/></nvPr></nvSpPr><txBody><p><r><t>max-slide</t></r></p></txBody></sp></spTree></cSld></sld>', MAX_PART);
    const maxPartPptx = zipSync({
      'ppt/presentation.xml': validPresXml,
      'ppt/_rels/presentation.xml.rels': validPresRelsXml,
      'ppt/slides/slide1.xml': maxSlideXml,
    }, { level: 1 });
    expect(readPptx(maxPartPptx).slides[0].title).toBe('max-slide');

    const threeSlidePres = strToU8('<presentation xmlns:r="x"><sldIdLst><sldId id="256" r:id="rId1"/><sldId id="257" r:id="rId2"/><sldId id="258" r:id="rId3"/></sldIdLst></presentation>');
    const threeSlideRels = strToU8('<Relationships><Relationship Id="rId1" Type="http://x/slide" Target="slides/slide1.xml"/><Relationship Id="rId2" Type="http://x/slide" Target="slides/slide2.xml"/><Relationship Id="rId3" Type="http://x/slide" Target="slides/slide3.xml"/></Relationships>');
    const nearTotalSlideSize = Math.floor((MAX_TOTAL - threeSlidePres.length - threeSlideRels.length - 1024) / 3);
    const nearTotalSlide = padXmlToSize('<sld><cSld><spTree><sp><nvSpPr><nvPr><ph type="title"/></nvPr></nvSpPr><txBody><p><r><t>near-total-slide</t></r></p></txBody></sp></spTree></cSld></sld>', nearTotalSlideSize);
    const nearTotalSlideDeflated = deflateSync(nearTotalSlide, { level: 1 });
    const nearTotalPptx = buildZip([
      { name: 'ppt/presentation.xml', data: threeSlidePres },
      { name: 'ppt/_rels/presentation.xml.rels', data: threeSlideRels },
      { name: 'ppt/slides/slide1.xml', data: nearTotalSlideDeflated, compression: 8, declaredOriginalSize: nearTotalSlide.length },
      { name: 'ppt/slides/slide2.xml', data: nearTotalSlideDeflated, compression: 8, declaredOriginalSize: nearTotalSlide.length },
      { name: 'ppt/slides/slide3.xml', data: nearTotalSlideDeflated, compression: 8, declaredOriginalSize: nearTotalSlide.length },
    ]);
    const deckRes = readPptx(nearTotalPptx);
    expect(deckRes.slides).toHaveLength(3);
    expect(deckRes.slides.map((s) => s.title)).toEqual(['near-total-slide', 'near-total-slide', 'near-total-slide']);
  });
});
