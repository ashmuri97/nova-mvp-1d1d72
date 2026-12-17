import { buildZip, ZipEntry } from './zip.js';

/** Convert markdown-ish artifact text into DOCX paragraphs. */
function toParagraphs(text: string): string {
  const esc = (s: string) =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const heading = /^(#{1,4})\s+(.*)$/.exec(trimmed);
    if (heading) {
      const level = Math.min(heading[1].length + 1, 4);
      out.push(
        '<w:p><w:pPr><w:outlineLvl w:val="' + (level - 1) + '"/></w:pPr>' +
        '<w:r><w:rPr><w:b/><w:sz w:val="' + (48 - level * 4) + '"/></w:rPr><w:t xml:space="preserve">' + esc(heading[2]) + '</w:t></w:r></w:p>'
      );
    } else if (/^[-*]\s+/.test(trimmed)) {
      out.push(
        '<w:p><w:pPr><w:ind w:left="360"/></w:pPr>' +
        '<w:r><w:t xml:space="preserve">• ' + esc(trimmed.replace(/^[-*]\s+/, '')) + '</w:t></w:r></w:p>'
      );
    } else if (/^\d+[.)]\s+/.test(trimmed)) {
      out.push(
        '<w:p><w:pPr><w:ind w:left="360"/></w:pPr>' +
        '<w:r><w:t xml:space="preserve">' + esc(trimmed) + '</w:t></w:r></w:p>'
      );
    } else {
      out.push('<w:p><w:r><w:t xml:space="preserve">' + esc(trimmed) + '</w:t></w:r></w:p>');
    }
  }
  if (out.length === 0) out.push('<w:p/>');
  return out.join('');
}

/** Export plain/markdown text as a minimal valid DOCX (WordprocessingML). */
export function exportDocx(title: string, text: string): Buffer {
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const entries: ZipEntry[] = [
    {
      name: '[Content_Types].xml',
      data:
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
        '</Types>',
    },
    {
      name: '_rels/.rels',
      data:
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
        '</Relationships>',
    },
    {
      name: 'word/document.xml',
      data:
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
        '<w:body>' +
        '<w:p><w:r><w:rPr><w:b/><w:sz w:val="36"/></w:rPr><w:t xml:space="preserve">' + esc(title) + '</w:t></w:r></w:p>' +
        toParagraphs(text) +
        '</w:body></w:document>',
    },
  ];
  return buildZip(entries);
}
