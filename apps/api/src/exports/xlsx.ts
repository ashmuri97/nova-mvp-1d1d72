import { buildZip, ZipEntry } from './zip.js';

function cellRef(row: number, col: number): string {
  let c = col;
  let ref = '';
  do {
    ref = String.fromCharCode(65 + (c % 26)) + ref;
    c = Math.floor(c / 26) - 1;
  } while (c >= 0);
  return ref + (row + 1);
}

function xmlEsc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * Export text as a minimal valid XLSX workbook.
 * CSV-like content (with a header row) becomes a table; any other text
 * becomes one cell per line.
 */
export function exportXlsx(text: string): Buffer {
  const lines = text.replace(/\r\n/g, '\n').split('\n').filter((l) => l.trim().length > 0);
  const looksLikeCsv = lines.length > 1 && lines[0].includes(',');
  const rows: string[][] = looksLikeCsv
    ? lines.map((l) => l.split(',').map((c) => c.trim()))
    : lines.map((l) => [l]);

  const cells: string[] = [];
  rows.forEach((row, r) => {
    row.forEach((value, c) => {
      const numeric = looksLikeCsv && r > 0 && value !== '' && Number.isFinite(Number(value));
      cells.push(
        '<c r="' + cellRef(r, c) + '" t="' + (numeric ? 'n' : 'inlineStr') + '">' +
        (numeric ? '<v>' + Number(value) + '</v>' : '<is><t xml:space="preserve">' + xmlEsc(value) + '</t></is>') +
        '</c>'
      );
    });
  });

  const entries: ZipEntry[] = [
    {
      name: '[Content_Types].xml',
      data:
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
        '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
        '</Types>',
    },
    {
      name: '_rels/.rels',
      data:
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
        '</Relationships>',
    },
    {
      name: 'xl/workbook.xml',
      data:
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
        '<sheets><sheet name="NOVA" sheetId="1" r:id="rId1"/></sheets></workbook>',
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data:
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
        '</Relationships>',
    },
    {
      name: 'xl/worksheets/sheet1.xml',
      data:
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
        '<sheetData>' + cells.join('') + '</sheetData></worksheet>',
    },
  ];
  return buildZip(entries);
}
