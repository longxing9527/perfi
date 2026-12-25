import { zipSync } from 'fflate';

export interface DocxTableSpec {
  headers: string[];
  rows: string[][];
  widths: number[];
}

export type DocxBlock =
  | { type: 'title'; text: string }
  | { type: 'meta'; items: { label: string; value: string }[] }
  | { type: 'heading'; text: string }
  | { type: 'subheading'; text: string }
  | { type: 'paragraph'; text: string }
  | { type: 'table'; table: DocxTableSpec };

function esc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fonts(eastAsia: string): string {
  return `<w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="${esc(eastAsia)}"/>`;
}

function run(text: string, opts: { eastAsia?: string; size?: number; bold?: boolean } = {}): string {
  const eastAsia = opts.eastAsia ?? '仿宋_GB2312';
  const size = opts.size ?? 32;
  const bold = opts.bold ? '<w:b/><w:bCs/>' : '';
  return `<w:r><w:rPr>${fonts(eastAsia)}${bold}<w:sz w:val="${size}"/><w:szCs w:val="${size}"/></w:rPr><w:t xml:space="preserve">${esc(text)}</w:t></w:r>`;
}

function para(runsXml: string, pPr: string): string {
  return `<w:p><w:pPr>${pPr}</w:pPr>${runsXml}</w:p>`;
}

function titlePara(text: string): string {
  return para(
    run(text, { eastAsia: '方正小标宋简体', size: 44 }),
    '<w:jc w:val="center"/><w:spacing w:before="120" w:after="280" w:line="680" w:lineRule="exact"/>',
  );
}

function metaBlock(items: { label: string; value: string }[]): string {
  const parts = items.map((it, idx) => {
    const isLast = idx === items.length - 1;
    const border = isLast
      ? '<w:pBdr><w:bottom w:val="single" w:sz="12" w:space="6" w:color="C00000"/></w:pBdr>'
      : '';
    return para(
      run(`${it.label}：`, { eastAsia: '黑体', size: 32 }) + run(it.value || '—', { eastAsia: '仿宋_GB2312', size: 32 }),
      `<w:spacing w:before="0" w:after="0" w:line="540" w:lineRule="exact"/>${border}`,
    );
  });
  return parts.join('');
}

function headingPara(text: string): string {
  return para(
    run(text, { eastAsia: '黑体', size: 32 }),
    '<w:keepNext/><w:ind w:firstLine="640" w:firstLineChars="200"/><w:spacing w:before="160" w:after="60" w:line="560" w:lineRule="exact"/>',
  );
}

function subheadingPara(text: string): string {
  return para(
    run(text, { eastAsia: '楷体_GB2312', size: 32, bold: true }),
    '<w:keepNext/><w:ind w:firstLine="640" w:firstLineChars="200"/><w:spacing w:before="80" w:after="0" w:line="560" w:lineRule="exact"/>',
  );
}

function bodyPara(text: string): string {
  return para(
    run(text, { eastAsia: '仿宋_GB2312', size: 32 }),
    '<w:jc w:val="both"/><w:ind w:firstLine="640" w:firstLineChars="200"/><w:spacing w:before="0" w:after="0" w:line="560" w:lineRule="exact"/>',
  );
}

function cell(text: string, width: number, header: boolean): string {
  const lines = (text || '—').split(/\n+/).filter(Boolean);
  const paras = (lines.length ? lines : ['—']).map((ln) =>
    para(
      run(ln, { eastAsia: header ? '黑体' : '仿宋_GB2312', size: 24, bold: header }),
      `${header ? '<w:jc w:val="center"/>' : '<w:jc w:val="both"/>'}<w:spacing w:before="0" w:after="0" w:line="340" w:lineRule="auto"/>`,
    ),
  ).join('');
  const shade = header ? '<w:shd w:val="clear" w:color="auto" w:fill="EDEDED"/>' : '';
  return (
    `<w:tc><w:tcPr><w:tcW w:w="${width}" w:type="dxa"/>${shade}<w:vAlign w:val="center"/>` +
    '<w:tcMar><w:top w:w="80" w:type="dxa"/><w:left w:w="100" w:type="dxa"/><w:bottom w:w="80" w:type="dxa"/><w:right w:w="100" w:type="dxa"/></w:tcMar>' +
    `</w:tcPr>${paras}</w:tc>`
  );
}

function tableXml(spec: DocxTableSpec): string {
  const totalWidth = spec.widths.reduce((a, b) => a + b, 0);
  const borders =
    '<w:tblBorders>' +
    ['top', 'left', 'bottom', 'right', 'insideH', 'insideV']
      .map((k) => `<w:${k} w:val="single" w:sz="6" w:space="0" w:color="000000"/>`)
      .join('') +
    '</w:tblBorders>';
  const grid = spec.widths.map((w) => `<w:gridCol w:w="${w}"/>`).join('');
  const headRow =
    '<w:tr><w:trPr><w:tblHeader/><w:cantSplit/></w:trPr>' +
    spec.headers.map((h, i) => cell(h, spec.widths[i], true)).join('') +
    '</w:tr>';
  const bodyRows = spec.rows
    .map(
      (r) =>
        '<w:tr><w:trPr><w:cantSplit/></w:trPr>' +
        spec.widths.map((w, i) => cell(r[i] ?? '', w, false)).join('') +
        '</w:tr>',
    )
    .join('');
  // trailing small paragraph after table prevents Word table-merge issues
  return (
    `<w:tbl><w:tblPr><w:tblW w:w="${totalWidth}" w:type="dxa"/><w:jc w:val="center"/>${borders}` +
    '<w:tblLayout w:type="fixed"/></w:tblPr>' +
    `<w:tblGrid>${grid}</w:tblGrid>${headRow}${bodyRows}</w:tbl>` +
    para(run('', { size: 16 }), '<w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="auto"/>')
  );
}

function blockXml(b: DocxBlock): string {
  switch (b.type) {
    case 'title':
      return titlePara(b.text);
    case 'meta':
      return metaBlock(b.items);
    case 'heading':
      return headingPara(b.text);
    case 'subheading':
      return subheadingPara(b.text);
    case 'paragraph':
      return bodyPara(b.text);
    case 'table':
      return tableXml(b.table);
  }
}

const CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
  <Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>
  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
</Types>`;

const ROOT_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
</Relationships>`;

const DOC_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/>
</Relationships>`;

const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:docDefaults>
    <w:rPrDefault><w:rPr>${fonts('仿宋_GB2312')}<w:sz w:val="32"/><w:szCs w:val="32"/><w:lang w:val="en-US" w:eastAsia="zh-CN"/></w:rPr></w:rPrDefault>
    <w:pPrDefault><w:pPr><w:spacing w:line="560" w:lineRule="exact"/></w:pPr></w:pPrDefault>
  </w:docDefaults>
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>
</w:styles>`;

const FOOTER = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:p><w:pPr><w:jc w:val="center"/></w:pPr>
    ${run('— ', { eastAsia: '宋体', size: 24 })}
    <w:r><w:rPr>${fonts('宋体')}<w:sz w:val="24"/></w:rPr><w:fldChar w:fldCharType="begin"/></w:r>
    <w:r><w:rPr>${fonts('宋体')}<w:sz w:val="24"/></w:rPr><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r>
    <w:r><w:rPr>${fonts('宋体')}<w:sz w:val="24"/></w:rPr><w:fldChar w:fldCharType="separate"/></w:r>
    ${run('1', { eastAsia: '宋体', size: 24 })}
    <w:r><w:rPr>${fonts('宋体')}<w:sz w:val="24"/></w:rPr><w:fldChar w:fldCharType="end"/></w:r>
    ${run(' —', { eastAsia: '宋体', size: 24 })}
  </w:p>
</w:ftr>`;

export function buildDocx(blocks: DocxBlock[], opts: { title?: string; creator?: string } = {}): Buffer {
  const body = blocks.map(blockXml).join('');
  const documentXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ` +
    `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
    `<w:body>${body}` +
    '<w:sectPr><w:footerReference w:type="default" r:id="rId2"/>' +
    '<w:pgSz w:w="11906" w:h="16838"/>' +
    '<w:pgMar w:top="2098" w:right="1474" w:bottom="1985" w:left="1587" w:header="851" w:footer="992" w:gutter="0"/>' +
    '</w:sectPr></w:body></w:document>';

  const now = new Date().toISOString();
  const coreXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ` +
    `xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" ` +
    `xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">` +
    `<dc:title>${esc(opts.title ?? '会议纪要')}</dc:title>` +
    `<dc:creator>${esc(opts.creator ?? 'Perfi 会议智能督办')}</dc:creator>` +
    `<dcterms:created xsi:type="dcterms:W3CDTF">${now}</dcterms:created>` +
    `</cp:coreProperties>`;

  const files: Record<string, Uint8Array> = {
    '[Content_Types].xml': new TextEncoder().encode(CONTENT_TYPES),
    '_rels/.rels': new TextEncoder().encode(ROOT_RELS),
    'docProps/core.xml': new TextEncoder().encode(coreXml),
    'word/document.xml': new TextEncoder().encode(documentXml),
    'word/styles.xml': new TextEncoder().encode(STYLES),
    'word/footer1.xml': new TextEncoder().encode(FOOTER),
    'word/_rels/document.xml.rels': new TextEncoder().encode(DOC_RELS),
  };
  return Buffer.from(zipSync(files, { level: 6 }));
}
